#!/bin/sh
# Stop the background Mac agent started by start-bg.sh in this folder.
set -e
cd "$(dirname "$0")"
if [ -f agent.pid ]; then
  PID=$(cat agent.pid)
  if kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "stopped mac-agent (pid $PID)"
  else
    echo "mac-agent pid $PID is not running"
  fi
  rm -f agent.pid
else
  echo "no agent.pid found in this folder"
fi
