'use strict';
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const execFileAsync = promisify(execFile);

// `application frontApp` is not valid AppleScript (the application keyword needs
// a literal), so the old version failed with "Expected end of line but found
// identifier" and no application_usage events were ever recorded.
//
// We ask System Events for the frontmost process, its pid and the name of its
// FRONT window (not `window 1`, which for some apps is an invisible/aux window
// and yielded empty titles). The result is returned on separate lines so a
// title that happens to contain our separator cannot corrupt the parse.
const FOREGROUND_OSASCRIPT = `
on run
    tell application "System Events"
        set frontProc to first application process whose frontmost is true
        set frontApp to name of frontProc
        set frontPid to unix id of frontProc
        set winTitle to ""
        try
            set winTitle to name of front window of frontProc
        on error
            try
                set winTitle to name of window 1 of frontProc
            on error
                set winTitle to ""
            end try
        end try
    end tell
    return frontApp & (character id 10) & winTitle & (character id 10) & (frontPid as text)
end run
`;

// Browsers keep the active tab's title in the window title, but System Events
// only exposes it when Accessibility is granted. When it isn't (or the window
// name came back empty) we try the browser's own AppleScript interface, which
// needs Automation permission instead and returns the ACTIVE TAB title rather
// than whatever window System Events happens to report.
//
// Chromium-based browsers (Chrome, Edge, Brave, Opera, Arc, Vivaldi, Zen)
// all expose the same `title of active tab` AppleScript dictionary. Safari
// uses `name of current tab`. Firefox does not support AppleScript at all,
// so its tab titles rely on System Events (Accessibility) alone.
const BROWSER_TAB_OSASCRIPT = `
on run argv
    set appName to item 1 of argv
    set tabTitle to ""
    try
        if appName is "Safari" then
            tell application "Safari"
                if (count of windows) > 0 then
                    set tabTitle to name of current tab of front window
                end if
            end tell
        else
            -- Chromium-based: Chrome, Chromium, Brave, Edge, Opera, Arc,
            -- Vivaldi, Zen Browser, and any other Chromium fork.
            tell application appName
                if (count of windows) > 0 then
                    set tabTitle to title of active tab of front window
                end if
            end tell
        end if
    on error
        set tabTitle to ""
    end try
    return tabTitle
end run
`;

// Browsers whose active tab title is fetched via AppleScript. Firefox is
// included so it gets the System Events title attempt, but it does not
// support AppleScript automation — its tab titles depend on Accessibility.
const BROWSER_NAMES = new Set([
  'Google Chrome', 'Chromium', 'Brave Browser', 'Microsoft Edge', 'Opera',
  'Safari', 'Firefox', 'Arc', 'Vivaldi', 'Zen Browser', 'Sigma OS',
  'Microsoft Edge', 'Orion', 'SigmaOS'
]);

class ActivityMonitor {
  constructor(agent) {
    this.agent = agent;
    this.currentWindow = null;
    this.windowStartTime = null;
    this.isIdle = false;
    this.pollInterval = null;
    this.idleInterval = null;
    this.heartbeatWindowInterval = null;
    this.warnedScripts = new Set();
    this.pollFailures = 0;
    this.osascriptFailures = 0;
    this.usingFallback = false;
    this.lastPollAt = 0;
    this.lastOkAt = 0;
  }

  // Consumed by the agent supervisor: a poll loop that has not run for over
  // three minutes has lost its timer and is restarted.
  health() {
    if (!this.pollInterval) return { ok: false, reason: 'window poll not scheduled' };
    const age = this.lastPollAt ? Date.now() - this.lastPollAt : 0;
    if (age > 180000) {
      return { ok: false, reason: `no window poll for ${Math.round(age / 1000)}s`, using_fallback: this.usingFallback };
    }
    return { ok: true, using_fallback: this.usingFallback, last_ok_at: this.lastOkAt || 0, failures: this.pollFailures };
  }

  async start() {
    console.log('[ActivityMonitor] Starting...');
    this.lastPollAt = Date.now();
    this.trackWindowChanges();
    this.trackIdleTime();
    this.heartbeatWindowInterval = setInterval(() => this.flushSegment(Date.now(), true), 30000);
  }

