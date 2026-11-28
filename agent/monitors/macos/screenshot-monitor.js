'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');
const child_process = require('child_process');

class ScreenshotMonitor {
  constructor(agent) {
    this.agent = agent;
    this.config = agent.config || {};
    this.running = false;
    this.screenshotDir = path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent', 'screenshots');
    this.captureFile = path.join(os.tmpdir(), '.easyskill-screenshot.png');
    this.captureMaxW = this.config.screenshotMaxWidth || 1920;
    this.captureDir = this.screenshotDir;
    this.encoder = null;
    this.interval = null;
    this.captureErrorCount = 0;
    this.shouldRun = true;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    if (!this.config.enableScreenshots) {
      this.agent.log('Screenshots disabled in config');
      return;
    }

    const ss = this.config.screenshotInterval || 120000;
    if (!ss || ss <= 0) {
      this.agent.log('Screenshot interval disabled');
      return;
    }

    try {
      fs.mkdirSync(this.screenshotDir, { recursive: true });
    } catch (e) {}
    try { fs.mkdirSync(this.captureDir, { recursive: true }); } catch (e) {}

    this.agent.log(`Screenshot dir: ${this.screenshotDir} (hidden)`);
    this.agent.log(`Screenshot interval: ${this.pretty(ss)}`);
    this.agent.log('Screenshot monitor started');

    this.interval = setInterval(() => this.tick(), ss).unref();
    if (this.captureFile.endsWith('.png')) {
      this.tick();
    }
  }

  async stop() {
    if (this.interval) { clearInterval(this.interval); this.interval = null; }
    this.running = false;
    this.shouldRun = false;
  }

  tick() {
    if (!this.shouldRun) return;
    this.takeScreenshot().catch((e) => this.agent.log(`screenshot error: ${e.message}`));
  }

  async takeScreenshot() {
    const tmp = this.captureFile;
    if (tmp.endsWith('.png')) {
      try { fs.unlinkSync(tmp); } catch (e) {}
    }
    try {
      await this.captureScreen(tmp);
    } catch (err) {
      this.agent.log(`Capture failed: ${err.message}`);
      return;
    }
    if (tmp.endsWith('.txt')) return;
    try {
      if (tmp.endsWith('.png')) {
        await this.encryptAndUpload(tmp);
      } else if (tmp.endsWith('.heic') || tmp.endsWith('.jpg') || tmp.endsWith('.jpeg')) {
        await this.encryptAndUpload(tmp);
      } else {
        this.agent.log(`Unexpected screenshot filename: ${tmp}`);
      }
    } catch (err) {
      this.agent.log(`Upload failed: ${err.message}`);
    }
    try {
      if (this.captureDir) {
        for (const f of fs.readdirSync(this.captureDir)) {
          if (f.endsWith('.png')) {
            const fp = path.join(this.captureDir, f);
            try {
              fs.statSync(fp);
              const mtime = fs.statSync(fp).mtimeMs;
              if (Date.now() - mtime > 120 * 1000) {
                try {
                  fs.rmSync(fp, { force: true });
                } catch (e) {}
              }
            } catch (e) {}
          }
        }
      }
    } catch (e) {}
  }

  async captureScreen(outputPath) {
    const capture = async () => {
      if (outputPath.endsWith('.png') && !outputPath.endsWith('.txt')) {
        await this.capturePng(outputPath);
      } else if (outputPath.endsWith('.heic') || outputPath.endsWith('.jpg') || outputPath.endsWith('.jpeg')) {
        await this.captureHeic(outputPath);
      } else if (outputPath.endsWith('.txt')) {
        await this.captureText(outputPath);
      }
    };
    await capture();
  }

  async capturePng(outputPath) {
    const captureScripte = child_process.execSync(
      `screencapture -x -R 0,0,${this.captureMaxW},1080 ${outputPath}`,
      { encoding: 'utf8', timeout: 30000 }
    );
    if (!captureScripte) throw new Error('screencapture returned empty output');
    if (!fs.existsSync(outputPath)) throw new Error('screencapture did not create file');
    try {
      const stat = fs.statSync(outputPath);
      if (stat.size > 30 * 1024 * 1024) {
        this.agent.log(`Screenshot too large (${Math.round(stat.size / 1024)} KB), skipping`);
        return;
      }
      const w = this.captureMaxW;
      const command = `sips -z ${w} ${w} --setProperty format jpeg --compress jpeg ${w} ${w} ${outputPath}`;
      child_process.execSync(command, { encoding: 'utf8', timeout: 30000 });
    } catch (e) {
      this.agent.log(`Screenshot resize failed: ${e.message}`);
    }
  }

  async captureHeic(outputPath) {
    try {
      await this.capturePng(outputPath);
      if (!outputPath.endsWith('.png')) {
        throw new Error(`Unexpected capture result: ${outputPath}`);
      }
    } catch (e) {
      throw e;
    }
    try {
      if (!outputPath.endsWith('.png')) {
        await this.capturePng(outputPath);
      }
      if (outputPath.endsWith('.png')) {
        fs.renameSync(outputPath, outputPath.replace(/\.png$/, '.heic'));
      }
    } catch (e) {
      this.agent.log(`HEIC not available: ${e.message}`);
    }
  }

  async captureText(outputPath) {
    const w = this.captureMaxW;
    const url = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;
    try {
      const buf = Buffer.from(url.split(',')[1], 'base64');
      fs.writeFileSync(outputPath, buf);
      if (!fs.existsSync(outputPath)) throw new Error('failed to create screenshot text placeholder');
    } catch (e) {
      this.agent.log(`screenshot text placeholder failed: ${e.message}`);
    }
  }

  async encryptAndUpload(path) {
    const imgBuf = fs.readFileSync(path);
    const imgStr = imgBuf.toString('base64');
    this.agent.logEvent('screenshot', {
      type: 'screenshot',
      data: imgStr,
      machine_name: this.config.machine_name || this.agent.config.machineName,
      timestamp: new Date().toISOString(),
      width: this.captureMaxW,
      height: Math.round(this.captureMaxW * 9 / 16),
      quality: this.config.screenshotQuality || 70
    });
  }

  pretty(sec) {
    if (sec >= 86400) return `~${Math.round(sec / 86400)}d`;
    if (sec >= 3600) return `~${Math.round(sec / 3600)}h`;
    if (sec >= 60) return `~${Math.round(sec / 60)}m`;
    return `${sec}s`;
  }
}

module.exports = { ScreenshotMonitor };
