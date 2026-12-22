'use strict';
// ---------------------------------------------------------------------------
// macOS session monitor - screen lock/unlock tracking (ManicTime parity).
//
// `notifyutil -g com.apple.screenIsLocked` reads the system state key that
// loginwindow maintains: 1 while the screen is locked, 0 otherwise. Polled
// every 10s - cheap (one forked process) and needs no special permission.
//
// Emits system_events rows the dashboard already understands:
//   screen_locked / screen_unlocked
// ---------------------------------------------------------------------------
const { execFile } = require('child_process');
const os = require('os');

const NOTIFYUTIL = '/usr/bin/notifyutil';
const LOCK_KEY = 'com.apple.screenIsLocked';
const POLL_MS = 10000;

class SessionMonitor {
  constructor(agent) {
    this.agent = agent;
    this.locked = null;      // tri-state: null until first successful read
    this.timer = null;
    this.failures = 0;
  }

  async start() {
    this.agent.log('SessionMonitor: watching screen lock state');
    this.check();
    this.timer = setInterval(() => this.check(), POLL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  check() {
    execFile(NOTIFYUTIL, ['-g', LOCK_KEY], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        this.failures += 1;
        if (this.failures === 1 || this.failures % 50 === 0) {
          this.agent.log(`SessionMonitor: lock query failed (${this.failures}x): ${err.message}`);
        }
        return;
      }
      this.failures = 0;
      // Output looks like "com.apple.screenIsLocked: 0" (or just "0").
      const m = /(\d+)\s*$/.exec(String(stdout || ''));
      if (!m) return;
      const locked = m[1] !== '0';

      if (this.locked === locked) return;
      const first = this.locked === null;
      this.locked = locked;
      if (first) return; // record baseline only - no event at agent startup

      this.agent.log(`SessionMonitor: screen ${locked ? 'locked' : 'unlocked'}`);
      this.agent.logEvent('system_events', {
        event_type: locked ? 'screen_locked' : 'screen_unlocked',
        event_data: JSON.stringify({}),
        timestamp: new Date().toISOString(),
        user_name: os.userInfo().username
      });
    });
  }
}

module.exports = { SessionMonitor };
