'use strict';
// macOS screenshot monitor with a disk-backed delivery spool.
//
// Every capture is encrypted and written to
//   ~/Library/Application Support/.easyskill-agent/screenshots/spool/
// BEFORE any upload is attempted. The file is deleted only after the server
// confirms it. That means a screenshot survives:
//   - a network outage (uploads retry every 30 s, not just every 2 min)
//   - an agent crash or a guard restart (the spool is read back on start)
//   - a logout / reboot (the spool lives on disk, not in memory)
//
// Only the encrypted payload is stored, so the spool holds no readable screen
// content. The old design kept undelivered shots in a JS array, which lost the
// whole queue whenever the process restarted - that is the "screenshots are not
// persistent" problem this replaces.
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');

const RETRY_INTERVAL_MS = 30 * 1000;
const RETRY_BACKOFF_BASE_MS = 30 * 1000;
const RETRY_BACKOFF_MAX_MS = 10 * 60 * 1000;

// 2000 x 2 min is ~2.7 days of captures; the byte cap usually binds first.
const SPOOL_MAX_ITEMS = 2000;
const SPOOL_MAX_BYTES = 1024 * 1024 * 1024; // 1 GB of encrypted payload
const SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // keep undelivered shots a week
const MAX_IMAGE_BYTES = 12 * 1024 * 1024; // dashboard rejects > 15mb

// A capture that produces no file at all is what macOS does when Screen
// Recording is denied, and every attempt is another chance for the OS to show
// its dialog. A denied capture therefore pauses capture for 6 h, then 12 h,
// then 24 h; the pause survives restarts and is cleared by the next successful
// capture. Queued screenshots still upload while capture is paused.
const PERMISSION_PAUSE_BASE_MS = 6 * 60 * 60 * 1000;
const PERMISSION_PAUSE_MAX_MS = 24 * 60 * 60 * 1000;

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim();
        return reject(new Error(detail ? `${err.message}: ${detail}` : err.message));
      }
      resolve(stdout);
    });
  });
}

class ScreenshotMonitor {
  constructor(agent) {
    this.agent = agent;
    this.config = agent.config || {};
    this.running = false;
    this.interval = null;
    this.retryTimer = null;
    this.busy = false;
    this.draining = false;
    this.shouldRun = true;

    this.baseDir = path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent');
    this.screenshotDir = path.join(this.baseDir, 'screenshots');
    this.spoolDir = path.join(this.screenshotDir, 'spool');
    this.permissionStateFile = path.join(this.baseDir, 'screenshot-permission.json');

    this.captureIntervalMs = Number(this.config.screenshotInterval) || 120000;
    this.maxWidth = Number(this.config.screenshotMaxWidth) > 0 ? Number(this.config.screenshotMaxWidth) : 1920;
    this.quality = Number(this.config.screenshotQuality) > 0 ? Number(this.config.screenshotQuality) : 70;

    // Same key derivation the dashboard expects; it records key_id and uses it
    // to decrypt the stored image.
    this.keyId = os.hostname() + os.userInfo().username;

    this.spoolCount = 0;
    this.spoolBytes = 0;

    this.permissionPausedUntil = 0;
    this.permissionPauseCount = 0;

    this.lastTickAt = 0;
    this.lastCaptureAt = 0;
    this.lastUploadAt = 0;
    this.lastError = '';
    this.consecutiveFailures = 0;
    this.consecutiveDrainFailures = 0;
    this.backoffUntil = 0;
    this.busySince = 0;
    this.startedAt = 0;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.shouldRun = true;
    this.startedAt = Date.now();
    this.lastTickAt = Date.now();

    if (!this.config.enableScreenshots) {
      this.agent.log('Screenshots disabled in config');
      return;
    }
    if (this.captureIntervalMs <= 0) {
      this.agent.log('Screenshot interval disabled');
      return;
    }

    this.ensureSpoolDir();
    this.loadPermissionState();
    this.rebuildSpoolIndex();

    this.agent.log(`Screenshot spool: ${this.spoolDir} (${this.spoolCount} queued, ${this.humanBytes(this.spoolBytes)})`);
    this.agent.log(`Screenshot interval: ${this.pretty(this.captureIntervalMs)}`);
    if (this.isPermissionPaused()) {
      this.agent.log(`Screen Recording is not granted - capture paused until ${new Date(this.permissionPausedUntil).toLocaleString()} (queued shots still upload)`);
    }

    // Capture pace is the configured 2 minutes.
    this.interval = setInterval(() => this.tick(), this.captureIntervalMs);
    if (this.interval.unref) this.interval.unref();

    // Delivery pace is faster and independent: a spool that built up during an
    // outage drains within seconds of the network coming back, instead of
    // waiting for the next capture slot.
    this.retryTimer = setInterval(() => {
      // Deliberately not gated on the permission pause: capture is paused, but
      // queued screenshots must still drain as soon as the server is back.
      if (!this.shouldRun || this.busy) return;
      this.drainSpool(false).catch((e) => this.agent.log(`spool drain error: ${e.message}`));
    }, RETRY_INTERVAL_MS);
    if (this.retryTimer.unref) this.retryTimer.unref();

    this.tick();
    this.drainSpool(false).catch(() => {});
  }

