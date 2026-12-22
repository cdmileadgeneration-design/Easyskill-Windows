'use strict';
// ---------------------------------------------------------------------------
// macOS supervisor - the root LaunchDaemon watchdog.
//
// Mirrors agent/supervisor.js on Windows, using launchd primitives instead of
// Task Scheduler / Win32 sessions:
//
//   1. Lives in /usr/local/lib/easyskill-agent (root:wheel, read-only for users)
//   2. Reconciles every 10s: the console (GUI) user must have a live agent
//      running INSIDE their Aqua session - osascript window titles and
//      screencapture only work there, never in a root daemon's context.
//   3. Agents are bootstrapped as per-user LaunchAgents (gui/<uid>), so
//      launchd restarts them instantly if they crash - a second safety net
//      beneath this supervisor and above monitor.js's own state handling.
//   4. Agent of a user who logged out is booted out of their gui domain.
//
// Started by: /Library/LaunchDaemons/com.easyskill.supervisor.plist
//              (RunAtLoad + KeepAlive -> launchd restarts this on any crash)
// ---------------------------------------------------------------------------
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { appendLog, statePath } = require('./lib');

const AGENT_LABEL = 'com.easyskill.agent';
const LOCK_FILE = '/var/run/easyskill-supervisor.lock';
const RECONCILE_MS = 10000;
const AGENT_PLIST_SRC = path.join(__dirname, 'macos', 'com.easyskill.agent.plist');
const LOG_FILE = path.join(__dirname, 'state', 'supervisor.log');

let tracked = new Map(); // uid -> { user, home }

function log(msg) {
  appendLog(LOG_FILE, `[Supervisor] ${msg}`);
  console.log(`[Supervisor] ${msg}`);
}

