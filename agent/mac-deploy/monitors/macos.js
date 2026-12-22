'use strict';
const os = require('os');

// Groups the macOS monitors and gives the agent a single health/restart handle.
// Each monitor is started independently: one failing (a wedged `screencapture`,
// a denied AppleScript) must not stop the others from recording.
class MacosAgent {
  constructor(agent) {
    this.agent = agent;
    this.activity = null;
    this.screenshot = null;
    this.website = null;
    this.system = null;
    this.file = null;
    this.usb = null;
    this.terminal = null;
    this.startErrors = {};
  }

  async start() {
    const { ActivityMonitor } = require('./macos/activity-monitor');
    const { ScreenshotMonitor } = require('./macos/screenshot-monitor');
    const { WebsiteMonitor } = require('./macos/website-monitor');
    const { SystemMonitor } = require('./macos/system-monitor');
    const { FileMonitor } = require('./macos/file-monitor');
    const { UsbMonitor } = require('./macos/usb-monitor');
    const { TerminalMonitor } = require('./macos/terminal-monitor');

    this.activity = new ActivityMonitor(this.agent);
    this.screenshot = new ScreenshotMonitor(this.agent);
    this.website = new WebsiteMonitor(this.agent);
    this.system = new SystemMonitor(this.agent);
    this.file = new FileMonitor(this.agent);
    this.usb = new UsbMonitor(this.agent);
    this.terminal = new TerminalMonitor(this.agent);

    await this.startOne('activity', this.activity);
    await this.startOne('screenshot', this.screenshot);
    await this.startOne('website', this.website);
    await this.startOne('system', this.system);
    await this.startOne('file', this.file);
    await this.startOne('usb', this.usb);
    await this.startOne('terminal', this.terminal);
  }

  async startOne(name, monitor) {
    if (!monitor) return;
    try {
      await monitor.start();
      delete this.startErrors[name];
    } catch (e) {
      this.startErrors[name] = e.message;
      this.agent.log(`Error starting ${name} monitor: ${e.message}`);
    }
  }

  async stopOne(name, monitor) {
    if (!monitor) return;
    try {
      await monitor.stop();
    } catch (e) {
      this.agent.log(`Error stopping ${name} monitor: ${e.message}`);
    }
  }

  async stop() {
    await this.stopOne('activity', this.activity);
    await this.stopOne('screenshot', this.screenshot);
    await this.stopOne('website', this.website);
    await this.stopOne('system', this.system);
    await this.stopOne('file', this.file);
    await this.stopOne('usb', this.usb);
    await this.stopOne('terminal', this.terminal);
  }

  // Only the two monitors that drive the core purpose (window tracking and
  // screenshots) report actionable health; the rest are periodic best-effort.
  health() {
    const parts = {};
    for (const [name, monitor] of [['activity', this.activity], ['screenshot', this.screenshot]]) {
      if (!monitor) {
        parts[name] = { ok: false, reason: `${name} monitor not created` };
        continue;
      }
      try {
        parts[name] = typeof monitor.health === 'function' ? monitor.health() : { ok: true };
      } catch (e) {
        parts[name] = { ok: false, reason: e.message };
      }
    }
    const ok = Object.keys(parts).every((name) => parts[name].ok !== false);
    const reason = Object.keys(parts)
      .filter((name) => parts[name].ok === false)
      .map((name) => `${name}: ${parts[name].reason || 'unhealthy'}`)
      .join('; ');
    return { ok, reason: reason || undefined, parts, start_errors: this.startErrors };
  }

  // Restarting the group is deliberate: a stalled monitor usually means the
  // process itself is unhealthy, and re-creating the timers is cheap compared
  // with silently missing screenshots for the rest of the day.
  async restart() {
    this.agent.log('Restarting macOS monitors');
    await this.stop();
    await this.start();
  }
}

module.exports = { MacosAgent };