  async stop() {
    if (this.interval) { clearInterval(this.interval); this.interval = null; }
    if (this.retryTimer) { clearInterval(this.retryTimer); this.retryTimer = null; }
    this.running = false;
    this.shouldRun = false;
  }

  // Used by the agent's supervisor. A capture loop that has not run for three
  // intervals is stuck (a wedged screencapture call, an unref'd timer that was
  // lost); reporting it lets the supervisor restart the monitor.
  health() {
    if (!this.running) return { ok: false, reason: 'screenshot monitor not running' };
    if (this.config.enableScreenshots === false || this.captureIntervalMs <= 0) {
      return { ok: true, disabled: true, spool_count: this.spoolCount };
    }
    const paused = this.isPermissionPaused();
    if (this.busy && this.busySince && Date.now() - this.busySince > 5 * 60 * 1000) {
      return { ok: false, reason: 'capture stuck for over 5 minutes', spool_count: this.spoolCount };
    }
    const stallAfter = this.captureIntervalMs * 3 + 60000;
    if (!paused && this.lastTickAt && Date.now() - this.lastTickAt > stallAfter) {
      return { ok: false, reason: `no capture attempt for ${this.pretty(Date.now() - this.lastTickAt)}`, spool_count: this.spoolCount };
    }
    return {
      ok: true,
      paused,
      paused_until: this.permissionPausedUntil || 0,
      spool_count: this.spoolCount,
      spool_bytes: this.spoolBytes,
      last_capture_at: this.lastCaptureAt || 0,
      last_upload_at: this.lastUploadAt || 0,
      last_error: this.lastError
    };
  }

  ensureSpoolDir() {
    try {
      fs.mkdirSync(this.spoolDir, { recursive: true, mode: 0o700 });
    } catch (e) { /* best effort */ }
  }

