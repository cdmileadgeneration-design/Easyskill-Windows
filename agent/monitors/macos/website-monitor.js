'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

class WebsiteMonitor {
  constructor(agent) {
    this.agent = agent;
    this.lastChecked = {};
    this.checkInterval = null;
    // Safari's History.db stores visit_time relative to the WebKit epoch
    // (2001-01-01), not 1970 - detected from the first row we read. Without
    // this the "new visits since last poll" filter never matches and Safari
    // history never reaches the dashboard.
    this.safariMicros = false;
    this.safariEpochMs = 978307200000;
    // Full Disk Access state for ~/Library/Safari (tri-state).
    this.safariDiskGranted = null;
  }

  homeDir() {
    return os.homedir();
  }

  async start() {
    console.log('[WebsiteMonitor] Starting...');
    this.checkBrowsers();
    this.checkInterval = setInterval(() => this.checkBrowsers(), 60000);
  }

  async stop() {
    if (this.checkInterval) clearInterval(this.checkInterval);
    console.log('[WebsiteMonitor] Stopped');
  }

  async checkBrowsers() {
    await this.parseChrome();
    await this.parseSafari();
    await this.parseFirefox();
  }

  async parseChrome() {
    const dbPaths = this.chromeHistoryPaths();
    for (const dbPath of dbPaths) {
      try {
        await this.parseChromeHistory(dbPath);
      } catch (e) {
        const n = (this.parseFailures = (this.parseFailures || 0) + 1);
        if (n === 1 || n % 50 === 0) this.agent.log(`WebsiteMonitor: chrome history read failed (${n}x): ${e.message}`);
      }
    }
  }

  chromeHistoryPaths() {
    const out = [];
    const userDir = this.homeDir();
    const base = path.join(userDir, 'Library', 'Application Support', 'Google', 'Chrome', 'User Data');
    if (!fs.existsSync(base)) return out;
    try {
      for (const entry of fs.readdirSync(base)) {
        if (entry === 'Default' || /^Profile \d+$/.test(entry)) {
          const hist = path.join(base, entry, 'History');
          if (fs.existsSync(hist)) out.push(hist);
        }
      }
    } catch (e) { /* profile folder unreadable */ }
    return out;
  }

  async parseChromeHistory(dbPath) {
    const tempPath = path.join(os.tmpdir(), `chrome_history_${Date.now()}.db`);
    let SQL;
    try {
      SQL = require('sql.js');
      fs.copyFileSync(dbPath, tempPath);
      const db = new SQL.Database(fs.readFileSync(tempPath));
      const lastCheck = this.lastChecked.chrome || 0;
      const windowsEpochOffset = 11644473600000000;
      const minTime = (lastCheck * 1000) + windowsEpochOffset;

      const query = lastCheck === 0
        ? `SELECT url, title, last_visit_time, visit_count FROM urls ORDER BY last_visit_time DESC LIMIT 1`
        : `SELECT url, title, last_visit_time, visit_count FROM urls WHERE last_visit_time > ${minTime} ORDER BY last_visit_time DESC LIMIT 50`;

      const results = [];
      const stmt = db.prepare(query);
      while (stmt.step()) results.push(stmt.getAsObject());
      stmt.free();

      if (lastCheck === 0) {
        this.lastChecked.chrome = Date.now();
        db.close();
        return;
      }

      for (const row of results) {
        const visitTime = new Date((row.last_visit_time - windowsEpochOffset) / 1000).toISOString();
        this.agent.logEvent('website_visits', {
          url: row.url || '',
          title: row.title || '',
          browser: 'chrome',
          visit_time: visitTime,
          duration: 0,
          user_name: os.userInfo().username
        });
      }

      this.lastChecked.chrome = Date.now();
      db.close();
    } finally {
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (e) {}
    }
  }

  async parseSafari() {
    const dbPath = path.join(this.homeDir(), 'Library', 'Safari', 'History.db');
    if (!fs.existsSync(dbPath)) {
      // Folder exists but the file is invisible -> Full Disk Access denied.
      if (this.safariDiskGranted !== false) this.setSafariDisk(false, 'History.db not visible');
      return;
    }
    try {
      await this.parseSafariHistory(dbPath);
      this.setSafariDisk(true);
    } catch (e) {
      if (/not permitted|operation not permitted|EPERM|Permission denied|read error/i.test(e.message)) {
        this.setSafariDisk(false, e.message);
      }
      const n = (this.parseFailures = (this.parseFailures || 0) + 1);
      if (n === 1 || n % 50 === 0) this.agent.log(`WebsiteMonitor: safari history read failed (${n}x): ${e.message}`);
    }
  }

  // Tracks Full Disk Access for the Safari folder: without it macOS hides
  // ~/Library/Safari entirely and the copy throws EPERM. Transitions are
  // posted so the dashboard shows why Safari history is missing.
  setSafariDisk(granted, detail) {
    if (this.safariDiskGranted === granted) return;
    const first = this.safariDiskGranted === null;
    this.safariDiskGranted = granted;
    if (first && granted) return; // healthy startup - stay quiet
    const type = granted ? 'full_disk_access_granted' : 'full_disk_access_denied';
    this.agent.log(`WebsiteMonitor: Safari folder access ${granted ? 'OK' : 'DENIED'}${detail ? ` (${detail})` : ''}${granted ? '' : ' - grant Full Disk Access: System Settings > Privacy & Security > Full Disk Access'}`);
    try {
      this.agent.logEvent('system_events', {
        event_type: type,
        event_data: JSON.stringify({ detail: detail || '', source: 'website-monitor' }),
        timestamp: new Date().toISOString(),
        user_name: os.userInfo().username
      });
    } catch (e) { /* logging must never break collection */ }
  }

