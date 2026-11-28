'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

class WebsiteMonitor {
  constructor(agent) {
    this.agent = agent;
    this.lastChecked = {};
    this.checkInterval = null;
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
        if (entry === 'Default' || /^Profile \\d+$/.test(entry)) {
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
    if (!fs.existsSync(dbPath)) return;
    try {
      await this.parseSafariHistory(dbPath);
    } catch (e) {
      const n = (this.parseFailures = (this.parseFailures || 0) + 1);
      if (n === 1 || n % 50 === 0) this.agent.log(`WebsiteMonitor: safari history read failed (${n}x): ${e.message}`);
    }
  }

  async parseSafariHistory(dbPath) {
    const tempPath = path.join(os.tmpdir(), `safari_history_${Date.now()}.db`);
    let SQL;
    try {
      SQL = require('sql.js');
      fs.copyFileSync(dbPath, tempPath);
      const db = new SQL.Database(fs.readFileSync(tempPath));

      const lastCheck = this.lastChecked.safari || 0;
      const windowsEpochOffset = 11644473600000000;

      const query = lastCheck === 0
        ? `SELECT url, title, visit_time, visit_count FROM history_visits ORDER BY visit_time DESC LIMIT 1`
        : `SELECT url, title, visit_time, visit_count FROM history_visits WHERE visit_time > ${lastCheck} ORDER BY visit_time DESC LIMIT 50`;

      const results = [];
      const stmt = db.prepare(query);
      while (stmt.step()) results.push(stmt.getAsObject());
      stmt.free();

      if (lastCheck === 0) {
        this.lastChecked.safari = Date.now();
        db.close();
        return;
      }

      for (const row of results) {
        const visitTime = new Date((row.visit_time - windowsEpochOffset) / 1000).toISOString();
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
        const visitTime = new Date(row.visit_time).toISOString();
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
