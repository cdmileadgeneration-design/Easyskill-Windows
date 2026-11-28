#!/bin/sh
# Self-healing watchdog for the Mac agent bundle.
#
# This wrapper runs the hidden bundle from its install path, and if the agent
# process dies or is killed, it restarts it. It is the layer that makes the
# agent harder to stop on a per-session basis.
#
# The watchdog itself is started by install.sh and stopped by uninstall.sh.
#
# Usage (internal only):
#   ./watchdog.sh
set -e

STATE_DIR="$HOME/Library/Application Support/.easyskill-agent/state"
BUNDLE_DIR="$HOME/Library/Application Support/.easyskill-agent/agent"
PIDFILE="$STATE_DIR/watchdog.pid"
AGENT_PIDFILE="$STATE_DIR/agent.pid"
LOG="$HOME/Library/Application Support/.easyskill-agent/agent.log"

# The bundle path must exist. If it does not, this is not a valid install.
if [ ! -d "$BUNDLE_DIR" ]; then
  echo "bundle not installed at $BUNDLE_DIR - uninstall first" >> "$LOG"
  exit 1
fi

mkdir -p "$STATE_DIR"

write_pid() {
  echo $$ > "$PIDFILE"
}

stop_agent() {
  if [ -f "$AGENT_PIDFILE" ]; then
    PID=$(cat "$AGENT_PIDFILE")
    if kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null || true
    fi
    rm -f "$AGENT_PIDFILE"
  fi
}

start_agent() {
  stop_agent
  cd "$BUNDLE_DIR"
  # The bundle uses a fixed dashboard name in its config. If a local override
  # file was baked in during install, honor it; otherwise let the bundle use
  # its own configured name.
  if [ -f "$BUNDLE_DIR/.dashboard-name" ]; then
    nohup node index.js --name "$(cat "$BUNDLE_DIR/.dashboard-name")" >> "$LOG" 2>&1 &
  else
    nohup node index.js >> "$LOG" 2>&1 &
  fi
  AGENT_PID=$!
  echo "$AGENT_PID" > "$AGENT_PIDFILE"
  echo "watchdog started agent pid $AGENT_PID at $(date)" >> "$LOG"
}

# If the agent is already running under this watchdog, do nothing.
if [ -f "$AGENT_PIDFILE" ]; then
  AGENT_PID=$(cat "$AGENT_PIDFILE")
  if kill -0 "$AGENT_PID" 2>/dev/null; then
    echo "agent already running pid $AGENT_PID" >> "$LOG"
    write_pid
    while true; do
      sleep 5
      if [ -f "$AGENT_PIDFILE" ]; then
        AGENT_PID=$(cat "$AGENT_PIDFILE")
        if kill -0 "$AGENT_PID" 2>/dev/null; then
          continue
        else
          echo "agent pid $AGENT_PID exited at $(date)" >> "$LOG"
          rm -f "$AGENT_PIDFILE"
        fi
      fi
      echo "watchdog restarting agent at $(date)" >> "$LOG"
      start_agent
    done
  fi
fi

write_pid
start_agent
while true; do
  sleep 5
  if [ -f "$AGENT_PIDFILE" ]; then
    AGENT_PID=$(cat "$AGENT_PIDFILE")
    if kill -0 "$AGENT_PID" 2>/dev/null; then
      continue
    else
      echo "agent pid $AGENT_PID exited at $(date)" >> "$LOG"
      rm -f "$AGENT_PIDFILE"
    fi
  fi
  echo "watchdog restarting agent at $(date)" >> "$LOG"
  start_agent
done