  async parseSafariHistory(dbPath) {
    const tempPath = path.join(os.tmpdir(), `safari_history_${Date.now()}.db`);
    let SQL;
    try {
      SQL = require('sql.js');
      fs.copyFileSync(dbPath, tempPath);
      const db = new SQL.Database(fs.readFileSync(tempPath));

      const lastCheck = this.lastChecked.safari || 0;

      const query = lastCheck === 0
        ? `SELECT url, title, visit_time, visit_count FROM history_visits ORDER BY visit_time DESC LIMIT 1`
        : (() => {
            // Threshold in the DB's own unit: seconds (or microseconds) since
            // 2001-01-01 = unix ms minus the WebKit epoch.
            const since2001ms = lastCheck - this.safariEpochMs;
            const minVisit = this.safariMicros ? since2001ms * 1000 : since2001ms / 1000;
            return `SELECT url, title, visit_time, visit_count FROM history_visits WHERE visit_time > ${minVisit} ORDER BY visit_time DESC LIMIT 50`;
          })();

      const results = [];
      const stmt = db.prepare(query);
      while (stmt.step()) results.push(stmt.getAsObject());
      stmt.free();

      if (lastCheck === 0) {
        // Baseline: learn the unit from the newest row, then report nothing -
        // history from before the agent ran is not "new" activity.
        if (results[0]) this.safariMicros = Number(results[0].visit_time) > 1e12;
        this.lastChecked.safari = Date.now();
        db.close();
        return;
      }

      for (const row of results) {
        const seconds = this.safariMicros ? Number(row.visit_time) / 1e6 : Number(row.visit_time);
        const visitTime = new Date(seconds * 1000 + this.safariEpochMs).toISOString();
        this.agent.logEvent('website_visits', {
          url: row.url || '',
          title: row.title || '',
          browser: 'safari',
          visit_time: visitTime,
          duration: 0,
          user_name: os.userInfo().username
        });
      }

      this.lastChecked.safari = Date.now();
      db.close();
    } finally {
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (e) {}
    }
  }

  async parseFirefox() {
    const dbPaths = this.firefoxHistoryPaths();
    for (const dbPath of dbPaths) {
      try {
        await this.parseFirefoxHistory(dbPath);
      } catch (e) {
        const n = (this.parseFailures = (this.parseFailures || 0) + 1);
        if (n === 1 || n % 50 === 0) this.agent.log(`WebsiteMonitor: firefox history read failed (${n}x): ${e.message}`);
      }
    }
  }

  firefoxHistoryPaths() {
    const out = [];
    const userDir = this.homeDir();
    const base = path.join(userDir, 'Library', 'Application Support', 'Firefox', 'Profiles');
    if (!fs.existsSync(base)) return out;
    try {
      for (const dir of fs.readdirSync(base)) {
        if (dir.endsWith('.default-release') || dir.endsWith('.default')) {
          const dbPath = path.join(base, dir, 'places.sqlite');
          if (fs.existsSync(dbPath)) out.push(dbPath);
        }
      }
    } catch (e) { /* profile folder unreadable */ }
    return out;
  }

  async parseFirefoxHistory(dbPath) {
    const tempPath = path.join(os.tmpdir(), `firefox_history_${Date.now()}.db`);
    let SQL;
    try {
      SQL = require('sql.js');
      fs.copyFileSync(dbPath, tempPath);
      const db = new SQL.Database(fs.readFileSync(tempPath));

      const lastCheck = this.lastChecked.firefox || 0;
      const query = lastCheck === 0
        ? `SELECT url, title, last_visit_date / 1000000 as visit_time FROM moz_places ORDER BY last_visit_date DESC LIMIT 1`
        : `SELECT url, title, last_visit_date / 1000000 as visit_time FROM moz_places WHERE last_visit_date > ${lastCheck * 1000000} ORDER BY last_visit_date DESC LIMIT 50`;

      const results = [];
      const stmt = db.prepare(query);
      while (stmt.step()) results.push(stmt.getAsObject());
      stmt.free();

      if (lastCheck === 0) {
        this.lastChecked.firefox = Date.now();
        db.close();
        return;
      }

      for (const row of results) {
        // moz_places.last_visit_date is microseconds since the Unix epoch.
        const visitTime = new Date(Number(row.visit_time) * 1000).toISOString();
        this.agent.logEvent('website_visits', {
          url: row.url || '',
          title: row.title || '',
          browser: 'firefox',
          visit_time: visitTime,
          duration: 0,
          user_name: os.userInfo().username
        });
      }

      this.lastChecked.firefox = Date.now();
      db.close();
    } finally {
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (e) {}
    }
  }
}

module.exports = { WebsiteMonitor };
