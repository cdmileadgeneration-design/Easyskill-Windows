'use strict';
// ---------------------------------------------------------------------------
// macOS browser tabs monitor - live "what tabs are open" collection.
//
// The website monitor only reads *history* (pages visited); this collects the
// tabs that are open RIGHT NOW in Safari and Chrome via AppleScript, which
// requires the Automation permission (macOS prompts once:
// "easyskill wants to control Safari").
//
//   - every poll, newly opened tabs are emitted to website_visits so they
//     appear in the dashboard's Websites panel/timeline
//   - whenever the open-tab set changes (throttled to 60s), a snapshot is
//     emitted to system_events as event_type='browser_tabs'
//   - Automation denied/granted transitions are posted as
//     automation_permission_denied/granted so a revoked permission is visible
//     on the dashboard within one poll
// ---------------------------------------------------------------------------
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const execFileAsync = promisify(execFile);

const POLL_MS = 30000;
const SNAPSHOT_MIN_MS = 60000;
const MAX_TABS_PER_BROWSER = 200;

// AppleScript `tab` and `linefeed` are language constants - no escape-string
// games needed. pgrep guards each script: `tell application "Safari"` would
// otherwise LAUNCH Safari on a machine where it is not running.
const BROWSERS = {
  safari: {
    pgrepName: 'Safari',
    script: `
      tell application "Safari"
        set out to ""
        repeat with w in windows
          repeat with t in tabs of w
            set out to out & (URL of t) & tab & (name of t) & linefeed
          end repeat
        end repeat
        return out
      end tell`
  },
  chrome: {
    pgrepName: 'Google Chrome',
    script: `
      tell application "Google Chrome"
        set out to ""
        repeat with w in windows
          repeat with t in tabs of w
            set out to out & (URL of t) & tab & (title of t) & linefeed
          end repeat
        end repeat
        return out
      end tell`
  }
};

class TabsMonitor {
  constructor(agent) {
    this.agent = agent;
    this.timer = null;
    this.tabs = { safari: null, chrome: null };   // null = not observed yet
    this.perm = { safari: null, chrome: null };   // Automation grant, tri-state
    this.lastSnapshotAt = 0;
    this.lastSnapshotJson = '';
    this.failures = { safari: 0, chrome: 0 };
  }

  async start() {
    this.agent.log('TabsMonitor: watching open Safari/Chrome tabs (every 30s)');
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    if (this.timer.unref) this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  isRunning(pgrepName) {
    return new Promise((resolve) => {
      execFile('/usr/bin/pgrep', ['-x', pgrepName], { timeout: 3000 }, (err) => resolve(!err));
    });
  }

  async poll() {
    for (const [browser, spec] of Object.entries(BROWSERS)) {
      try {
        if (!(await this.isRunning(spec.pgrepName))) {
          // Browser closed: clear the open set so reopening counts as new.
          this.tabs[browser] = [];
          continue;
        }
        const { stdout } = await execFileAsync('osascript', ['-e', spec.script], { timeout: 8000 });
        const tabs = this.parse(stdout);
        this.failures[browser] = 0;
        this.setPermission(browser, true);
        this.ingest(browser, tabs);
      } catch (e) {
        const msg = e.message || '';
        if (/isn't running|1081|Application isn/i.test(msg)) {
          this.tabs[browser] = [];
          continue;
        }
        if (/not authorized|assistive|not allowed|1743|1002|25211/i.test(msg)) {
          this.setPermission(browser, false, msg);
          continue;
        }
        this.failures[browser] = (this.failures[browser] || 0) + 1;
        if (this.failures[browser] === 1 || this.failures[browser] % 50 === 0) {
          this.agent.log(`TabsMonitor: ${browser} poll failed (${this.failures[browser]}x): ${msg}`);
        }
      }
    }
    this.maybeSnapshot();
  }

  parse(stdout) {
    const tabs = [];
    for (const line of String(stdout || '').split('\n')) {
      if (!line) continue;
      const tabAt = line.indexOf('\t');
      const url = tabAt === -1 ? line : line.slice(0, tabAt);
      const title = tabAt === -1 ? '' : line.slice(tabAt + 1);
      if (url) tabs.push({ url, title });
      if (tabs.length >= MAX_TABS_PER_BROWSER) break;
    }
    return tabs;
  }

  // First observation only seeds the baseline (no flood of "opened" events for
  // tabs that were already open); later polls emit visits for newly opened tabs.
  ingest(browser, tabs) {
    const prev = this.tabs[browser];
    this.tabs[browser] = tabs;
    if (prev === null || prev === undefined) return;

    const known = new Set(prev.map((t) => t.url));
    for (const t of tabs) {
      if (known.has(t.url)) continue;
      this.agent.logEvent('website_visits', {
        url: t.url,
        title: t.title,
        browser,
        visit_time: new Date().toISOString(),
        duration: 0,
        user_name: os.userInfo().username
      });
    }
  }

  // Snapshot of everything currently open, only when the set changed and at
  // most once a minute - keeps the Events panel readable while browsing.
  maybeSnapshot() {
    const now = Date.now();
    const snapshot = {
      safari: this.tabs.safari || [],
      chrome: this.tabs.chrome || []
    };
    const json = JSON.stringify(snapshot);
    if (json === this.lastSnapshotJson) return;
    if (now - this.lastSnapshotAt < SNAPSHOT_MIN_MS) return;
    this.lastSnapshotJson = json;
    this.lastSnapshotAt = now;
    if (!snapshot.safari.length && !snapshot.chrome.length && this.tabs.safari === null) return;

    this.agent.logEvent('system_events', {
      event_type: 'browser_tabs',
      event_data: JSON.stringify({
        safari_count: snapshot.safari.length,
        chrome_count: snapshot.chrome.length,
        safari: snapshot.safari.slice(0, 50),
        chrome: snapshot.chrome.slice(0, 50)
      }),
      timestamp: new Date().toISOString(),
      user_name: os.userInfo().username
    });
  }

  // Automation permission transition (per browser - TCC tracks them apart).
  setPermission(browser, granted, detail) {
    if (this.perm[browser] === granted) return;
    const first = this.perm[browser] === null;
    this.perm[browser] = granted;
    if (first && granted) return; // healthy - prompt already accepted
    const type = granted ? 'automation_permission_granted' : 'automation_permission_denied';
    this.agent.log(`TabsMonitor: ${browser} automation ${granted ? 'GRANTED' : 'DENIED'}${detail ? ` (${detail})` : ''}${granted ? '' : ` - accept "agent wants to control ${browser === 'safari' ? 'Safari' : 'Google Chrome'}" or enable it in System Settings > Privacy & Security > Automation`}`);
    try {
      this.agent.logEvent('system_events', {
        event_type: type,
        event_data: JSON.stringify({ browser, detail: detail || '', source: 'tabs-monitor' }),
        timestamp: new Date().toISOString(),
        user_name: os.userInfo().username
      });
    } catch (e) { /* logging must never break polling */ }
  }
}

module.exports = { TabsMonitor };
