macOS Agent — what this folder is
===================================

This is a fresh macOS agent that sends the same kinds of events to the same
dashboard as the Windows agent:

  - foreground app + window title usage segments (start/end/duration)
  - idle start/end events
  - screenshots every 2 minutes, encrypted and base64-encoded
  - website visits from Chrome / Safari / Firefox history
  - file activity in ~/Desktop, ~/Documents, ~/Downloads
  - mounted USB volume connect/disconnect
  - process + network + installed-app snapshots
  - system start / shutdown heuristics

The macOS agent runs from the same `agent/` folder as the Windows agent, but it
uses its own macOS config (`config.macos.json`) and its own macOS monitor files
under `agent/monitors/macos/`. The Windows agent files are unchanged.

What you have now
-----------------

  - `agent/monitor.js` - single cross-platform monitor entrypoint; dispatches to
    `agent/monitors/macos/` when `process.platform === 'darwin'`, otherwise uses
    the existing Windows monitors.
  - `agent/lib.js` - rewritten as a macOS-friendly shared runtime; `applyProfile`
    is now a no-op on non-Windows.
  - `agent/config.macos.json` - macOS config pointing at the same dashboard.
  - `agent/monitors/macos/*` - macOS implementations of activity, screenshot,
    website, system, file, and USB monitors.
  - `agent/monitors/macos.js` - macOS monitor coordinator used by `monitor.js`.
  - `agent/com.easyskill.agent.plist` - launchd LaunchAgent template that keeps
    the agent alive (`KeepAlive`) and runs it in the user session.
  - `agent/Makefile` - `make install|run|stop|uninstall` helpers for macOS.
  - `agent/run-agent.sh` - shell entrypoint kept from the earlier macOS work, but
    the new agent is now launched via Node directly or via the Makefile/plist.

How to install on macOS
-----------------------

1. Install dependencies on the Mac:
     cd agent
     npm install

2. Install the agent bundle:
     make install

3. Load the agent as a per-user LaunchAgent:
     launchctl load ~/Library/LaunchAgents/com.easyskill.agent.plist

4. Verify it is running:
     launchctl list | grep com.easyskill
     tail -f ~/Library/Application\ Support/EasyskillAgent/agent-*.log

5. Stop / uninstall:
     make stop
     make uninstall

Important macOS notes
---------------------

- Screenshots and foreground-app polling require the agent to run inside the
  user session with screen recording / accessibility permission. A per-user
  LaunchAgent (`LimitLoadToSessionType Aqua`) is the right place; a root daemon
  cannot capture the screen here.

- The agent is not code-signed. Without signing, macOS may gate screen recording
  and accessibility the first time, and a forced kill can still stop it. The
  `KeepAlive` plist plus a separate watchdog can improve recoverability, but
  this is not an immutable "impossible to kill" installation.

- Persistence right now means:
  - launchd KeepAlive auto-restart on exit
  - local outbox that survives restarts and replays unsent events
  - per-user install location under Application Support
  - Makefile + plist for install/uninstall

What is not included yet
-------------------------

- A macOS single-binary build (the Windows build is esbuild SEA; macOS would
  need its own Node-binary + SEA/postject path or just run from source).
- A launchd watchdog/supervised wrapper beyond KeepAlive.
- A password-protected uninstall or locked install folder.

If you want the "impossible to kill / self-healing" behavior that ManicTime has
on Windows, the realistic macOS equivalent is launchd KeepAlive + a separate
watchdog LaunchAgent that watches and restarts the agent, plus an install that
uses a protected location and an uninstall gate. That is achievable, but it is a
follow-up to this folder; this commit only lands the agent itself.
