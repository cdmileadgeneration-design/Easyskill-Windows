#!/bin/sh
# Self-healing watchdog for the Mac agent executable.
#
# This wrapper runs the installed single executable, and if the agent process
# dies or is killed, it restarts it. It is the layer that makes the agent harder
# to stop on a per-session basis.
#
# The watchdog itself is started by install.sh and stopped by uninstall.sh.
#
# Usage (internal only):
#   ./watchdog.sh
set -e

STATE_DIR="$HOME/Library/Application Support/.easyskill-agent/state"
BUNDLE_DIR="$HOME/Library/Application Support/.easyskill-agent/agent"
EXECUTABLE="$HOME/Library/Application Support/.easyskill-agent/mac-easyskill-agent"
PIDFILE="$STATE_DIR/watchdog.pid"
AGENT_PIDFILE="$STATE_DIR/agent.pid"
LOG="$HOME/Library/Application Support/.easyskill-agent/agent.log"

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

  if [ -x "$EXECUTABLE" ]; then
    cd "$HOME/Library/Application Support/.easyskill-agent"
    if [ -f "$HOME/Library/Application Support/.easyskill-agent/.dashboard-name" ]; then
      nohup "$EXECUTABLE" --name "$(cat "$HOME/Library/Application Support/.easyskill-agent/.dashboard-name")" >> "$LOG" 2>&1 &
    else
      nohup "$EXECUTABLE" >> "$LOG" 2>&1 &
    fi
    AGENT_PID=$!
    echo "$AGENT_PID" > "$AGENT_PIDFILE"
    echo "watchdog started executable pid $AGENT_PID at $(date)" >> "$LOG"
  elif [ -d "$BUNDLE_DIR" ]; then
    cd "$BUNDLE_DIR"
    if [ -f "$BUNDLE_DIR/.dashboard-name" ]; then
      nohup node index.js --name "$(cat "$BUNDLE_DIR/.dashboard-name")" >> "$LOG" 2>&1 &
    else
      nohup node index.js >> "$LOG" 2>&1 &
    fi
    AGENT_PID=$!
    echo "$AGENT_PID" > "$AGENT_PIDFILE"
    echo "watchdog started legacy bundle pid $AGENT_PID at $(date)" >> "$LOG"
  else
    echo "no agent executable and no legacy bundle at $HOME/Library/Application Support/.easyskill-agent" >> "$LOG"
    exit 1
  fi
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
