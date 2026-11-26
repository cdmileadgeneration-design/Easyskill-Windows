'use strict';
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const execFileAsync = promisify(execFile);

const FOREGROUND_OSASCRIPT = `
on run
    set frontApp to name of first application process whose frontmost is true
    tell application "System Events" to set winTitle to (name of window 1 of application frontApp)
    return frontApp & "|||" & winTitle
end run
`;

const IDLE_OSASCRIPT = `
on run
    tell application "System Events" to set idleSecs to (do shell script "ioreg -c IOUserIdleTime -r | grep -i 'IdleTime' | tail -1 | awk '{print \\\\$4}' | sed 's/^0*//'")
    return idleSecs
end run
`;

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
  }

  async start() {
    console.log('[ActivityMonitor] Starting...');
    this.trackWindowChanges();
    this.trackIdleTime();
    this.heartbeatWindowInterval = setInterval(() => this.flushSegment(Date.now(), true), 30000);
  }

  async stop() {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.idleInterval) clearInterval(this.idleInterval);
    if (this.heartbeatWindowInterval) clearInterval(this.heartbeatWindowInterval);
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
    const [processName, title] = this.currentWindow.split('|||');
    this.agent.logEvent('application_usage', {
      process_name: processName,
      window_title: title,
      exe_path: '',
      start_time: new Date(this.windowStartTime).toISOString(),
      end_time: new Date(end).toISOString(),
      duration: Math.floor(duration / 1000),
      user_name: os.userInfo().username
    });
    this.windowStartTime = continueSegment ? end : null;
  }

  async runAppleScript(script, timeoutMs = 5000) {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-e', script],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 }
    );
    return stdout.trim();
  }

  trackWindowChanges() {
    this.pollInterval = setInterval(async () => {
      try {
        if (this.isIdle) return;
        const windowInfo = await this.getActiveWindow();
        if (!windowInfo) return;

        const newWindow = `${windowInfo.processName}|||${windowInfo.title}`;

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
    try {
      const stdout = await this.runAppleScript(FOREGROUND_OSASCRIPT);
      if (stdout && stdout.trim()) {
        const parts = stdout.split('|||');
        const title = parts[1] || '';
        this.pollFailures = 0;
        return {
          title,
          processName: parts[0] || 'unknown',
          exePath: '',
          pid: 0
        };
      }
      this.noteFailure('no window info returned');
    } catch (e) {
      this.noteFailure(e.message);
    }
    return null;
  }

  noteFailure(message) {
    this.pollFailures = (this.pollFailures || 0) + 1;
    if (this.pollFailures === 1 || this.pollFailures % 50 === 0) {
      this.agent.log(`ActivityMonitor: window poll failed (${this.pollFailures}x): ${message}`);
    }
  }

  async getIdleTimeMs() {
    try {
      const stdout = await this.runAppleScript(IDLE_OSASCRIPT);
      return parseInt((stdout || '').trim()) || 0;
    } catch (e) {
      return 0;
    }
  }
}

module.exports = { ActivityMonitor };
