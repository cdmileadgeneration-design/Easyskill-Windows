macOS Agent — Quick Start
==========================

This folder already contains the Node.js monitor (the same agent core used on
Windows, in agent/). The macOS entrypoint is:

  bash run-agent.sh

That runs agent/entry.js, which dispatches to supervisor.js unless --monitor is
passed, and with no args it runs the monitor (foreground). Use it from cron or
launchd; do not rely on Windows-style install-service.exe here.

Cron example (run every minute; the agent buffers and sends on its own timer):
  * * * * * cd /path/to/agent && bash run-agent.sh >> /tmp/easyskill-agent-cron.log 2>&1

Launchd (recommended for continuous self-healing) is the better fit because it
can auto-restart on exit and keep the agent alive across sleep/wake. Create a
LaunchAgent plist that calls the same bash run-agent.sh command; that is the
macOS equivalent of the Windows service. The agent itself already persists events
locally (outbox) and retries sending, so short network outages are handled.

Screenshots and foreground-app tracking on macOS require the agent to run inside
the user session (not a root daemon), so a per-user LaunchAgent is the right
place. The monitor is not signed and should not be expected to survive a logout
or a forced kill beyond what launchd KeepAlive/queue restart can do.

What is included now:
  - agent/run-agent.sh (this file's sibling shell wrapper)
  - agent/config.macos.json (lightweight macOS notes)
  - agent/monitor.js and monitors/ (Node.js monitor core already present)

What is not included:
  - A macOS build pipeline (tools/build.js is Windows/SEA oriented)
  - A launchd installer/uninstaller script
  - macOS-native screenshot/foreground capture beyond the Node monitor's current
    capability

If you want the macOS agent to be "impossible to kill / self-healing" in the
ManicTime sense, the realistic path is launchd KeepAlive + a watchdog wrapper
and a locked install location, not a Node script alone.
