'use strict';
const { execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');

const execFileAsync = promisify(execFile);

// Screenshots that could not be uploaded are kept here (bounded) and retried on
// the following cycles instead of being thrown away, so one slow/failed request
// never punches a permanent hole in the gallery.
const MAX_PENDING = 15;
const MAX_PENDING_BYTES = 24 * 1024 * 1024;
const PENDING_MAX_AGE_MS = 60 * 60 * 1000;
const CAPTURE_RETRIES = 2;

const DEFAULT_MAX_WIDTH = 1920;
const DEFAULT_JPEG_QUALITY = 70;

function intInRange(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// On macOS we can capture the screen with osascript + screencapture -C -t jpg.
// The AppleScript helper runs inside the logged-in user session and gets the
// screen bitmap into a temp file, then converts it to a resized JPEG.
const CAPTURE_OSASCRIPT = ({ target, maxWidth, quality }) => `
on run
    set imgPath to "/tmp/screen_" & (random number 4294967295) & ".png"
    do shell script "screencapture -C " & imgPath
    do shell script "sips -s format jpeg -z " & ${maxWidth} & " " & ${maxWidth} & " " & imgPath & " --out " & ${target}
    do shell script "rm -f " & imgPath
    return "ok"
end run
`;

const KEY_SALT = 'monitoring-salt';

function errorMessage(e) {
  const stderr = e && typeof e.stderr === 'string' ? e.stderr.trim() : '';
  if (stderr) return stderr.split('\\\n').slice(-3).join(' ').slice(0, 300);
  return (e && e.message) || String(e);
}

class ScreenshotMonitor {
  constructor(agent) {
    this.agent = agent;
    this.screenshotDir = agent.config.screenshotDir
      ? require('path').resolve(agent.config.screenshotDir)
      : require('os').tmpdir() + '/monitor-agent-screenshots';
    this.captureInterval = null;
    this.initialTimer = null;
    this.keyId = require('os').hostname() + require('os').userInfo().username;
    this.busy = false;
    this.pending = [];
    this.consecutiveFailures = 0;
    this.ensureDir();
  }

  ensureDir() {
    try {
      require('fs').mkdirSync(this.screenshotDir, { recursive: true });
      require('fs').accessSync(this.screenshotDir, require('fs').constants.W_OK);
    } catch (e) {
      const fallback = require('os').tmpdir() + '/monitor-agent-screenshots';
      if (fallback !== this.screenshotDir) {
        try {
          require('fs').mkdirSync(fallback, { recursive: true });
          this.agent.log(`ScreenshotMonitor: ${this.screenshotDir} is not writable (${e.message}) - using ${fallback}`);
          this.screenshotDir = fallback;
        } catch (e2) {
          this.agent.log(`ScreenshotMonitor: cannot create screenshot folder: ${e2.message}`);
        }
      }
    }
  }

  async start() {
    if (this.agent.config.enableScreenshots === false) {
      this.agent.log('ScreenshotMonitor: disabled by config');
      return;
    }
    const interval = this.agent.config.screenshotInterval || 120000;
    this.agent.log(`ScreenshotMonitor: starting (every ${Math.round(interval / 1000)}s, dir ${this.screenshotDir})`);
    this.initialTimer = setTimeout(() => this.captureAndUpload('startup'), 15000);
    this.captureInterval = setInterval(() => this.captureAndUpload('scheduled'), interval);
  }

  async stop() {
    if (this.captureInterval) clearInterval(this.captureInterval);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.captureInterval = null;
    this.initialTimer = null;
    this.agent.log(`ScreenshotMonitor: stopped (${this.pending.length} screenshot(s) never delivered)`);
  }

  async capture() {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filepath = require('path').join(this.screenshotDir, `shot_${timestamp}.jpg`);
    const maxWidth = intInRange(this.agent.config.screenshotMaxWidth, DEFAULT_MAX_WIDTH, 640, 3840);
    const quality = intInRange(this.agent.config.screenshotQuality, DEFAULT_JPEG_QUALITY, 30, 90);
    const script = CAPTURE_OSASCRIPT({ target: filepath, maxWidth, quality });
    try {
      await execFileAsync(
        'osascript',
        ['-e', script],
        { timeout: 20000, maxBuffer: 4 * 1024 * 1024 }
      );
    } catch (e) {
      const msg = errorMessage(e);
      if (/Permission denied|not allowed to record/i.test(msg)) {
        throw new Error(`screen capture blocked - ${msg} (agent is not running with screen recording permission)`);
      }
      throw new Error(msg);
    }
    if (!require('fs').existsSync(filepath)) throw new Error('capture file not created');
    const size = require('fs').statSync(filepath).size;
    if (!size) throw new Error('capture file is empty');
    return { filepath, size };
  }

  async captureWithRetry() {
    let lastError = null;
    for (let attempt = 1; attempt <= CAPTURE_RETRIES; attempt++) {
      try {
        return await this.capture();
      } catch (e) {
        lastError = e;
        if (attempt < CAPTURE_RETRIES) await new Promise((r) => setTimeout(r, 3000));
      }
    }
    throw lastError;
  }

  encryptBuffer(buf) {
    const iv = crypto.randomBytes(16);
    const key = crypto.scryptSync(this.keyId, KEY_SALT, 32);
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    return Buffer.concat([iv, cipher.update(buf), cipher.final()]);
  }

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
    if (this.busy) return;
    this.busy = true;
    try {
      await this.flushPending();

      const { filepath, size } = await this.captureWithRetry();
      let buf;
      try {
        buf = require('fs').readFileSync(filepath);
      } finally {
        try { require('fs').unlinkSync(filepath); } catch (e) { /* best effort */ }
      }
      if (!buf.length) throw new Error('screenshot buffer is empty');

      const body = {
        machine_name: this.agent.config.machineName,
        image_data: this.encryptBuffer(buf).toString('base64'),
        key_id: this.keyId,
        timestamp: new Date().toISOString(),
        reason
      };

      try {
        await this.upload(body);
        this.noteSuccess(size, reason);
      } catch (e) {
        this.enqueue(body, e, reason);
      }
    } catch (e) {
      this.noteFailure(`${reason} capture failed: ${errorMessage(e)}`);
    } finally {
      this.busy = false;
    }
  }

  async flushPending() {
    while (this.pending.length) {
      const item = this.pending[0];
      if (Date.now() - item.at > PENDING_MAX_AGE_MS) {
        this.pending.shift();
        this.agent.log(`ScreenshotMonitor: dropped ${Math.round((Date.now() - item.at) / 60000)}min old undelivered screenshot`);
        continue;
      }
      try {
        await this.upload(item.body);
        this.pending.shift();
        this.consecutiveFailures = 0;
        this.agent.log(`ScreenshotMonitor: uploaded queued screenshot (${this.pending.length} still queued)`);
      } catch (e) {
        item.attempts += 1;
        this.noteFailure(`queued upload failed (${item.attempts}x): ${errorMessage(e)}`);
        return;
      }
    }
  }

  enqueue(body, error, reason) {
    this.pending.push({ body, at: Date.now(), attempts: 1, reason });
    let bytes = this.pending.reduce((n, item) => n + item.body.image_data.length, 0);
    while (this.pending.length > MAX_PENDING || (bytes > MAX_PENDING_BYTES && this.pending.length > 1)) {
      const dropped = this.pending.shift();
      bytes -= dropped.body.image_data.length;
      this.agent.log('ScreenshotMonitor: retry queue full - dropped oldest undelivered screenshot');
    }
    this.noteFailure(`${reason} upload failed, queued for retry: ${errorMessage(error)} (${this.pending.length} queued)`);
  }

  noteSuccess(size, reason) {
    this.consecutiveFailures = 0;
    this.agent.log(`ScreenshotMonitor: uploaded ${reason} screenshot (${Math.round(size / 1024)}kb)`);
  }

  noteFailure(message) {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures === 1 || this.consecutiveFailures % 10 === 0) {
      this.agent.log(`ScreenshotMonitor: ${message} (${this.consecutiveFailures} consecutive failures)`);
    }
  }

  async takeScreenshot(reason = 'manual') {
    await this.captureAndUpload(reason);
  }
}

module.exports = { ScreenshotMonitor };
