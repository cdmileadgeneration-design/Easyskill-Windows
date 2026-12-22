'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');

class FileMonitor {
  constructor(agent) {
    this.agent = agent;
    // Map of full file path -> last seen mtime, used to detect new/changed files.
    this.seenFiles = new Map();
    this.recentCheckInterval = null;
    // Never report files inside the agent's own state or install folders.
    this.ignoredPrefixes = [
      path.join(os.homedir(), 'Library', 'Application Support', '.easyskill-agent'),
      path.join(os.homedir(), 'Library', 'Logs')
    ].filter(Boolean);
  }

  getWatchedPaths() {
    const homeDir = os.homedir();
    return [
      path.join(homeDir, 'Desktop'),
      path.join(homeDir, 'Documents'),
      path.join(homeDir, 'Downloads')
    ].filter(p => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isDirectory();
      } catch (e) {
        return false;
      }
    });
  }

  async start() {
    console.log('[FileMonitor] Starting...');
    this.monitorRecentFiles();
  }

  async stop() {
    if (this.recentCheckInterval) clearInterval(this.recentCheckInterval);
    console.log('[FileMonitor] Stopped');
  }

  isIgnored(filePath) {
    const target = String(filePath || '');
    return this.ignoredPrefixes.some(prefix => prefix && target.startsWith(prefix));
  }

  monitorRecentFiles() {
    const docExts = new Set([
      '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt',
      '.csv', '.rtf', '.odt', '.ods', '.odp', '.jpg', '.jpeg', '.png',
      '.gif', '.bmp', '.tiff', '.svg', '.mp3', '.wav', '.flac', '.aac',
      '.ogg', '.wma', '.mp4', '.avi', '.mkv', '.mov', '.wmv', '.flv',
      '.zip', '.rar', '.7z', '.tar', '.gz', '.html', '.htm', '.xml',
      '.json', '.md', '.log'
    ]);

    const checkRecent = async () => {
      try {
        const fiveMinAgo = Date.now() - 5 * 60 * 1000;

        for (const dir of this.getWatchedPaths()) {
          try {
            const files = fs.readdirSync(dir);
            for (const file of files) {
              if (file.startsWith('.')) continue; // skip hidden files
              const fp = path.join(dir, file);
              if (this.isIgnored(fp)) continue;

              let stat;
              try { stat = fs.statSync(fp); } catch (e) { continue; }
              if (!stat.isFile()) continue;

              const prev = this.seenFiles.get(fp);
              if (prev !== undefined && prev === stat.mtimeMs) continue;

              this.seenFiles.set(fp, stat.mtimeMs);

              // First sighting of an old file: just remember it, don't report.
              if (prev === undefined) continue;

              // File changed in the last 5 minutes: report it.
              if (stat.mtimeMs >= fiveMinAgo) {
                const ext = path.extname(file).toLowerCase();
                if (docExts.has(ext)) {
                  this.agent.logEvent('file_activities', {
                    file_path: fp,
                    activity_type: 'open',
                    timestamp: new Date().toISOString(),
                    user_name: os.userInfo().username
                  });
                }
              }
            }
          } catch (e) {}
        }

        // Drop entries for files that no longer exist.
        for (const fp of [...this.seenFiles.keys()]) {
          try {
            if (!fs.existsSync(fp)) this.seenFiles.delete(fp);
          } catch (e) {
            this.seenFiles.delete(fp);
          }
        }
      } catch (e) {}
    };

    checkRecent();
    this.recentCheckInterval = setInterval(checkRecent, 5000);
  }
}

module.exports = { FileMonitor };
