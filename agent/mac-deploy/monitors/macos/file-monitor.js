'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');
const STATE_DIR = path.resolve(__dirname, '..', 'state');

class FileMonitor {
  constructor(agent) {
    this.agent = agent;
    this.seenRecentItems = new Set();
    this.recentCheckInterval = null;
    this.ignoredRoots = [
      path.resolve(__dirname, '..', 'state'),
      path.resolve(__dirname, '..')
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

  isProjectFile(filePath) {
    const target = String(filePath || '');
    return this.ignoredRoots.some(root => root && target.startsWith(root));
  }

  logFileEvent(filePath, activityType) {
    if (this.isProjectFile(filePath)) return;

    if (filePath.includes('\\AppData\\') ||
        filePath.includes('\\System32\\') ||
        filePath.includes('\\Windows\\') ||
        filePath.includes('\\My Music\\') ||
        filePath.includes('\\My Videos\\') ||
        filePath.includes('\\My Pictures\\')) {
      return;
    }

    const fileName = path.basename(filePath);
    if (fileName.startsWith('.') || fileName === 'Thumbs.db' || fileName === 'desktop.ini') return;

    this.agent.logEvent('file_activities', {
      file_path: filePath,
      activity_type: activityType,
      timestamp: new Date().toISOString(),
      user_name: os.userInfo().username
    });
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
              if (this.seenRecentItems.has(file)) continue;
              this.seenRecentItems.add(file);
              const fp = path.join(dir, file);
              const stat = fs.statSync(fp);
              if (stat.mtimeMs < fiveMinAgo) continue;
              const ext = path.extname(file).toLowerCase();
              if (docExts.has(ext)) {
                this.agent.logEvent('file_activities', {
                  file_path: fp,
                  activity_type: 'open',
                  timestamp: new Date().toISOString(),
                  user_name: os.userInfo().username
                });
                console.log(`[FileMonitor] File opened: ${fp}`);
              }
            }
          } catch (e) {}
        }

        const cutoff = Date.now() - 10 * 60 * 1000;
        for (const seen of this.seenRecentItems) {
          const seenPath = path.join(os.homedir(), seen);
          try {
            if (!fs.existsSync(seenPath)) this.seenRecentItems.delete(seen);
          } catch (e) {
            this.seenRecentItems.delete(seen);
          }
        }
      } catch (e) {}
    };

    checkRecent();
    this.recentCheckInterval = setInterval(checkRecent, 5000);
  }
}

module.exports = { FileMonitor };
