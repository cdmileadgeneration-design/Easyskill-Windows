'use strict';
const os = require('os');

class MacosAgent {
  constructor(agent) {
    this.agent = agent;
    this.activity = null;
    this.screenshot = null;
    this.website = null;
    this.system = null;
    this.file = null;
    this.usb = null;
    this.session = null;
    this.tabs = null;
  }

  async start() {
    // Each monitor is constructed AND started inside its own try/catch: one
    // broken monitor (bad require, missing tool, TCC quirk) must never take
    // the rest of the agent down with it.
    const defs = [
      ['activity', './macos/activity-monitor', 'ActivityMonitor'],
      ['screenshot', './macos/screenshot-monitor', 'ScreenshotMonitor'],
      ['website', './macos/website-monitor', 'WebsiteMonitor'],
      ['system', './macos/system-monitor', 'SystemMonitor'],
      ['file', './macos/file-monitor', 'FileMonitor'],
      ['usb', './macos/usb-monitor', 'UsbMonitor'],
      ['session', './macos/session-monitor', 'SessionMonitor'],
      ['tabs', './macos/tabs-monitor', 'TabsMonitor']
    ];

    for (const [name, mod, cls] of defs) {
      try {
        const Ctor = require(mod)[cls];
        this[name] = new Ctor(this.agent);
        await this[name].start();
        this.agent.log(`Monitor started: ${name}`);
      } catch (e) {
        this[name] = null;
        this.agent.log(`Error starting ${name} monitor: ${e.message}`);
      }
    }
  }

  async stop() {
    for (const monitor of Object.values(this)) {
      if (!monitor || typeof monitor.stop !== 'function') continue;
      try { await monitor.stop(); } catch (e) { /* best effort */ }
    }
  }
}

module.exports = { MacosAgent };
