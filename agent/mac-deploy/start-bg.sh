#!/bin/sh
# Run the Mac agent in the background from this folder.
# No prompts. If you do not pass a name, the bundle uses its own configured
# machine name on the dashboard.
#
# Usage:
#   ./start-bg.sh
#   ./start-bg.sh --name "Office-MBP"
set -e
cd "$(dirname "$0")"

NAME_ARG=""
for a in "$@"; do
  case "$a" in
    --name) ;;
    *) NAME_ARG="$NAME_ARG $a" ;;
  esac
done

STATE_DIR="$(dirname "$0")/../Library/Application Support/.easyskill-agent/state"
mkdir -p "$STATE_DIR"
PIDFILE="$STATE_DIR/../agent.pid"

nohup node index.js --name "${NAME_ARG# }" > "$STATE_DIR/../agent.log" 2>&1 &
PID=$!
echo $PID > "$PIDFILE"
echo "mac-agent started with pid $PID (name: ${NAME_ARG# })"
