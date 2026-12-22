'use strict';
// macOS screenshot monitor.
//
// Mirrors the Windows agent: capture a downscaled JPEG with `screencapture`,
// encrypt it with AES-256-CBC keyed by key_id, and POST it to
// /api/agent/screenshot. Screenshots do NOT travel through the event batch
// queue - that table only accepts the `screenshots` bookkeeping columns, so a
// raw image sent as an event would be rejected by the dashboard.
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');

// A screenshot that cannot be delivered is retried on later cycles instead of
// being dropped, so a short network outage does not leave a hole in the gallery.
const MAX_PENDING = 15;
const MAX_PENDING_BYTES = 24 * 1024 * 1024;
const PENDING_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024; // dashboard rejects > 15mb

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
    this.busy = false;
    this.pending = [];
    this.consecutiveFailures = 0;
    this.shouldRun = true;

    this.screenshotDir = path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent', 'screenshots');
    this.maxWidth = Number(this.config.screenshotMaxWidth) > 0 ? Number(this.config.screenshotMaxWidth) : 1920;
    this.quality = Number(this.config.screenshotQuality) > 0 ? Number(this.config.screenshotQuality) : 70;
    // Same key derivation the dashboard expects; it records key_id and uses it
    // to decrypt the stored image.
    this.keyId = os.hostname() + os.userInfo().username;
    // Screen Recording permission state, tri-state: null = not observed yet.
    // Transitions are posted to the dashboard so a revoked permission is
    // visible there within one capture cycle instead of failing silently.
    this.permissionGranted = null;
    this.permissionAsked = false;
    this.preflightBin = path.join(__dirname, '..', '..', 'macos', 'preflight');
  }

  async start() {
    if (this.running) return;
    this.running = true;

    if (!this.config.enableScreenshots) {
      this.agent.log('Screenshots disabled in config');
      return;
    }
    const intervalMs = Number(this.config.screenshotInterval) || 120000;
    if (intervalMs <= 0) {
      this.agent.log('Screenshot interval disabled');
      return;
    }

    try { fs.mkdirSync(this.screenshotDir, { recursive: true }); } catch (e) {}

    this.agent.log(`Screenshot dir: ${this.screenshotDir} (hidden)`);
    this.agent.log(`Screenshot interval: ${this.pretty(intervalMs)}`);

    // A single permission problem (Screen Recording not granted) makes every
    // capture fail, so report it clearly but keep the monitor alive: the
    // permission can be granted later without restarting the agent.
    this.interval = setInterval(() => this.tick(), intervalMs);
    if (this.interval.unref) this.interval.unref();
    this.tick();
  }

  async stop() {
    if (this.interval) { clearInterval(this.interval); this.interval = null; }
    this.running = false;
    this.shouldRun = false;
  }

  tick() {
    if (!this.shouldRun) return;
    this.captureAndUpload('scheduled').catch((e) => {
      this.agent.log(`screenshot error: ${e.message}`);
    });
  }

  // Best effort: runs the compiled preflight helper, which asks macOS for the
  // Screen Recording prompt the first time it is missing. Never throws and
  // never blocks a capture - screencapture itself stays the source of truth.
  requestPermissionIfNeeded() {
    if (this.permissionGranted === true || this.permissionAsked) return;
    if (!fs.existsSync(this.preflightBin)) return;
    try {
      require('child_process').execFileSync(this.preflightBin, [], { timeout: 5000, stdio: 'ignore' });
    } catch (e) {
      if (e && e.status === 3) {
        this.permissionAsked = true;
        this.agent.log(
          'ScreenshotMonitor: Screen Recording permission missing - macOS prompt requested. ' +
          'If nothing appears, grant it manually: System Settings > Privacy & Security > Screen & System Audio Recording'
        );
      }
      // Any other failure (helper not compiled, old macOS) is ignored.
    }
  }

  // Transition detector for the Screen Recording permission.
  //   first observation denied  -> emits screenshot_permission_revoked
  //   denied -> granted          -> emits screenshot_permission_granted
  //   granted -> denied          -> emits screenshot_permission_revoked  (employee toggled it off)
  //   first observation granted -> no event (normal startup)
  setPermission(granted, detail) {
    if (this.permissionGranted === granted) return;
    const first = this.permissionGranted === null;
    this.permissionGranted = granted;
    const type = granted ? 'screenshot_permission_granted' : 'screenshot_permission_revoked';
    if (first && granted) return; // quiet, healthy startup
    this.agent.log(`ScreenshotMonitor: screen recording permission ${granted ? 'GRANTED' : 'REVOKED'}${detail ? ` (${detail})` : ''}`);
    try {
      this.agent.logEvent('system_events', {
        event_type: type,
        event_data: JSON.stringify({ detail: detail || '', source: 'screenshot-monitor' }),
        timestamp: new Date().toISOString(),
        user_name: os.userInfo().username
      });
    } catch (e) { /* logging must never break capture */ }
  }

  capture() {
    this.requestPermissionIfNeeded();
    const filepath = path.join(os.tmpdir(), `.easyskill-shot-${process.pid}-${Date.now()}.jpg`);
    // `screencapture -x` is silent, `-t jpg` writes JPEG directly. Screen
    // Recording permission is required; without it macOS writes no file.
    return execFileAsync('screencapture', ['-x', '-t', 'jpg', filepath], { timeout: 30000 })
      .then(() => {
        if (!fs.existsSync(filepath)) {
          this.setPermission(false, 'screencapture produced no file');
          throw new Error(
            'screencapture produced no file - Screen Recording permission is missing or was revoked ' +
            '(employee turned it off). Grant it: System Settings > Privacy & Security > Screen & System Audio Recording'
          );
        }
        const size = fs.statSync(filepath).size;
        if (!size) throw new Error('capture file is empty');
        this.setPermission(true);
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
    if (this.busy) return; // never overlap captures or uploads
    this.busy = true;
    try {
      await this.flushPending();

      const { filepath, size } = await this.capture();
      let buf;
      try {
        buf = fs.readFileSync(filepath);
      } finally {
        try { fs.unlinkSync(filepath); } catch (e) { /* best effort */ }
      }
      if (!buf.length) throw new Error('screenshot buffer is empty');
      if (buf.length > MAX_IMAGE_BYTES) throw new Error(`screenshot too large (${Math.round(buf.length / 1024 / 1024)}mb)`);

      const body = {
        machine_name: this.config.machineName,
        image_data: this.encryptBuffer(buf).toString('base64'),
        key_id: this.keyId,
        timestamp: new Date().toISOString(),
        reason
      };

      try {
        await this.upload(body);
        this.consecutiveFailures = 0;
        this.agent.log(`Screenshot uploaded: ${reason} (${Math.round(size / 1024)}kb)`);
      } catch (e) {
        this.enqueue(body, e, reason);
      }
    } catch (e) {
      this.consecutiveFailures += 1;
      // First failure then every 10th, so a missing permission is visible in
      // the log without filling it with the same line every two minutes.
      if (this.consecutiveFailures === 1 || this.consecutiveFailures % 10 === 0) {
        this.agent.log(`Screenshot capture failed (${this.consecutiveFailures}x): ${e.message}`);
      }
    } finally {
      this.busy = false;
    }
  }

  async flushPending() {
    while (this.pending.length) {
      const item = this.pending[0];
      if (Date.now() - item.at > PENDING_MAX_AGE_MS) {
        this.pending.shift();
        this.agent.log(`Dropped undelivered screenshot older than 1h`);
        continue;
      }
      try {
        await this.upload(item.body);
        this.pending.shift();
        this.consecutiveFailures = 0;
        this.agent.log(`Uploaded queued screenshot (${this.pending.length} still queued)`);
      } catch (e) {
        item.attempts += 1;
        this.agent.log(`Queued screenshot retry failed (${item.attempts}x): ${e.message}`);
        return; // still unreachable - retry on the next cycle
      }
    }
  }

  enqueue(body, error, reason) {
    this.pending.push({ body, at: Date.now(), attempts: 1, reason });
    let bytes = this.pending.reduce((n, item) => n + item.body.image_data.length, 0);
    while (this.pending.length > MAX_PENDING || (bytes > MAX_PENDING_BYTES && this.pending.length > 1)) {
      const dropped = this.pending.shift();
      bytes -= dropped.body.image_data.length;
      this.agent.log('Retry queue full - dropped oldest undelivered screenshot');
    }
    this.agent.log(`Screenshot upload failed, queued for retry: ${error.message} (${this.pending.length} queued)`);
  }

  pretty(ms) {
    const sec = Math.round(ms / 1000);
    if (sec >= 3600) return `~${Math.round(sec / 3600)}h`;
    if (sec >= 60) return `~${Math.round(sec / 60)}m`;
    return `${sec}s`;
  }
}

module.exports = { ScreenshotMonitor };