  // -------------------------------------------------------------------------
  // Permission pause state (persisted)
  // -------------------------------------------------------------------------
  loadPermissionState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.permissionStateFile, 'utf8'));
      this.permissionPausedUntil = Number(raw.until) || 0;
      this.permissionPauseCount = Number(raw.count) || 0;
    } catch (e) {
      this.permissionPausedUntil = 0;
      this.permissionPauseCount = 0;
    }
  }

  savePermissionState() {
    try {
      fs.writeFileSync(this.permissionStateFile, JSON.stringify({
        until: this.permissionPausedUntil,
        count: this.permissionPauseCount,
        updated_at: new Date().toISOString()
      }), { mode: 0o600 });
    } catch (e) { /* best effort */ }
  }

  isPermissionPaused() {
    return this.permissionPausedUntil > Date.now();
  }

  isPermissionError(error) {
    const msg = String((error && error.message) || '');
    return msg.includes('screencapture produced no file') || msg.includes('capture file is empty');
  }

  pauseForPermission() {
    this.permissionPauseCount += 1;
    const delay = Math.min(PERMISSION_PAUSE_BASE_MS * Math.pow(2, this.permissionPauseCount - 1), PERMISSION_PAUSE_MAX_MS);
    this.permissionPausedUntil = Date.now() + delay;
    this.savePermissionState();
    this.agent.log(`Screen Recording not granted - stopping capture attempts for ${this.pretty(delay)} so macOS does not keep asking.`);
    this.agent.log('Turn it on in System Settings > Privacy & Security > Screen Recording, then run: sudo ./install-system.sh --permissions-only');
  }

  clearPermissionPause() {
    if (!this.permissionPausedUntil && !this.permissionPauseCount) return;
    this.permissionPausedUntil = 0;
    this.permissionPauseCount = 0;
    this.savePermissionState();
    this.agent.log('Screen Recording is working again - capture resumed');
  }

  // -------------------------------------------------------------------------
  // Spool
  // -------------------------------------------------------------------------
  spoolFileName() {
    return `shot-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`;
  }

  listSpoolFiles() {
    try {
      return fs.readdirSync(this.spoolDir)
        .filter((name) => /^shot-\d+-[0-9a-f]+\.json$/.test(name))
        .sort(); // names start with a 13-digit epoch, so this is chronological
    } catch (e) {
      return [];
    }
  }

  rebuildSpoolIndex() {
    let count = 0;
    let bytes = 0;
    for (const name of this.listSpoolFiles()) {
      const file = path.join(this.spoolDir, name);
      try {
        bytes += fs.statSync(file).size;
        count += 1;
      } catch (e) { /* vanished */ }
    }
    this.spoolCount = count;
    this.spoolBytes = bytes;
  }

  writeSpoolItem(body) {
    this.ensureSpoolDir();
    const file = path.join(this.spoolDir, this.spoolFileName());
    const tmp = file + '.tmp';
    const payload = JSON.stringify({
      captured_at: body.timestamp,
      attempts: 0,
      body
    });
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, file);
    this.spoolCount += 1;
    this.spoolBytes += Buffer.byteLength(payload);
    this.enforceSpoolLimits();
  }

  removeSpoolItem(file, size) {
    try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
    this.spoolCount = Math.max(0, this.spoolCount - 1);
    this.spoolBytes = Math.max(0, this.spoolBytes - (size || 0));
  }

  // Oldest first, so the gallery fills in the right order and a long outage
  // cannot grow without bound. Dropping is logged loudly; it should only happen
  // after days offline.
  enforceSpoolLimits() {
    const files = this.listSpoolFiles();
    for (const name of files) {
      const file = path.join(this.spoolDir, name);
      let size = 0;
      let age = 0;
      try {
        const st = fs.statSync(file);
        size = st.size;
        age = Date.now() - st.mtimeMs;
      } catch (e) { continue; }

      const overCount = this.spoolCount > SPOOL_MAX_ITEMS;
      const overBytes = this.spoolBytes > SPOOL_MAX_BYTES && this.spoolCount > 1;
      const overAge = age > SPOOL_MAX_AGE_MS;
      if (!overCount && !overBytes && !overAge) break;

      this.removeSpoolItem(file, size);
      this.agent.log(`Spool limit reached - dropped oldest undelivered screenshot (${overAge ? 'older than 7 days' : 'spool full'})`);
    }
  }

  // -------------------------------------------------------------------------
  // Capture and delivery
  // -------------------------------------------------------------------------
  tick() {
    if (!this.shouldRun) return;
    this.lastTickAt = Date.now();
    this.ensureSpoolDir();
    if (this.isPermissionPaused()) return; // no capture, so no new permission dialog
    this.captureAndUpload('scheduled').catch((e) => {
      this.agent.log(`screenshot error: ${e.message}`);
    });
  }

  capture() {
    const filepath = path.join(os.tmpdir(), `.easyskill-shot-${process.pid}-${Date.now()}.jpg`);
    try { fs.unlinkSync(filepath); } catch (e) {}
    // `screencapture -x` is silent, `-t jpg` writes JPEG directly. Screen
    // Recording permission is required; without it macOS writes no file.
    return execFileAsync('screencapture', ['-x', '-t', 'jpg', filepath], { timeout: 30000 })
      .then(() => {
        if (!fs.existsSync(filepath)) {
          throw new Error('screencapture produced no file - grant Screen Recording permission to the agent');
        }
        const size = fs.statSync(filepath).size;
        if (!size) throw new Error('capture file is empty');
        return this.downscale(filepath).then(() => ({ filepath, size }));
      });
  }

  // `sips -Z` resamples in place, keeping the aspect ratio.
  downscale(filepath) {
    if (!(this.maxWidth > 0)) return Promise.resolve();
    return execFileAsync('sips', ['-Z', String(this.maxWidth), filepath], { timeout: 30000 })
      .catch((e) => this.agent.log(`Screenshot downscale failed: ${e.message}`));
  }

  encryptBuffer(buf) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', crypto.scryptSync(this.keyId, 'monitoring-salt', 32), iv);
    return Buffer.concat([iv, cipher.update(buf), cipher.final()]);
  }

  // Big payloads on a slow link need more than the generic 15s event timeout.
  uploadTimeoutMs(body) {
    const bytes = (body.image_data && body.image_data.length) || 0;
    return Math.min(120000, 30000 + Math.ceil(bytes / 40000) * 1000);
  }

  async upload(body) {
    const res = await this.agent.post('/api/agent/screenshot', body, { timeoutMs: this.uploadTimeoutMs(body) });
    if (!res || res.success !== true) {
      throw new Error((res && res.error) || 'server did not accept the screenshot');
    }
    return res;
  }

  async captureAndUpload(reason = 'scheduled') {
    if (!this.shouldRun || this.busy) return;
    this.busy = true;
    this.busySince = Date.now();
    try {
      const { filepath, size } = await this.capture();
      let buf;
      try {
        buf = fs.readFileSync(filepath);
      } finally {
        try { fs.unlinkSync(filepath); } catch (e) { /* best effort */ }
      }
      if (!buf.length) throw new Error('screenshot buffer is empty');
      if (buf.length > MAX_IMAGE_BYTES) throw new Error(`screenshot too large (${Math.round(buf.length / 1024 / 1024)}mb)`);

      // Capture worked, so the grant is in place: clear any permission pause.
      this.clearPermissionPause();
      this.consecutiveFailures = 0;

      const body = {
        machine_name: this.config.machineName,
        image_data: this.encryptBuffer(buf).toString('base64'),
        key_id: this.keyId,
        timestamp: new Date().toISOString(),
        reason
      };

      // The shot is safe on disk before the first upload byte goes out.
      this.writeSpoolItem(body);
      this.lastCaptureAt = Date.now();
      this.lastError = '';
      this.agent.log(`Screenshot captured: ${reason} (${Math.round(size / 1024)}kb, ${this.spoolCount} queued)`);

      await this.drainSpool(true);
    } catch (e) {
      this.lastError = e.message;
      this.consecutiveFailures += 1;
      if (this.isPermissionError(e)) {
        this.pauseForPermission();
      } else if (this.consecutiveFailures === 1 || this.consecutiveFailures % 10 === 0) {
        // First failure then every 10th, so a problem is visible in the log
        // without filling it with the same line every two minutes.
        this.agent.log(`Screenshot capture failed (${this.consecutiveFailures}x): ${e.message}`);
      }
    } finally {
      this.busy = false;
      this.busySince = 0;
    }
  }

  // Uploads the oldest queued shot and stops at the first failure, because a
  // failure almost always means the server or network is unreachable.
  async drainSpool(force) {
    if (this.draining) return;
    if (!force && Date.now() < this.backoffUntil) return;

    const files = this.listSpoolFiles();
    if (!files.length) {
      this.rebuildSpoolIndex();
      return;
    }

    this.draining = true;
    try {
      for (const name of files) {
        const file = path.join(this.spoolDir, name);
        let item = null;
        let size = 0;
        try {
          size = fs.statSync(file).size;
          item = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
          // A half-written or corrupt item must not block the queue forever.
          this.removeSpoolItem(file, size);
          this.agent.log(`Dropped unreadable spool item: ${name}`);
          continue;
        }

        const body = item && item.body ? item.body : item;
        if (!body || !body.image_data) {
          this.removeSpoolItem(file, size);
          continue;
        }

        try {
          await this.upload(body);
          this.removeSpoolItem(file, size);
          this.lastUploadAt = Date.now();
          this.lastError = '';
          this.consecutiveDrainFailures = 0;
          this.backoffUntil = 0;
          this.agent.log(`Screenshot delivered (${this.spoolCount} still queued)`);
        } catch (e) {
          // Remember the attempt count on disk for diagnostics, then stop and
          // back off. The capture loop keeps writing new shots meanwhile.
          item.attempts = (Number(item.attempts) || 0) + 1;
          try { fs.writeFileSync(file, JSON.stringify(item), { mode: 0o600 }); } catch (e2) { /* best effort */ }
          this.consecutiveDrainFailures += 1;
          this.lastError = e.message;
          const delay = Math.min(
            RETRY_BACKOFF_BASE_MS * Math.pow(2, Math.min(this.consecutiveDrainFailures - 1, 4)),
            RETRY_BACKOFF_MAX_MS
          );
          this.backoffUntil = Date.now() + delay;
          this.agent.log(`Screenshot delivery failed (${this.consecutiveDrainFailures}x): ${e.message} - ${this.spoolCount} queued, retrying in ${this.pretty(delay)}`);
          return;
        }
      }
      this.rebuildSpoolIndex();
    } finally {
      this.draining = false;
    }
  }

  humanBytes(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}gb`;
    if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}mb`;
    return `${Math.round(bytes / 1024)}kb`;
  }

  pretty(ms) {
    const sec = Math.round(ms / 1000);
    if (sec >= 3600) return `~${Math.round(sec / 3600)}h`;
    if (sec >= 60) return `~${Math.round(sec / 60)}m`;
    return `${sec}s`;
  }
}

module.exports = { ScreenshotMonitor };
