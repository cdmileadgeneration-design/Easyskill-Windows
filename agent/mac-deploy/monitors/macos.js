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
  }

  async start() {
    const { ActivityMonitor } = require('./macos/activity-monitor');
    const { ScreenshotMonitor } = require('./macos/screenshot-monitor');
    const { WebsiteMonitor } = require('./macos/website-monitor');
    const { SystemMonitor } = require('./macos/system-monitor');
    const { FileMonitor } = require('./macos/file-monitor');
    const { UsbMonitor } = require('./macos/usb-monitor');

    this.activity = new ActivityMonitor(this.agent);
    this.screenshot = new ScreenshotMonitor(this.agent);
    this.website = new WebsiteMonitor(this.agent);
    this.system = new SystemMonitor(this.agent);
    this.file = new FileMonitor(this.agent);
    this.usb = new UsbMonitor(this.agent);

    await this.activity.start();
    await this.screenshot.start();
    await this.website.start();
    await this.system.start();
    await this.file.start();
    await this.usb.start();
  }

  async stop() {
    await this.activity.stop();
    await this.screenshot.stop();
    await this.website.stop();
    await this.system.stop();
    await this.file.stop();
    await this.usb.stop();
  }
}

module.exports = { MacosAgent };
