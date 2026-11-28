'use strict';
// macOS standalone agent entry point.
//   node mac-agent.js          -> prompt for machine name, then run
//   node mac-agent.js --name X -> use X as the machine name shown on the dashboard
//
// This is a self-contained Mac entry that builds its config in memory from the
// shared server URL / agent key, reads macOS monitors from ./monitors/macos, and
// runs the same monitor loop as monitor.js. It does not depend on config.json
// or config.macos.json being edited on the Mac.
const readline = require('readline');
const os = require('os');

const AGENT_VERSION = '2.2.1';
const SERVER_URL = 'http://3.111.38.240/';
const AGENT_KEY = '6138abd7e31445f9e92c04a55087517fc1869699d2128b04b78cd18381506545';

// Default Mac-only runtime config. Screenshots are off by default because macOS
// requires screen recording / accessibility permission before they can work, and
// without it the agent would fail on every capture.
const DEFAULTS = {
  serverUrl: SERVER_URL,
  agentKey: AGENT_KEY,
  machineName: '',
  sendInterval: 10000,
  batchSize: 50,
  maxQueue: 50000,
  screenshotDir: os.tmpdir() + '/monitor-agent-screenshots',
  screenshotInterval: 120000,
  screenshotMaxWidth: 1920,
  screenshotQuality: 70,
  idleThreshold: 300000,
  enableScreenshots: true,
  enableKeystrokeTracking: false,
  processPollInterval: 300000,
  networkPollInterval: 300000,
  outboxFile: ''
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function normalizeConfig(name) {
  const cfg = Object.assign({}, DEFAULTS);
  if (name) {
    cfg.machineName = String(name).replace(/\s+/g, ' ').trim().slice(0, 80) || os.hostname();
  } else {
    cfg.machineName = os.hostname();
  }
  if (!cfg.machineName) cfg.machineName = 'mac-' + os.hostname();
  return cfg;
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
}

function statePath(name) {
  const dir = path.join(__dirname, 'state');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return path.join(dir, name);
}

const path = require('path');
const fs = require('fs');

// -------------------------------------------------------------------------
// Thin agent shell, copied from monitor.js so the Mac standalone can run
// without depending on monitor.js / lib.js internals.
// -------------------------------------------------------------------------
class MacAgent {
  constructor(config) {
    this.config = config;
    this.monitors = {};
    this.isRunning = false;
    this.eventBuffer = [];
    this.currentBatch = null;
    this.sending = false;
    this.consecutiveFailures = 0;
    this.flushTimer = null;
    this.heartbeatTimer = null;
    this.deliveredCount = 0;
    this.nextAttemptAt = 0;

    this.userName = os.userInfo().username || '';
    this.outboxPath = statePath(`outbox-macos.json`);
    this.logFile = statePath(`agent-macos.log`);
    this.platform = process.platform;
    this.isMacOS = this.platform === 'darwin';
  }

  log(message) {
    appendLog(this.logFile, message);
    console.log(`[Agent] ${message}`);
  }

  logEvent(table, data) {
    this.eventBuffer.push({ _table: table, ...data });
    if (this.eventBuffer.length >= this.config.maxQueue) {
      const dropped = this.eventBuffer.splice(0, Math.floor(this.config.maxQueue / 2));
      this.log(`Queue full - dropped ${dropped.length} oldest events`);
      this.saveOutbox();
    }
    if (this.eventBuffer.length >= this.config.batchSize && !this.sending) {
      this.flushEvents();
    }
  }

  loadOutbox() {
    try {
      if (fs.existsSync(this.outboxPath)) {
        const saved = JSON.parse(fs.readFileSync(this.outboxPath, 'utf8'));
        if (Array.isArray(saved)) {
          if (saved.length) this.eventBuffer = saved.concat(this.eventBuffer);
        } else if (saved && Array.isArray(saved.events)) {
          this.eventBuffer = saved.events.concat(this.eventBuffer);
          this.currentBatch = saved.batch || null;
        }
        if (this.eventBuffer.length) {
          this.log(`Restored ${this.eventBuffer.length} unsent events from outbox`);
        }
      }
    } catch (e) {
      this.log('Outbox load error: ' + e.message);
    }
  }

  saveOutbox() {
    try {
      if (this.eventBuffer.length === 0) {
        this.currentBatch = null;
        if (fs.existsSync(this.outboxPath)) fs.unlinkSync(this.outboxPath);
        return;
      }
      const tmp = this.outboxPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ batch: this.currentBatch, events: this.eventBuffer }));
      fs.renameSync(tmp, this.outboxPath);
    } catch (e) {
      this.log('Outbox save error: ' + e.message);
    }
  }

  async flushEvents() {
    if (this.sending || this.eventBuffer.length === 0) return;
    if (Date.now() < (this.nextAttemptAt || 0)) return;
    this.sending = true;
    try {
      while (this.eventBuffer.length > 0) {
        if (!this.currentBatch) {
          const events = this.eventBuffer.slice(0, this.config.batchSize);
          this.currentBatch = {
            id: `${this.config.machineName}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
            events
          };
        }
        const res = await this.post('/api/agent/events', {
          batch_id: this.currentBatch.id,
          events: this.currentBatch.events,
          machine_name: this.config.machineName
        });
        if (!res || res.success !== true) {
          throw new Error(res?.error || (res?.errors && res.errors[0]) || 'server rejected batch');
        }
        this.deliveredCount += this.currentBatch.events.length;
        this.eventBuffer.splice(0, this.currentBatch.events.length);
        this.currentBatch = null;
        this.consecutiveFailures = 0;
        this.nextAttemptAt = 0;
      }
      this.saveOutbox();
      if (this.deliveredCount) {
        this.log(`Delivered ${this.deliveredCount} events`);
        this.deliveredCount = 0;
      }
    } catch (e) {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures === 1 || this.consecutiveFailures % 10 === 0) {
        this.log(`Send failed (${this.consecutiveFailures}x): ${e.message}. ${this.eventBuffer.length} events queued.`);
      }
      this.saveOutbox();
      this.nextAttemptAt = Date.now() + Math.min(5000 * Math.pow(2, Math.min(this.consecutiveFailures, 4)), 60000);
    } finally {
      this.sending = false;
    }
  }

  async sendHeartbeat() {
    try {
      await this.post('/api/agent/heartbeat', {
        machine_name: this.config.machineName,
        hostname: os.hostname(),
        ip: this.getLocalIP(),
        agent_version: AGENT_VERSION
      });
    } catch (e) { /* offline is fine - heartbeat retries */ }
  }

  getLocalIP() {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name]) {
        if (net.family === 'IPv4' && !net.internal) return net.address;
      }
    }
    return '127.0.0.1';
  }

  post(endpoint, body, options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
    return new Promise((resolve, reject) => {
      let url;
      try {
        url = new URL(this.config.serverUrl.replace(/\/+$/, '') + endpoint);
      } catch (e) {
        return reject(new Error('invalid serverUrl: ' + this.config.serverUrl));
      }
      const data = JSON.stringify(body);
      const client = url.protocol === 'https:' ? require('https') : require('http');
      const req = client.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Agent-Key': this.config.agentKey,
          'Content-Length': Buffer.byteLength(data)
        },
        timeout: timeoutMs
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (e) { parsed = { error: raw.slice(0, 200) }; }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const msg = parsed?.error || `HTTP ${res.statusCode}`;
            if (res.statusCode === 401) {
              return reject(new Error(`authentication rejected - check agentKey matches the server (${msg})`));
            }
            return reject(new Error(`HTTP ${res.statusCode}: ${msg}`));
          }
          resolve(parsed);
        });
      });
      req.on('error', reject);
      req.setTimeout(timeoutMs, () => { req.destroy(new Error(`timeout after ${Math.round(timeoutMs / 1000)}s`)); });
      req.write(data);
      req.end();
    });
  }

  async start() {
    if (this.isRunning) return;
    this.log(`Starting macOS agent v${AGENT_VERSION}`);
    this.log(`Machine: ${this.config.machineName}`);
    this.log(`Server:  ${this.config.serverUrl}`);
    this.log(`User:    ${this.userName}`);
    this.log(`Platform: ${this.platform} (macOS)`);

    this.loadOutbox();
    this.isRunning = true;

    this.flushTimer = setInterval(() => this.flushEvents(), this.config.sendInterval);
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), 60000);
    this.sendHeartbeat();
    this.flushEvents();

    if (this.isMacOS) {
      const macos = require('./monitors/macos');
      this.monitors.macos = new macos.MacosAgent(this);
      try {
        await this.monitors.macos.start();
        this.log('Monitor started: macos');
      } catch (e) {
        this.log(`Error starting macos monitor: ${e.message}`);
      }
    }

    this.log('All monitors started');
  }

  async stop() {
    if (!this.isRunning) return;
    this.log('Stopping agent...');
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const monitor of Object.values(this.monitors)) {
      try { await monitor.stop(); } catch (e) {}
    }
    try { await this.flushEvents(); } catch (e) {}
    this.saveOutbox();
    this.isRunning = false;
    this.log(`Agent stopped (${this.eventBuffer.length} events still queued)`);
  }
}

function appendLog(file, message, maxBytes = 2 * 1024 * 1024) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) {
      try { fs.renameSync(file, `${file}.1`); } catch (e) {}
    }
    fs.appendFileSync(file, line);
  } catch (e) { /* never let logging kill the agent */ }
}

// -------------------------------------------------------------------------
// Startup: ask for the machine name unless --name was passed
// -------------------------------------------------------------------------
async function main() {
  const argv = parseArgs(process.argv.slice(2));
  let name = argv.name || argv.n || null;

  if (!name) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const hostname = os.hostname();
    const answer = await new Promise((resolve) => {
      rl.question(`Name this Mac (shown on dashboard) [${hostname}]: `, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
    const trimmed = String(answer).trim();
    name = trimmed === '' ? null : trimmed;
  }

  const config = normalizeConfig(name);
  log(`Dashboard name: ${config.machineName}`);
  log(`Server: ${config.serverUrl}`);

  const agent = new MacAgent(config);
  process.on('SIGTERM', () => agent.stop().then(() => process.exit(0)));
  process.on('SIGINT', () => agent.stop().then(() => process.exit(0)));
  process.on('uncaughtException', (err) => {
    agent.log(`Uncaught exception: ${err.message}`);
    try { agent.saveOutbox(); } catch (e) {}
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => agent.log(`Unhandled rejection: ${reason}`));

  try {
    await agent.start();
  } catch (err) {
    agent.log(`Failed to start: ${err.message}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Failed to start mac-agent:', err);
  process.exit(1);
});
