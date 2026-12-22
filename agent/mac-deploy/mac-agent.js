'use strict';
// macOS single-binary agent entry point.
//
// This is the entry point bundled into the macOS SEA executable built by
// mac-build.sh. It embeds the same config and behavior as the mac-deploy
// bundle, but the resulting executable does not need the source folder present.
//
// Usage after build:
//   ./dist/mac-easyskill-agent          # run with the embedded config
//   ./dist/mac-easyskill-agent --name "Office-MBP"  # override dashboard name
const os = require('os');

const AGENT_VERSION = '3.2.0';
const SERVER_URL = 'http://3.111.38.240/';
const AGENT_KEY = '6138abd7e31445f9e92c04a55087517fc1869699d2128b04b78cd18381506545';

const DEFAULTS = {
  serverUrl: SERVER_URL,
  agentKey: AGENT_KEY,
  machineName: '',
  sendInterval: 10000,
  batchSize: 50,
  maxQueue: 50000,
  screenshotDir: os.homedir() + '/Library/Application Support/.easyskill-agent/screenshots',
  screenshotInterval: 120000,
  screenshotMaxWidth: 1920,
  screenshotQuality: 70,
  idleThreshold: 300000,
  // Screenshots are disabled. The agent reports timeline data only: front
  // app, window title, browser tab title, how long each was in use, terminal
  // commands, website history, file activity, USB, and system events.
  enableScreenshots: false,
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
  if (process.env.EASYSKILL_SCREENSHOTS === '1') cfg.enableScreenshots = true;
  if (name) {
    cfg.machineName = String(name).replace(/\\s+/g, ' ').trim().slice(0, 80);
  }
  if (!cfg.machineName) {
    cfg.machineName = os.hostname();
  }
  return cfg;
}

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Self-install
//
// The executable is usually run straight out of ~/Downloads. If it only ever
// ran from there, deleting the downloaded folder would stop reporting. So on
// first run it copies itself into the persistent per-user folder, writes the
// LaunchAgent that starts it at login, and lets launchd take over. After that
// the download is disposable, exactly like the Windows deploy.
// ---------------------------------------------------------------------------
const INSTALL_BASE = path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent');
const INSTALLED_EXECUTABLE = path.join(INSTALL_BASE, 'mac-easyskill-agent');
const LAUNCH_AGENT_LABEL = 'com.easyskill.agent';
const LAUNCH_AGENT_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', LAUNCH_AGENT_LABEL + '.plist');

function samePath(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch (e) { return false; }
}

