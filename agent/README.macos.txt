macOS Agent — what this commit + follow-up commits deliver
============================================================

Two macOS artifacts now live in this repo:

1. `agent/` — the shared macOS agent sources (config.macos.json, monitors/macos/*,
   monitor.js, lib.js, com.easyskill.agent.plist, Makefile, run-agent.sh).

2. `agent/mac-deploy/` — a self-contained Mac bundle that can be copied to a Mac
   and run without depending on the Windows config files. Its entry point is
   `mac-deploy/index.js` and `mac-agent.js` is a thin Node entry for the same
   bundle.

Both use the same dashboard (`http://3.111.38.240/`) and the same agent key as
the Windows agent.

macOS agent behavior
--------------------

On a Mac, the agent starts these macOS-specific monitors:

- foreground app + window title usage segments (start_time / end_time / duration)
- idle start/end events
- encrypted screenshots every 2 minutes, base64-encoded
- website visits from Chrome / Safari / Firefox history
- file activity in ~/Desktop, ~/Documents, ~/Downloads
- USB volume connect/disconnect
- process, network, and installed-app snapshots
- system start / shutdown heuristics

The macOS config is `agent/config.macos.json`, which sets screenshots to every
120 seconds.

Windows agent behavior
----------------------

The Windows monitors in `agent/monitors/` are unchanged from before this session.
The Windows config is `agent/config.json`, which still uses the Windows defaults
(screenshots every 60 seconds, same server/key).

This session also removed `agent/package-lock.json` and
`agent/node_modules/.package-lock.json` from Git tracking because they are not
part of the agent source and should not be committed.

Self-contained Mac bundle
-------------------------

`agent/mac-deploy/` contains:

- `index.js` — Mac agent entry point that prompts for the dashboard name unless
  `--name X` is passed.
- `mac-agent.js` — thin Node entry for the same bundle.
- `package.json` — npm package for the bundle.
- `monitors/macos/*` — the same macOS monitors as `agent/monitors/macos/`.
- `run.sh` — foreground runner.
- `start-bg.sh` / `stop-bg.sh` — background start/stop helpers.
- `README.txt` — quick start for the bundle.
- `screenshot-maxwidth.txt` — note about why screenshots are downscaled.

Install on macOS (shared agent sources)
---------------------------------------

1. On the Mac, install deps:
     cd agent
     npm install

2. Install the bundle:
     make install

3. Load it as a per-user agent:
     launchctl load ~/Library/LaunchAgents/com.easyskill.agent.plist

4. Check it:
     launchctl list | grep com.easyskill
     tail -f ~/Library/Application\ Support/EasyskillAgent/agent-*.log

5. Stop/uninstall:
     make stop
     make uninstall

Install the self-contained Mac bundle
-------------------------------------

1. Copy the whole `agent/mac-deploy/` folder to the Mac.
2. On the Mac, open Terminal and cd into that folder.
3. Run:
     npm install
     ./run.sh
   Or pass a name directly:
     ./run.sh --name "Office-MBP"

To run it in the background:
     ./start-bg.sh --name "Office-MBP"

To stop it later:
     ./stop-bg.sh

Important macOS notes
---------------------

- Screenshots and foreground-app polling need the agent running in the user
  session with screen recording / accessibility permission.
- The agent is not signed. macOS may prompt for screen recording and accessibility
  the first time, and a forced kill can still stop it.
- Persistence right now means: launchd KeepAlive (for the shared agent), local
  outbox replay, and a per-user install location for the shared agent; or a
  background nohup process for the self-contained bundle.
- A watchdog wrapper and a locked/password-protected uninstall are follow-ups if
  you want the ManicTime-style self-healing story on macOS.