// ---------------------------------------------------------------------------
// Small exec helper: never throws, always returns trimmed stdout.
// ---------------------------------------------------------------------------
function sh(cmd, args, timeoutMs = 8000) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs }).trim();
  } catch (e) {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Session discovery
// ---------------------------------------------------------------------------
// The user on the physical console (uid 0 / loginwindow = nobody logged in).
function consoleUserId() {
  const out = sh('/usr/bin/stat', ['-f', '%u', '/dev/console']);
  const uid = parseInt(out, 10);
  return Number.isFinite(uid) && uid > 0 ? uid : null;
}

function uidFor(user) {
  const out = sh('/usr/bin/id', ['-u', user]);
  const uid = parseInt(out, 10);
  return Number.isFinite(uid) && uid > 0 ? uid : null;
}

function homeFor(user) {
  const out = sh('/usr/bin/dscl', ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory']);
  const m = out.match(/NFSHomeDirectory:\s*(.+)/);
  const home = m ? m[1].trim() : `/Users/${user}`;
  return fs.existsSync(home) ? home : null;
}

// A user has a gui domain only while their Aqua (loginwindow) session lives -
// SSH-only users and fast-switched-away users fail this check and are skipped.
function hasGuiDomain(uid) {
  try {
    execFileSync('/bin/launchctl', ['print', `gui/${uid}`], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch (e) {
    return false;
  }
}

function detectGuiSessions() {
  const names = new Set();
  const consoleUid = consoleUserId();
  if (consoleUid) {
    const name = sh('/usr/bin/id', ['-un', String(consoleUid)]);
    if (name && name !== 'root') names.add(name);
  }
  // `who` catches fast-user-switched sessions the console query misses;
  // hasGuiDomain() filters out SSH/tty-only logins afterwards.
  const who = sh('/usr/bin/who');
  for (const line of who.split('\n')) {
    const m = line.match(/^(\S+)/);
    if (m && m[1] !== 'root') names.add(m[1]);
  }

  const sessions = [];
  for (const name of names) {
    const uid = uidFor(name);
    if (uid && hasGuiDomain(uid)) sessions.push({ uid, user: name });
  }
  return sessions;
}

// ---------------------------------------------------------------------------
// Agent lifecycle inside a gui/<uid> session
// ---------------------------------------------------------------------------
function ensureAgentPlist(sess, home) {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  const target = path.join(dir, `${AGENT_LABEL}.plist`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Overwrite when the file is missing OR is the legacy mac-deploy plist
    // (same label, different program) - otherwise we would bootstrap the old
    // binary and the new agent would never run.
    let ours = '';
    try { ours = fs.readFileSync(AGENT_PLIST_SRC, 'utf8'); } catch (e) { return null; }
    let current = null;
    try { current = fs.readFileSync(target, 'utf8'); } catch (e) { /* missing */ }
    if (current !== ours) {
      fs.writeFileSync(target, ours);
      // launchd expects a gui-domain plist to be owned by that session's user.
      try { fs.chownSync(target, sess.uid, -1); } catch (e) { /* non-root runs: leave as-is */ }
      log(`installed LaunchAgent for ${sess.user}`);
    }
    return target;
  } catch (e) {
    log(`cannot install LaunchAgent for ${sess.user}: ${e.message}`);
    return null;
  }
}

function agentRunning(uid) {
  try {
    execFileSync('/bin/launchctl', ['print', `gui/${uid}/${AGENT_LABEL}`], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch (e) {
    return false;
  }
}

function startAgent(sess, plist) {
  if (agentRunning(sess.uid)) return true;
  // The legacy installer could have left the label disabled in this gui
  // domain - bootstrap would fail silently forever without this.
  sh('/bin/launchctl', ['enable', `gui/${sess.uid}/${AGENT_LABEL}`]);
  // bootstrap is the modern launchd interface; load is the fallback for
  // older macOS (<= 10.10) still seen in the wild.
  let out = sh('/bin/launchctl', ['bootstrap', `gui/${sess.uid}`, plist], 10000);
  if (/Error|Invalid|Bootstrapping/.test(out)) {
    out = sh('/bin/launchctl', ['load', plist], 10000);
  }
  const ok = agentRunning(sess.uid);
  log(ok ? `agent started for ${sess.user} (uid ${sess.uid})`
         : `FAILED to start agent for ${sess.user}: ${out || 'bootstrap error'}`);
  return ok;
}

function stopAgent(uid) {
  sh('/bin/launchctl', ['bootout', `gui/${uid}/${AGENT_LABEL}`], 8000);
}

// ---------------------------------------------------------------------------
// Reconcile loop - the core "never die" guarantee
// ---------------------------------------------------------------------------
function reconcile() {
  let sessions;
  try {
    sessions = detectGuiSessions();
  } catch (e) {
    log(`session detection failed: ${e.message}`);
    return;
  }

  const seen = new Set();
  for (const sess of sessions) {
    seen.add(sess.uid);
    const home = homeFor(sess.user);
    if (!home) continue;
    const plist = ensureAgentPlist(sess, home);
    if (!plist) continue;
    if (!agentRunning(sess.uid)) {
      // First launch of the session, or the agent died - launchd keeps it
      // alive once bootstrapped; this covers crashes before/during bootstrap.
      startAgent(sess, plist);
    } else if (tracked.has(sess.uid) && tracked.get(sess.uid).user !== sess.user) {
      stopAgent(sess.uid);
      startAgent(sess, plist);
    }
    tracked.set(sess.uid, { user: sess.user, home });
  }

  for (const uid of [...tracked.keys()]) {
    if (!seen.has(uid)) {
      stopAgent(uid);
      log(`user session gone - stopped agent (uid ${uid})`);
      tracked.delete(uid);
    }
  }
}

// ---------------------------------------------------------------------------
// Single-instance lock (a second launchd start must not double-reconcile)
// ---------------------------------------------------------------------------
function acquireLock() {
  try {
    const existing = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10);
    if (Number.isFinite(existing) && existing !== process.pid) {
      process.kill(existing, 0); // throws when the pid is gone
      log(`another supervisor (pid ${existing}) is running - exiting`);
      return false;
    }
  } catch (e) { /* stale/missing lock - take it */ }
  try {
    fs.writeFileSync(LOCK_FILE, String(process.pid));
  } catch (e) {
    log(`cannot write lock file: ${e.message}`);
    return false;
  }
  return true;
}

function releaseLock() {
  try {
    if (fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE);
  } catch (e) { /* best effort */ }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function main() {
  try { fs.mkdirSync(path.join(__dirname, 'state'), { recursive: true }); } catch (e) { /* logged below */ }
  if (!acquireLock()) process.exit(0);

  log(`supervisor starting (pid ${process.pid}, agent dir ${__dirname})`);
  reconcile();
  const timer = setInterval(reconcile, RECONCILE_MS);

  const shutdown = () => {
    clearInterval(timer);
    log('supervisor stopping');
    releaseLock();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', (err) => {
    log(`uncaught exception: ${err.message}`);
    releaseLock();
    process.exit(1); // launchd KeepAlive brings us straight back
  });
}

main();