function isInstalledCopy() {
  return samePath(process.execPath, INSTALLED_EXECUTABLE);
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function runLaunchctl(args) {
  try {
    return spawnSync('launchctl', args, { stdio: 'ignore', timeout: 15000 });
  } catch (e) {
    return { status: 1 };
  }
}

function writeLaunchAgentPlist(name) {
  const programArgs = [INSTALLED_EXECUTABLE, '--installed'];
  if (name) programArgs.push('--name', name);
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArgs.map((a) => `    <string>${xmlEscape(a)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(INSTALL_BASE)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>LimitLoadToSessionType</key>',
    '  <array>',
    '    <string>Aqua</string>',
    '  </array>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(path.join(INSTALL_BASE, 'agent.log'))}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(path.join(INSTALL_BASE, 'agent.log'))}</string>`,
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
  fs.writeFileSync(LAUNCH_AGENT_PLIST, xml);
}

// Copies this executable into the persistent folder, registers the LaunchAgent,
// and leaves the rest of the work to launchd. Returns true when launchd took
// over, false when install could not be completed (caller keeps running).
function selfInstall(name, log) {
  if (isInstalledCopy()) return false;
  log(`Installing agent to ${INSTALL_BASE}`);

  try {
    fs.mkdirSync(path.join(INSTALL_BASE, 'state'), { recursive: true });
    fs.mkdirSync(path.dirname(LAUNCH_AGENT_PLIST), { recursive: true });

    const staging = INSTALLED_EXECUTABLE + '.new';
    fs.copyFileSync(process.execPath, staging);
    fs.chmodSync(staging, 0o700);
    // Copying off the download keeps the quarantine flag on macOS, and the SEA
    // injection stripped the runtime signature, so re-apply both here.
    spawnSync('xattr', ['-d', 'com.apple.quarantine', staging], { stdio: 'ignore' });
    spawnSync('codesign', ['--force', '--sign', '-', staging], { stdio: 'ignore' });
    fs.renameSync(staging, INSTALLED_EXECUTABLE);
    log(`Installed executable: ${INSTALLED_EXECUTABLE}`);

    if (name) {
      fs.writeFileSync(path.join(INSTALL_BASE, '.dashboard-name'), name + '\n');
      log(`Dashboard name: ${name}`);
    }

    // Replace any earlier registration so launchd runs the copy we just
    // installed, not a stale path from a previous download.
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null) runLaunchctl(['bootout', `gui/${uid}`, LAUNCH_AGENT_PLIST]);

    writeLaunchAgentPlist(name);
    log(`Wrote LaunchAgent: ${LAUNCH_AGENT_PLIST}`);

    let started = false;
    if (uid !== null) {
      const boot = runLaunchctl(['bootstrap', `gui/${uid}`, LAUNCH_AGENT_PLIST]);
      started = boot.status === 0;
      if (started) runLaunchctl(['kickstart', '-k', `gui/${uid}/${LAUNCH_AGENT_LABEL}`]);
    }
    if (!started) {
      const load = runLaunchctl(['load', '-w', LAUNCH_AGENT_PLIST]);
      started = load.status === 0;
    }
    if (!started) {
      log('launchctl did not register the LaunchAgent');
      return false;
    }
    log('LaunchAgent registered; launchd now runs the installed copy');
    return true;
  } catch (e) {
    log(`Self-install failed: ${e.message}`);
    return false;
  }
}

function statePath(name) {
  const dir = path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent', 'state');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return path.join(dir, name);
}

function logFilePath() {
  return path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent', 'agent.log');
}

function appendLog(file, message, maxBytes) {
  maxBytes = maxBytes || 2 * 1024 * 1024;
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > maxBytes) {
      try { fs.renameSync(file, file + '.1'); } catch (e) {}
    }
    fs.appendFileSync(file, line);
  } catch (e) {}
}

// ---------------------------------------------------------------------------
// Screen Recording permission
//
// macOS grants Screen Recording per binary in System Settings; code cannot
// grant it without MDM. What the agent can do is register itself in that list,
// walk the user through the switch exactly once at install time, and verify the
// result with a real capture. The monitoring loop never opens Settings by
// itself, so there is nothing that keeps asking during the day.
// ---------------------------------------------------------------------------
const SCREEN_CAPTURE_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

// Capture to a temp file: a granted permission writes bytes, a denied one
// writes nothing at all and exits 1.
function testScreenCapture() {
  const target = path.join(os.tmpdir(), `easyskill-screen-test-${process.pid}.jpg`);
  try { fs.unlinkSync(target); } catch (e) {}
  let result = null;
  try {
    result = spawnSync('screencapture', ['-x', '-t', 'jpg', target], { timeout: 30000 });
  } catch (e) {
    return { granted: false, bytes: 0, error: e.message };
  }
  let bytes = 0;
  try {
    bytes = fs.statSync(target).size;
    fs.unlinkSync(target);
  } catch (e) {
    bytes = 0;
  }
  const stderr = result && result.stderr ? String(result.stderr).trim() : '';
  return { granted: bytes > 0, bytes, error: stderr };
}

function openScreenRecordingSettings() {
  try { spawnSync('open', [SCREEN_CAPTURE_SETTINGS_URL], { timeout: 15000 }); } catch (e) {}
}

