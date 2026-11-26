#!/usr/bin/env bash
#
# Easyskill macOS Agent – launchd-friendly wrapper.
#
# This is the Node.js monitor from agent/monitor.js, packaged as a shell entry
# point so macOS launchd and cron can start/restart it the same way across
# machines. The Windows agent stays exactly as it is; this wrapper only exists
# to give macOS a clean "run the monitor" entrypoint that does not depend on
# the repo being open in an IDE.
#
# Expected layout (relative to this script):
#   agent/
#     monitor.js
#     lib.js
#     entry.js
#     supervisor.js
#     monitors/
#     config.json
#     package.json
#
# Behaviour:
#   bash run-agent.sh            -> run monitor.js (foreground, for cron/launchd)
#   bash run-agent.sh --supervisor -> run supervisor.js (watchdog/keeper mode)
#   bash run-agent.sh --monitor  -> run monitor.js explicitly
#
# Log output goes to stderr/stdout so launchd's StandardOutPath/StandardErrorPath
# capture it. The Node process itself writes to agent.log via lib.appendLog.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR="${SCRIPT_DIR}"
NODE="${NODE:-node}"

# Choose the monitor entrypoint if --monitor is requested; otherwise default to
# monitor.js so cron/launchd gets the streaming agent. The supervisor mode is
# only used by the Windows self-healing model and is optionally supported here.
ARGS=()
if [[ "${1:-}" == "--supervisor" ]]; then
  ARGS+=("--supervisor")
  shift || true
elif [[ "${1:-}" == "--monitor" ]]; then
  ARGS+=("--monitor")
  shift || true
fi

cd "$BUNDLE_DIR"

exec "$NODE" entry.js "${ARGS[@]}" "$@"
