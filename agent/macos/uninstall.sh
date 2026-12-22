#!/bin/bash
# ---------------------------------------------------------------------------
# easyskill macOS agent uninstaller - removes EVERY agent generation:
#
#   legacy (agent/mac-deploy era):
#     - /Library/LaunchDaemons/com.easyskill.guard.plist (root guard daemon
#       that re-enables the old agent every 15s - must die first)
#     - ~/Library/LaunchAgents/com.easyskill.agent.plist (old per-user agent,
#       SAME label as the current one)
#     - ~/Library/Application Support/.easyskill-agent/ (old binary, watchdog,
#       pid files)
#     - /Library/Application Support/.easyskill-agent/ (root-level copy)
#     - running mac-easyskill-agent / watchdog processes
#
#   current:
#     - /Library/LaunchDaemons/com.easyskill.supervisor.plist + daemon
#     - /usr/local/lib/easyskill-agent/ (files, config, logs, outbox)
#
# Usage:
#   sudo ./uninstall.sh                 # remove everything (both generations)
#   sudo ./uninstall.sh --legacy-only   # remove only the old agent - used by
#                                       # install.sh so a fresh install can
#                                       # take over the shared label cleanly
# ---------------------------------------------------------------------------
set -uo pipefail

LEGACY_ONLY=0
[[ "${1:-}" == "--legacy-only" ]] && LEGACY_ONLY=1

if [[ "$EUID" -ne 0 ]]; then
  echo "error: run with sudo" >&2
  exit 1
fi

stop_agent_label() {
  # $1 = uid, $2 = label
  /bin/launchctl bootout "gui/$1/$2" 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# CURRENT agent first when doing a full uninstall: its supervisor reconciles
# every 10s and would reinstall the LaunchAgent while we are tearing down.
# ---------------------------------------------------------------------------
if [[ "$LEGACY_ONLY" -eq 0 ]]; then
  echo "stopping current supervisor"
  /bin/launchctl bootout system/com.easyskill.supervisor 2>/dev/null || true
  /bin/launchctl disable system/com.easyskill.supervisor 2>/dev/null || true
  rm -f /Library/LaunchDaemons/com.easyskill.supervisor.plist
fi

# ---------------------------------------------------------------------------
# LEGACY guard daemon - kills first, otherwise it re-bootstraps the old
# agent behind our back every 15 seconds.
# ---------------------------------------------------------------------------
echo "stopping legacy guard daemon (com.easyskill.guard)"
/bin/launchctl bootout system/com.easyskill.guard 2>/dev/null || true
/bin/launchctl disable system/com.easyskill.guard 2>/dev/null || true
rm -f /Library/LaunchDaemons/com.easyskill.guard.plist

# ---------------------------------------------------------------------------
# Per-user agents + legacy files, for every account on this Mac
# ---------------------------------------------------------------------------
for home in /Users/*; do
  [[ -d "$home" ]] || continue
  user="$(basename "$home")"
  uid="$(id -u "$user" 2>/dev/null || echo '')"

  if [[ -n "$uid" && "$uid" != "0" ]]; then
    stop_agent_label "$uid" com.easyskill.agent
    if [[ "$LEGACY_ONLY" -eq 1 ]]; then
      # Keep/restore the label as ENABLED so the new agent can bootstrap
      # (the legacy installer used `launchctl disable`, which would block it).
      /bin/launchctl enable "gui/$uid/com.easyskill.agent" 2>/dev/null || true
    else
      /bin/launchctl disable "gui/$uid/com.easyskill.agent" 2>/dev/null || true
    fi
  fi

  rm -f "$home/Library/LaunchAgents/com.easyskill.agent.plist" 2>/dev/null || true

  # Legacy watchdog/agent pids - stop them before deleting their files.
  for pidfile in "$home/Library/Application Support/.easyskill-agent/state/watchdog.pid" \
                 "$home/Library/Application Support/.easyskill-agent/state/agent.pid"; do
    if [[ -f "$pidfile" ]]; then
      pid="$(cat "$pidfile" 2>/dev/null || true)"
      if [[ -n "$pid" ]]; then
        kill "$pid" 2>/dev/null && echo "stopped legacy pid $pid ($user)" || true
      fi
    fi
  done
  rm -rf "$home/Library/Application Support/.easyskill-agent" 2>/dev/null || true
done

# Legacy binary/watchdog processes (root pkill covers any user).
pkill -f mac-easyskill-agent 2>/dev/null || true
pkill -f 'easyskill-agent.*watchdog' 2>/dev/null || true
rm -rf "/Library/Application Support/.easyskill-agent" 2>/dev/null || true

if [[ "$LEGACY_ONLY" -eq 1 ]]; then
  echo "legacy agent removed - current agent untouched"
  exit 0
fi

# ---------------------------------------------------------------------------
# CURRENT agent files
# ---------------------------------------------------------------------------
echo "removing current agent files"
rm -f /var/run/easyskill-supervisor.lock
rm -f /var/log/easyskill-supervisor.log
rm -rf /usr/local/lib/easyskill-agent

echo "uninstalled (legacy + current agent). Server-side data is untouched."