// Returns 0 when the permission is in place (already or newly granted), 1 when
// the user did not switch it on in time.
async function requestScreenRecording(log) {
  if (testScreenCapture().granted) {
    log('Screen Recording already granted');
    console.log('Screen Recording is already allowed for this agent.');
    return 0;
  }

  log('Screen Recording not granted - asking once now');
  openScreenRecordingSettings();
  console.log('');
  console.log('  macOS needs Screen Recording permission so the agent can send a');
  console.log('  screenshot every 2 minutes. System Settings is open on that pane:');
  console.log('');
  console.log('    Privacy & Security > Screen Recording > turn on "mac-easyskill-agent"');
  console.log('');
  console.log('  This is asked one time only. Waiting for the switch...');
  console.log('');

  const waitSeconds = Number(process.env.EASYSKILL_PERMISSION_WAIT) || 180;
  const deadline = Date.now() + waitSeconds * 1000;
  let lastHint = Date.now();
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (testScreenCapture().granted) {
      log('Screen Recording granted');
      console.log('  Granted. Screenshots start on the next 2-minute cycle.');
      return 0;
    }
    if (Date.now() - lastHint > 60000) {
      lastHint = Date.now();
      console.log(`  still waiting for the "mac-easyskill-agent" switch (${Math.round((deadline - Date.now()) / 1000)}s left)`);
    }
  }

  log('Screen Recording still not granted after waiting');
  console.log('  Not granted yet. Turn on "mac-easyskill-agent" in System Settings, then run');
  console.log('    sudo ./install-system.sh --permissions-only');
  return 1;
}