  async stop() {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.idleInterval) clearInterval(this.idleInterval);
    if (this.heartbeatWindowInterval) clearInterval(this.heartbeatWindowInterval);
    this.pollInterval = null;
    this.idleInterval = null;
    this.heartbeatWindowInterval = null;
    this.flushSegment(Date.now());
    console.log('[ActivityMonitor] Stopped');
  }

  flushSegment(endTime, continueSegment = false) {
    if (!this.currentWindow || !this.windowStartTime) return;
    const end = Math.max(this.windowStartTime + 1000, Math.min(endTime, Date.now()));
    const duration = end - this.windowStartTime;
    if (duration < 1000) {
      if (continueSegment) this.windowStartTime = end;
      return;
    }
    const sep = '|||';
    const idx = this.currentWindow.indexOf(sep);
    const processName = idx >= 0 ? this.currentWindow.slice(0, idx) : this.currentWindow;
    const rest = idx >= 0 ? this.currentWindow.slice(idx + sep.length) : '';
    // rest may itself contain the separator (title with |||); split only the trailing pid.
    const lastSep = rest.lastIndexOf(sep);
    const title = lastSep >= 0 ? rest.slice(0, lastSep) : rest;
    const pidStr = lastSep >= 0 ? rest.slice(lastSep + sep.length) : '';
    const pid = parseInt(pidStr, 10) || 0;
    this.agent.logEvent('application_usage', {
      process_name: processName,
      window_title: title,
      exe_path: this.currentExePath || '',
      pid: pid,
      start_time: new Date(this.windowStartTime).toISOString(),
      end_time: new Date(end).toISOString(),
      duration: Math.floor(duration / 1000),
      user_name: os.userInfo().username
    });
    this.windowStartTime = continueSegment ? end : null;
  }

  trackWindowChanges() {
    this.pollInterval = setInterval(async () => {
      this.lastPollAt = Date.now();
      try {
        if (this.isIdle) return;
        const windowInfo = await this.getActiveWindow();
        if (!windowInfo) return;

        const newWindow = `${windowInfo.processName}|||${windowInfo.title}|||${windowInfo.pid || 0}`;

        if (newWindow !== this.currentWindow) {
          this.flushSegment(Date.now());
          this.currentWindow = newWindow;
          this.currentExePath = windowInfo.exePath || '';
          this.windowStartTime = Date.now();
        } else if (!this.windowStartTime) {
          this.windowStartTime = Date.now();
          this.currentExePath = windowInfo.exePath || '';
        }
      } catch (e) {
        this.noteFailure(e.message);
      }
    }, 2000);
  }

  trackIdleTime() {
    this.idleInterval = setInterval(async () => {
      try {
        const idleMs = await this.getIdleTimeMs();

        if (idleMs > this.agent.config.idleThreshold && !this.isIdle) {
          this.flushSegment(Date.now() - idleMs);
          this.isIdle = true;
          this.windowStartTime = null;
          this.agent.logEvent('system_events', {
            event_type: 'idle_start',
            event_data: JSON.stringify({ idleMs }),
            timestamp: new Date().toISOString(),
            user_name: os.userInfo().username
          });
          console.log(`[ActivityMonitor] User idle for ${Math.round(idleMs / 1000)}s`);
        } else if (idleMs < this.agent.config.idleThreshold && this.isIdle) {
          this.isIdle = false;
          this.currentWindow = null;
          this.windowStartTime = null;
          this.agent.logEvent('system_events', {
            event_type: 'idle_end',
            event_data: JSON.stringify({ idleMs }),
            timestamp: new Date().toISOString(),
            user_name: os.userInfo().username
          });
          console.log('[ActivityMonitor] User active again');
        }
      } catch (e) {}
    }, 5000);
  }

  async getActiveWindow() {
    // 1. System Events: frontmost app + front window title + pid.
    let frontApp = '';
    let title = '';
    let pid = 0;
    try {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', FOREGROUND_OSASCRIPT],
        { timeout: 5000, maxBuffer: 1024 * 1024 }
      );
      const lines = String(stdout).trim().split('\n');
      frontApp = (lines[0] || '').trim();
      title = (lines[1] || '').trim();
      pid = parseInt((lines[2] || '').trim(), 10) || 0;
      this.pollFailures = 0;
      this.lastOkAt = Date.now();
      if (this.usingFallback) {
        this.usingFallback = false;
        this.agent.log('ActivityMonitor: AppleScript window titles are working again');
      }
      this.osascriptFailures = 0;
    } catch (e) {
      this.noteOsascriptFailure(e.message);
    }

    // 2. Browser tab title: for browsers, always ask the browser's own
    //    AppleScript interface for the ACTIVE TAB title. System Events only
    //    exposes the real tab title when Accessibility is granted; without it
    //    it returns just the app name ("Google Chrome"), which is useless on
    //    a timeline. The browser interface needs Automation permission instead
    //    and returns the exact tab title regardless.
    if (frontApp && BROWSER_NAMES.has(frontApp)) {
      try {
        const { stdout } = await execFileAsync(
          'osascript',
          ['-e', BROWSER_TAB_OSASCRIPT, '--', frontApp],
          { timeout: 5000, maxBuffer: 1024 * 1024 }
        );
        const tabTitle = String(stdout).trim();
        // Prefer the real tab title over whatever System Events reported.
        // If the browser returned nothing (Automation not granted), keep the
        // System Events title as-is.
        if (tabTitle) title = tabTitle;
      } catch (e) { /* Automation not granted or browser not scriptable - keep System Events title */ }
    }

    if (frontApp) {
      const exePath = await this.getExePath(pid);
      return { title, processName: frontApp, exePath, pid };
    }

    // 3. lsappinfo fallback (no TCC needed, app name only).
    const processName = await this.getFrontAppViaLsappinfo();
    if (processName) {
      if (!this.usingFallback) {
        this.usingFallback = true;
        this.agent.log(`ActivityMonitor: using lsappinfo fallback - app names only, no window titles (front app: ${processName})`);
      }
      this.pollFailures = 0;
      return { title: '', processName, exePath: '', pid: 0 };
    }
    return null;
  }

  // `lsappinfo` talks to LaunchServices over its own socket, so it works with no
  // TCC grant at all. It only exposes the application name, never the window
  // title, which is why it is the fallback and not the primary source.
  async getFrontAppViaLsappinfo() {
    try {
      const { stdout } = await execFileAsync('lsappinfo', ['front'], { timeout: 5000, maxBuffer: 1024 * 1024 });
      const asn = String(stdout).trim();
      if (!asn) return '';
      const info = await execFileAsync('lsappinfo', ['info', '-only', 'name', asn], { timeout: 5000, maxBuffer: 1024 * 1024 });
      const match = /"LSDisplayName"\s*=\s*"([^"]*)"/.exec(String(info.stdout));
      return match ? match[1] : '';
    } catch (e) {
      return '';
    }
  }

  async getExePath(pid) {
    if (!pid) return '';
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 3000, maxBuffer: 1024 * 1024 });
      return String(stdout).trim();
    } catch (e) {
      return '';
    }
  }

  noteOsascriptFailure(message) {
    this.osascriptFailures += 1;
    if (this.osascriptFailures === 1 || this.osascriptFailures % 50 === 0) {
      this.agent.log(`ActivityMonitor: AppleScript window read failed (${this.osascriptFailures}x): ${message}`);
      if (this.osascriptFailures === 1) {
        this.agent.log('ActivityMonitor: grant Accessibility to "mac-easyskill-agent" (System Settings > Privacy & Security > Accessibility) to record window titles, including Chrome tab names; grant Automation if browser-tab fallback is needed');
      }
    }
  }

  noteFailure(message) {
    this.pollFailures = (this.pollFailures || 0) + 1;
    if (this.pollFailures === 1 || this.pollFailures % 50 === 0) {
      this.agent.log(`ActivityMonitor: window poll failed (${this.pollFailures}x): ${message}`);
    }
  }

  // Idle time comes straight from ioreg (HIDIdleTime is in nanoseconds).
  async getIdleTimeMs() {
    try {
      const { stdout } = await execFileAsync('ioreg', ['-c', 'IOHIDSystem'], { timeout: 5000, maxBuffer: 1024 * 1024 });
      const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
      if (!match) return 0;
      return Math.floor(Number(match[1]) / 1e6);
    } catch (e) {
      return 0;
    }
  }
}

module.exports = { ActivityMonitor };
