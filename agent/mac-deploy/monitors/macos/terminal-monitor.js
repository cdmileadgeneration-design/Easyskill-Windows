'use strict';
// Terminal command capture for macOS.
//
// Two independent sources, because neither alone is enough:
//
//   1. shell history files - what the person TYPED. zsh is the macOS default,
//      so ~/.zsh_history is the main one; bash, fish and zsh's per-session
//      files are read too. zsh only flushes a command to disk when the session
//      ends (unless INC_APPEND_HISTORY is set), so this is the slower source.
//
//   2. the process table - what the shell is RUNNING right now. Every poll the
//      descendants of Terminal.app / iTerm2 / other terminal apps are compared
//      with the previous poll, and a new child of a shell (python train.py,
//      npm run dev, ssh host, ...) is reported immediately with its command
//      line. Builtins such as `cd` never appear here, which is why the history
//      files are still read.
//
// Both sources produce one row type, a system_events row with
// event_type = 'terminal_command' and a JSON event_data blob, so no schema or
// dashboard change is needed beyond how the System lane prints it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const POLL_INTERVAL_MS = 10000;
const MAX_COMMAND_LENGTH = 2000;
const MAX_RECENT = 500;

// ": 1699999999:0;ls -la" is zsh's extended-history format.
const ZSH_EXTENDED = /^:\s*(\d{10,})\s*:\d+\s*;/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'login', 'sudo']);

// Terminal apps whose children count as "commands run in a terminal". The
// match is against the executable inside the .app bundle.
const TERMINAL_ROOTS = [
  '/Terminal.app/Contents/MacOS/Terminal',
  '/iTerm.app/Contents/MacOS/iTerm2',
  '/iTerm.app/Contents/MacOS/iTerm',
  '/WezTerm.app/',
  '/kitty.app/',
  '/Alacritty.app/',
  '/Hyper.app/',
  '/Warp.app/',
  '/Visual Studio Code.app/Contents/Frameworks/Code Helper (Renderer)'
];

function homePath(relative) {
  return path.join(os.homedir(), relative);
}

function baseName(command) {
  const first = String(command || '').trim().split(/\s+/)[0] || '';
  return path.basename(first);
}

