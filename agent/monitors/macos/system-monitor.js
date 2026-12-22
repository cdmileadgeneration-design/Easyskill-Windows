'use strict';
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const execFileAsync = promisify(execFile);

class SystemMonitor {
  constructor(agent) {
    this.agent = agent;
    this.processInterval = null;
    this.networkInterval = null;
    this.softwareInterval = null;
  }

  async start() {
    console.log('[SystemMonitor] Starting...');

    this.trackStartupShutdown();
    this.trackProcesses();
    this.trackNetworkConnections();
    this.trackInstalledSoftware();

    this.agent.logEvent('system_events', {
      event_type: 'system_start',
      event_data: JSON.stringify({
        hostname: os.hostname(),
        platform: os.platform(),
        arch: os.arch(),
        uptime: os.uptime()
      }),
      timestamp: new Date().toISOString()
    });
  }

  async stop() {
    if (this.processInterval) clearInterval(this.processInterval);
    if (this.networkInterval) clearInterval(this.networkInterval);
    if (this.softwareInterval) clearInterval(this.softwareInterval);

    this.agent.logEvent('system_events', {
      event_type: 'system_shutdown',
      event_data: JSON.stringify({ hostname: os.hostname() }),
      timestamp: new Date().toISOString()
    });

    console.log('[SystemMonitor] Stopped');
  }

  async trackStartupShutdown() {
    // On macOS there is no direct analogue of Windows event-id 6008; we instead
    // report "unexpected_shutdown" only when we can see the machine was down
    // very recently and came back. That is a best-effort heuristic - it will
    // not be perfectly accurate after sleep/hibernate, but it keeps the field
    // present and self-correcting.
    try {
      const bootAgo = os.uptime();
      if (bootAgo < 600) {
        const last = Date.now() - bootAgo * 1000;
        this.agent.logEvent('system_events', {
          event_type: 'unexpected_shutdown',
          event_data: JSON.stringify({
            details: 'Machine restarted recently (uptime < 10 min). This may be a real unexpected shutdown, or a sleep/wake cycle.'
          }),
          timestamp: new Date().toISOString()
        });
      }
    } catch (e) {}
  }

  trackProcesses() {
    const interval = this.agent.config.processPollInterval || 300000;
    this.processInterval = setInterval(async () => {
      try {
        const { stdout } = await execFileAsync(
          'ps',
          ['-A', '-o', 'comm=,pid=,rsize=,pcpu=', '-n', '-c'],
          { timeout: 20000 }
        );

        const lines = stdout.split('\n').slice(1); // skip header
        const seen = new Set();
        let count = 0;
        for (const line of lines) {
          const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+([.0-9]+)/);
          if (!m) continue;
          const name = m[1];
          const pid = parseInt(m[2], 10);
          if (!name || pid <= 0 || seen.has(pid)) continue;
          seen.add(pid);
          this.agent.logEvent('processes', {
            process_name: name,
            pid,
            memory_usage: parseInt(m[3], 10) * 1024,
            cpu_usage: parseFloat(m[4]) || 0,
            timestamp: new Date().toISOString()
          });
          if (++count >= 40) break;
        }
      } catch (e) {}
    }, interval);
  }

  trackNetworkConnections() {
    const interval = this.agent.config.networkPollInterval || 300000;
    this.networkInterval = setInterval(async () => {
      try {
        const { stdout } = await execFileAsync(
          'netstat',
          ['-an', '-n', '-f', 'inet'],
          { timeout: 20000 }
        );

        // macOS netstat prints addresses as host.port (IPv4) or host.port with
        // a dotted port suffix - there is no colon separator like Linux, so
        // split fields on whitespace and keep addresses verbatim.
        const lines = stdout.split('\n');
        const seen = new Set();
        const unique = [];
        for (const line of lines) {
          const parts = line.trim().split(/\s+/);
          if (parts.length < 3) continue;
          if (!/^(tcp|udp)/i.test(parts[0])) continue;
          const proto = /^tcp/i.test(parts[0]) ? 'TCP' : 'UDP';
          const local = parts[1];
          const remote = parts[2];
          const status = parts[3] || (proto === 'UDP' ? 'UDP' : '');
          if (!remote || remote === '*.*') continue;
          const key = `${remote}|${status}`;
          if (seen.has(key)) continue;
          seen.add(key);
          unique.push({ proto, local, remote, status });
          if (unique.length >= 50) break;
        }

        for (const conn of unique) {
          this.agent.logEvent('network_connections', {
            local_address: conn.local,
            remote_address: conn.remote,
            status: conn.status,
            process_name: '',
            timestamp: new Date().toISOString()
          });
        }
      } catch (e) {}
    }, interval);
  }

  trackInstalledSoftware() {
    const checkSoftware = async () => {
      try {
        const { stdout } = await execFileAsync(
          'bash',
          ['-lc', 'for f in /Applications/*.app /Applications/Utilities/*.app ~/Applications/*.app; do [ -d "$f" ] && defaults read "$f/Contents/Info" CFBundleName 2>/dev/null; done'],
          { timeout: 20000 }
        );

        const lines = stdout.split('\n').filter(Boolean);
        for (const line of lines) {
          const name = line.trim();
          if (name) {
            this.agent.logEvent('installed_software', {
              name,
              version: '',
              publisher: '',
              install_date: '',
              last_checked: new Date().toISOString()
            });
          }
        }

        const { stdout: brewOut } = await execFileAsync(
          'bash',
          ['-lc', 'brew list 2>/dev/null || true'],
          { timeout: 20000 }
        );
        for (const name of brewOut.split('\n').filter(Boolean)) {
          this.agent.logEvent('installed_software', {
            name: 'brew:' + name,
            version: '',
            publisher: '',
            install_date: '',
            last_checked: new Date().toISOString()
          });
        }
      } catch (e) {}
    };

    checkSoftware();
    this.softwareInterval = setInterval(checkSoftware, 3600000);
  }
}

module.exports = { SystemMonitor };
