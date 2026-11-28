#!/bin/sh
# Stop the background Mac agent started by start-bg.sh from this folder.
set -e
cd "$(dirname "$0")"

STATE_DIR="$(dirname "$0")/../Library/Application Support/.easyskill-agent/state"
PIDFILE="$STATE_DIR/../agent.pid"

if [ -f "$PIDFILE" ]; then
  PID=$(cat "$PIDFILE")
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "stopped mac-agent (pid $PID)"
  else
    echo "mac-agent pid $PID is not running"
  fi
  rm -f "$PIDFILE"
else
  echo "no agent.pid found in this folder"
fi