class TerminalMonitor {
  constructor(agent) {
    this.agent = agent;
    this.timer = null;
    this.running = false;

    // history tailing
    this.offsets = {};      // absolute path -> byte offset already read
    this.partial = {};      // absolute path -> trailing incomplete line
    this.recent = new Set();
    this.recentOrder = [];

    // process sampling
    this.seenPids = new Map(); // pid -> command line last reported

    this.stateFile = homePath('Library/Application Support/.easyskill-agent/state/terminal-history.json');
    this.lastPollAt = 0;
    this.lastCommandAt = 0;
    this.sent = 0;
    this.failures = 0;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.loadState();
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_INTERVAL_MS);
    if (this.timer.unref) this.timer.unref();
    console.log('[TerminalMonitor] Started');
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    this.saveState();
    console.log('[TerminalMonitor] Stopped');
  }

  health() {
    if (!this.running) return { ok: false, reason: 'terminal monitor not running' };
    const age = this.lastPollAt ? Date.now() - this.lastPollAt : 0;
    if (age > 180000) return { ok: false, reason: `no terminal poll for ${Math.round(age / 1000)}s` };
    return { ok: true, commands_sent: this.sent, last_command_at: this.lastCommandAt || 0 };
  }

  // -------------------------------------------------------------------------
  // persisted offsets, so a restart never re-sends old history
  // -------------------------------------------------------------------------
  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (raw && raw.offsets && typeof raw.offsets === 'object') {
        this.offsets = raw.offsets;
        const first = Object.keys(this.offsets).length === 0;
        if (!first) return;
      }
    } catch (e) { /* first run */ }
    // No saved state: start at the current end of each file instead of
    // uploading months of history on the first day.
    for (const file of this.historyFiles()) {
      try { this.offsets[file] = fs.statSync(file).size; } catch (e) {}
    }
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const tmp = this.stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ offsets: this.offsets, updated_at: Date.now() }), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (e) { /* diagnostics only */ }
  }

  historyFiles() {
    const files = [
      homePath('.zsh_history'),
      homePath('.bash_history'),
      homePath('.sh_history'),
      homePath('.local/share/fish/fish_history')
    ];
    const dirs = [homePath('.zsh_sessions'), homePath('.bash_sessions')];
    for (const dir of dirs) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch (e) { continue; }
      for (const name of entries) {
        if (/\.(history|history\.session)$/.test(name)) files.push(path.join(dir, name));
      }
    }
    return files;
  }

  // -------------------------------------------------------------------------
  // one poll: read new history bytes, then sample the process table
  // -------------------------------------------------------------------------
  async poll() {
    if (!this.running) return;
    this.lastPollAt = Date.now();
    try {
      this.readHistories();
    } catch (e) {
      this.noteFailure(`history read failed: ${e.message}`);
    }
    try {
      await this.sampleProcesses();
    } catch (e) {
      this.noteFailure(`process sample failed: ${e.message}`);
    }
    this.saveState();
  }

  noteFailure(message) {
    this.failures += 1;
    if (this.failures === 1 || this.failures % 30 === 0) {
      this.agent.log(`TerminalMonitor: ${message} (${this.failures}x)`);
    }
  }

  readHistories() {
    for (const file of this.historyFiles()) {
      let stat = null;
      try { stat = fs.statSync(file); } catch (e) { continue; }
      if (!stat.isFile()) continue;

      let offset = Number(this.offsets[file]);
      if (!isFinite(offset) || offset < 0) offset = stat.size;
      if (stat.size < offset) {
        // Truncated or replaced (history cleaned, shell rewritten it): start over.
        offset = 0;
        this.partial[file] = '';
      }
      if (stat.size === offset) continue;

      let chunk = '';
      try {
        const length = stat.size - offset;
        const buffer = Buffer.alloc(length);
        const fd = fs.openSync(file, 'r');
        try {
          fs.readSync(fd, buffer, 0, length, offset);
        } finally {
          fs.closeSync(fd);
        }
        chunk = buffer.toString('utf8');
      } catch (e) {
        this.noteFailure(`cannot read ${file}: ${e.message}`);
        continue;
      }
      this.offsets[file] = stat.size;

      const pending = (this.partial[file] || '') + chunk;
      const lines = pending.split('\n');
      this.partial[file] = lines.pop() || '';
      this.parseLines(file, lines);
    }
  }

  parseLines(file, lines) {
    const shell = /fish_history$/.test(file) ? 'fish' : /bash/.test(file) ? 'bash' : 'zsh';
    let joined = '';

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i].replace(/\r$/, '');

      if (shell === 'fish') {
        const cmd = /^-\s*cmd:\s*(.*)$/.exec(line);
        if (cmd) {
          this.emit(shell, cmd[1], { source: 'history', file });
        }
        continue;
      }

      // A command continued with a trailing backslash is stored as several
      // physical lines; join them before parsing.
      if (line.endsWith('\\')) {
        joined += line.slice(0, -1) + ' ';
        continue;
      }
      if (joined) {
        line = joined + line;
        joined = '';
      }

      const extended = ZSH_EXTENDED.exec(line);
      if (extended) {
        const startedAt = Number(extended[1]) * 1000;
        this.emit(shell, line.slice(extended[0].length), { source: 'history', file, startedAt });
      } else {
        this.emit(shell, line, { source: 'history', file });
      }
    }
  }

  async sampleProcesses() {
    const table = await this.readProcessTable();
    if (!table.length) return;

    const byPid = new Map();
    const children = new Map();
    for (const row of table) {
      byPid.set(row.pid, row);
      if (!children.has(row.ppid)) children.set(row.ppid, []);
      children.get(row.ppid).push(row);
    }

    const current = new Map();
    const roots = table.filter((row) => TERMINAL_ROOTS.some((marker) => row.command.includes(marker)));
    const queue = roots.map((row) => row.pid);

    while (queue.length) {
      const pid = queue.shift();
      for (const child of children.get(pid) || []) {
        queue.push(child.pid);
        const parent = byPid.get(child.ppid);
        const childName = baseName(child.command);
        // A shell spawning another shell is not a command worth recording
        // (login shells, `sudo -s`, nested zsh); its children are.
        if (!parent || !SHELLS.has(baseName(parent.command))) continue;
        if (SHELLS.has(childName) || childName === 'ps' || childName === '') continue;
        if (!current.has(child.pid)) current.set(child.pid, child.command.trim());
      }
    }

    for (const [pid, command] of current) {
      if (this.seenPids.get(pid) === command) continue;
      this.emit('process', command, { source: 'process', pid });
    }
    this.seenPids = new Map(current);
  }

  readProcessTable() {
    return new Promise((resolve) => {
      execFile('ps', ['-Ao', 'pid=,ppid=,command='], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const rows = [];
        for (const line of String(stdout).split('\n')) {
          const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (!match) continue;
          rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
        }
        resolve(rows);
      });
    });
  }

  emit(shell, command, extra) {
    extra = extra || {};
    let text = String(command || '').trim();
    if (!text) return;
    // zsh stores a stored command's leading spaces escaped as "\ ".
    if (text.startsWith('\\ ')) text = text.slice(1);
    if (text.length > MAX_COMMAND_LENGTH) text = text.slice(0, MAX_COMMAND_LENGTH) + '...';

    const startedAt = extra.startedAt || Date.now();
    // The same typed command can be present in both a per-session file and the
    // main history file; keep one copy within a two-second window.
    const key = `${text}\u0000${Math.floor(startedAt / 2000)}`;
    if (this.recent.has(key)) return;
    this.recent.add(key);
    this.recentOrder.push(key);
    if (this.recentOrder.length > MAX_RECENT) {
      this.recent.delete(this.recentOrder.shift());
    }

    const data = {
      command: text,
      shell,
      source: extra.source || 'history',
      started_at: new Date(startedAt).toISOString()
    };
    if (extra.file) data.history_file = path.basename(extra.file);
    if (extra.pid) data.pid = extra.pid;

    this.sent += 1;
    this.lastCommandAt = Date.now();
    this.agent.logEvent('system_events', {
      event_type: 'terminal_command',
      event_data: JSON.stringify(data),
      timestamp: data.started_at,
      user_name: os.userInfo().username
    });
  }
}

module.exports = { TerminalMonitor };
