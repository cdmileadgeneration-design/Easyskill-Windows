// pm2 process definition for the Activity Monitor dashboard.
//
//   pm2 start dashboard/ecosystem.config.js
//   pm2 save && pm2 startup      # survive a reboot
//   pm2 logs easyskill-dashboard
//
// Without a supervisor, any crash leaves the dashboard down until someone
// notices. This brings it back automatically.
module.exports = {
  apps: [
    {
      name: 'easyskill-dashboard',
      script: 'server.js',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      restart_delay: 5000,     // 5 s between restarts: no tight crash loop
      max_restarts: 100,
      min_uptime: '15s',

      // Restart before the kernel OOM killer does it for us. sql.js runs as
      // WASM, so the database lives OUTSIDE the V8 heap - watching total RSS
      // is the only limit that actually covers it. On a 2 GiB instance this
      // fires before the box runs out of memory. Raise it if you upsize.
      max_memory_restart: '1500M',

      // JS-heap guard (complements max_memory_restart above).
      env: {
        NODE_OPTIONS: '--max-old-space-size=1400'
      },

      out_file: 'logs/dashboard.log',
      error_file: 'logs/dashboard-error.log',
      merge_logs: true,
      time: true
    }
  ]
};