// ---------------------------------------------------------------------------
// Self-test
//
// "The dashboard shows the agent but no data" has three separate causes that
// look identical from the outside: no Screen Recording grant, no Automation /
// Accessibility grant for System Events, or an upload the server rejects. Each
// one is checked here, as the running agent's own identity, and printed as
// PASS / FAIL. Nothing is installed and nothing is left running.
// ---------------------------------------------------------------------------
function testSystemEvents() {
  try {
    const res = spawnSync('osascript', ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'], { timeout: 20000 });
    const out = res && res.stdout ? String(res.stdout).trim() : '';
    const err = res && res.stderr ? String(res.stderr).trim() : '';
    if (res && res.status === 0 && out) return { ok: true, value: out };
    return { ok: false, error: err || (res ? `exit ${res.status}` : 'osascript did not run') };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function testLsappinfo() {
  try {
    const front = spawnSync('lsappinfo', ['front'], { timeout: 10000 });
    const asn = front && front.stdout ? String(front.stdout).trim() : '';
    if (!asn) return { ok: false, error: 'no front application (is the screen locked?)' };
    const info = spawnSync('lsappinfo', ['info', '-only', 'name', asn], { timeout: 10000 });
    const raw = info && info.stdout ? String(info.stdout) : '';
    const match = /"LSDisplayName"\s*=\s*"([^"]*)"/.exec(raw);
    if (match) return { ok: true, value: match[1] };
    return { ok: false, error: `no LSDisplayName in: ${raw.trim().slice(0, 120)}` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function runSelfTest(agent) {
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' - ' + detail : ''}`);
    agent.log(`selftest ${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ' - ' + detail : ''}`);
  };

  console.log('');
  console.log(`  Agent v${AGENT_VERSION} self-test for "${agent.config.machineName}"`);
  console.log(`  User: ${agent.userName}   Server: ${agent.config.serverUrl}`);
  console.log('');

  // 1. Screen Recording, verified with a real capture.
  const shotsEnabled = agent.config.enableScreenshots !== false;
  const shot = shotsEnabled ? testScreenCapture() : { granted: false, skipped: true };
  if (shotsEnabled) {
    record('Screen Recording (capture a JPEG)', shot.granted,
      shot.granted ? `${Math.round(shot.bytes / 1024)}kb captured` : (shot.error || 'no file written - switch it on in Privacy & Security > Screen Recording'));
  } else {
    console.log('  [SKIP] Screen Recording - screenshots are disabled (EASYSKILL_SCREENSHOTS=0)');
  }

  // 2. System Events via AppleScript - gives window titles.
  const se = testSystemEvents();
  record('Automation + Accessibility (System Events)', se.ok,
    se.ok ? `front app: ${se.value}` : `${se.error} - allow "mac-easyskill-agent" under Privacy & Security > Automation and Accessibility`);

  // 3. lsappinfo fallback - app names with no permission at all.
  const ls = testLsappinfo();
  record('lsappinfo fallback (app names only)', ls.ok, ls.ok ? `front app: ${ls.value}` : ls.error);

  // 4. Terminal commands: at least one shell history file must be readable.
  //    (Commands typed into a fresh session also arrive live from the process
  //    table, but an unreadable history file hides builtins such as `cd`.)
  const home = os.homedir();
  const readableHistory = ['.zsh_history', '.bash_history', '.sh_history', '.local/share/fish/fish_history']
    .map((name) => path.join(home, name))
    .filter((file) => { try { fs.accessSync(file, fs.constants.R_OK); return true; } catch (e) { return false; } });
  if (readableHistory.length) {
    record('Terminal commands (shell history readable)', true, readableHistory.map((f) => path.basename(f)).join(', '));
  } else {
    console.log('  [INFO] no shell history file yet - run one command in Terminal and it appears in the System lane');
  }

  // 5. Server: heartbeat, then one real event through the same ingest path the
  // monitoring loop uses, then the captured screenshot.
  try {
    const hb = await agent.post('/api/agent/heartbeat', {
      machine_name: agent.config.machineName,
      hostname: os.hostname(),
      ip: agent.getLocalIP ? agent.getLocalIP() : '127.0.0.1',
      agent_version: AGENT_VERSION + '-selftest',
      platform: process.platform
    });
    record('Server accepts heartbeat', true, hb && hb.machine_name ? `machine recorded as ${hb.machine_name}` : 'ok');
  } catch (e) {
    record('Server accepts heartbeat', false, e.message);
  }

  try {
    const now = new Date();
    const res = await agent.post('/api/agent/events', {
      batch_id: `selftest-${agent.config.machineName}-${Date.now()}`,
      machine_name: agent.config.machineName,
      events: [{
        _table: 'application_usage',
        process_name: 'easyskill-agent-selftest',
        window_title: 'self-test row',
        exe_path: '',
        start_time: new Date(now.getTime() - 1000).toISOString(),
        end_time: now.toISOString(),
        duration: 1,
        user_name: agent.userName
      }]
    });
    const inserted = res && res.inserted;
    record('Server accepts an application_usage event', inserted === 1,
      inserted === 1 ? 'one test row inserted' : `server replied: ${JSON.stringify(res && (res.errors || res)).slice(0, 200)}`);
  } catch (e) {
    record('Server accepts an application_usage event', false, e.message);
  }

  if (shot.granted) {
    try {
      const target = path.join(os.tmpdir(), `easyskill-selftest-${process.pid}.jpg`);
      try { fs.unlinkSync(target); } catch (e) {}
      spawnSync('screencapture', ['-x', '-t', 'jpg', target], { timeout: 30000 });
      const buf = fs.readFileSync(target);
      try { fs.unlinkSync(target); } catch (e) {}
      const keyId = os.hostname() + agent.userName;
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv('aes-256-cbc', crypto.scryptSync(keyId, 'monitoring-salt', 32), iv);
      const encrypted = Buffer.concat([iv, cipher.update(buf), cipher.final()]);
      const res = await agent.post('/api/agent/screenshot', {
        machine_name: agent.config.machineName,
        image_data: encrypted.toString('base64'),
        key_id: keyId,
        timestamp: new Date().toISOString(),
        reason: 'selftest'
      }, { timeoutMs: 120000 });
      record('Server accepts a screenshot upload', !!(res && res.success), `${Math.round(buf.length / 1024)}kb`);
    } catch (e) {
      record('Server accepts a screenshot upload', false, e.message);
    }
  } else if (shotsEnabled) {
    record('Server accepts a screenshot upload', false, 'skipped: no Screen Recording capture to send');
  } else {
    console.log('  [SKIP] Screenshot upload - screenshots are disabled (EASYSKILL_SCREENSHOTS=0)');
  }

  const failed = results.filter((r) => !r.ok);
  console.log('');
  if (!failed.length) {
    console.log('  All checks passed. Data should appear on the dashboard within one cycle.');
    console.log('  The self-test row is named "easyskill-agent-selftest" and the screenshot has reason "selftest".');
  } else {
    console.log('  Failed checks:');
    for (const f of failed) console.log(`    - ${f.name}`);
    console.log('');
    console.log('  Fix the FAIL lines above, then re-run: sudo ./install-system.sh --selftest');
  }
  console.log('');
  return failed.length ? 1 : 0;
}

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
    this.outboxPath = statePath('outbox.json');
    this.logFile = logFilePath();
    this.platform = process.platform;
    this.isMacOS = this.platform === 'darwin';

    // Health is the handshake with the root guard: the guard reads this file
    // and restarts the agent if it stops being updated, which covers the case
    // launchd cannot see - a process that is alive but wedged (deadlocked
    // screencapture call, stuck event loop).
    this.healthPath = statePath('health.json');
    this.startedAt = new Date().toISOString();
    this.lastHeartbeatOkAt = 0;
    this.lastDeliveryAt = 0;
    this.healthTimer = null;
    this.superviseTimer = null;
    this.superviseFailures = 0;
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

  // Written atomically so the guard never reads half a JSON document.
  writeHealth(extra) {
    let macos = { ok: true, note: 'starting' };
    try {
      const mon = this.monitors.macos;
      if (mon && typeof mon.health === 'function') macos = mon.health();
    } catch (e) {
      macos = { ok: false, reason: e.message };
    }
    const report = Object.assign({
      version: AGENT_VERSION,
      pid: process.pid,
      started_at: this.startedAt,
      updated_at: Date.now(),
      machine_name: this.config.machineName,
      user: this.userName,
      uptime_s: Math.floor(process.uptime()),
      heartbeat_ok_at: this.lastHeartbeatOkAt,
      event_delivery_at: this.lastDeliveryAt,
      queued_events: this.eventBuffer.length,
      monitors: { macos }
    }, extra || {});
    try {
      const tmp = this.healthPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(report, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.healthPath);
    } catch (e) {
      // Health is diagnostics; never take the agent down over it.
    }
  }

  // Keeps the monitor group honest. Timers that silently stop (or a monitor
  // whose start threw during a busy login) are restarted here rather than
  // waiting for the next login or a human.
  async supervise() {
    if (!this.isRunning) return;
    try {
      if (!this.monitors.macos) {
        this.log('Supervisor: macOS monitor missing - starting it');
        await this.startMacosMonitor();
      } else {
        let health = { ok: true };
        try {
          health = this.monitors.macos.health ? this.monitors.macos.health() : { ok: true };
        } catch (e) {
          health = { ok: false, reason: e.message };
        }
        if (health && health.ok === false) {
          this.superviseFailures += 1;
          this.log(`Supervisor: monitor unhealthy (${health.reason || 'unknown'}) - restarting it`);
          try { await this.monitors.macos.stop(); } catch (e) {}
          try {
            await this.monitors.macos.start();
            this.log('Supervisor: monitor restarted');
          } catch (e) {
            this.log(`Supervisor: monitor restart failed: ${e.message}`);
          }
        } else {
          this.superviseFailures = 0;
        }
      }
    } catch (e) {
      this.log(`Supervisor error: ${e.message}`);
    }
    this.writeHealth();
  }

  async startMacosMonitor() {
    // A require failure here (a bundle built without one of the monitor files)
    // used to take the whole process down, so launchd restarted it every 10 s
    // and the dashboard never saw anything but the heartbeat. Report it in
    // health.json and keep the agent (and the other monitors) alive instead.
    let macos;
    try {
      macos = require('./monitors/macos');
    } catch (e) {
      this.log(`Cannot load the macOS monitor group: ${e.message}`);
      this.writeHealth({ monitor_load_error: e.message });
      return;
    }
    this.monitors.macos = new macos.MacosAgent(this);
    try {
      await this.monitors.macos.start();
      this.log('Monitor started: macos');
    } catch (e) {
      this.log(`Error starting macos monitor: ${e.message}`);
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
        this.lastDeliveryAt = Date.now();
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
        agent_version: AGENT_VERSION,
        platform: process.platform
      });
      this.heartbeatFailures = 0;
      this.lastHeartbeatOkAt = Date.now();
    } catch (e) {
      // Silently swallowing this hid a broken URL for a whole release: the
      // machine never appeared and the log said nothing.
      this.heartbeatFailures = (this.heartbeatFailures || 0) + 1;
      if (this.heartbeatFailures === 1 || this.heartbeatFailures % 10 === 0) {
        this.log(`Heartbeat failed (${this.heartbeatFailures}x): ${e.message}`);
      }
    }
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

  post(endpoint, body, options) {
    options = options || {};
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
    return new Promise((resolve, reject) => {
      let url;
      try {
        // serverUrl may end with '/' and endpoint starts with '/', which would
        // build '//api/...' and get a 404 from the server. Join exactly once.
        const base = String(this.config.serverUrl || '').replace(/\/+$/, '');
        const rel = String(endpoint || '').replace(/^\/+/, '');
        url = new URL(base + '/' + rel);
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

    this.healthTimer = setInterval(() => this.writeHealth(), 30000);
    if (this.healthTimer.unref) this.healthTimer.unref();
    this.superviseTimer = setInterval(() => this.supervise(), 60000);
    if (this.superviseTimer.unref) this.superviseTimer.unref();

    if (this.isMacOS) await this.startMacosMonitor();

    this.writeHealth();
    this.log('All monitors started');
  }

  async stop() {
    if (!this.isRunning) return;
    this.log('Stopping agent...');
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.superviseTimer) clearInterval(this.superviseTimer);
    for (const monitor of Object.values(this.monitors)) {
      try { await monitor.stop(); } catch (e) {}
    }
    try { await this.flushEvents(); } catch (e) {}
    this.saveOutbox();
    this.isRunning = false;
    this.writeHealth({ stopped: true });
    this.log(`Agent stopped (${this.eventBuffer.length} events still queued)`);
  }
}

async function main() {
  const argv = parseArgs(process.argv.slice(2));

  if (argv.version) {
    console.log(AGENT_VERSION);
    return;
  }

  const config = normalizeConfig(argv.name || argv.n || null);
  const agent = new MacAgent(config);

  // One-time permission walkthrough used by the installer. Exits instead of
  // starting the monitors, so it can never loop or prompt again.
  if (argv['selftest'] || argv['self-test']) {
    if (process.platform !== 'darwin') {
      console.log('--selftest is macOS only');
      return;
    }
    process.exitCode = await runSelfTest(agent);
    return;
  }

  if (argv['request-permissions']) {
    if (process.platform !== 'darwin') {
      console.log('--request-permissions is macOS only');
      return;
    }
    process.exitCode = await requestScreenRecording((m) => agent.log(m));
    return;
  }

  // First run straight from a download: move into the persistent folder and
  // let launchd own the process from here on.
  if (process.platform === 'darwin' && !argv.installed && !argv['no-install'] && !isInstalledCopy()) {
    if (selfInstall(config.machineName, (m) => agent.log(m))) {
      agent.log('Handing off to launchd - this downloaded copy can now be deleted');
      return;
    }
    agent.log('Continuing from the download folder (self-install did not complete)');
  }

  // Signal handling: when running as the installed service, resist termination.
  // The guard daemon restarts within 15s, but every second of downtime is a gap
  // in the timeline. Only allow graceful stop in selftest/manual modes.
  const isServiceMode = argv.installed || isInstalledCopy();
  const resistSignal = (sig) => {
    if (isServiceMode) {
      agent.log(`Ignoring ${sig} - running as installed service (guard will maintain it)`);
      return;
    }
    agent.log(`Received ${sig} - shutting down`);
    agent.stop().then(() => process.exit(0)).catch(() => process.exit(0));
  };
  process.on('SIGTERM', () => resistSignal('SIGTERM'));
  process.on('SIGINT', () => resistSignal('SIGINT'));
  process.on('SIGHUP', () => resistSignal('SIGHUP'));
  process.on('uncaughtException', (err) => {
    agent.log(`Uncaught exception: ${err.message}`);
    try { agent.saveOutbox(); } catch (e) {}
    // In service mode, don't exit - let the guard restart us. The exception
    // is logged; the next health check will restart if the process is wedged.
    if (!isServiceMode) process.exit(1);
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
