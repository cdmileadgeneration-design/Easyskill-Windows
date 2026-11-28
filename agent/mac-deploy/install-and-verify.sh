#!/bin/sh
# Install the Mac agent and watch its log until the first screenshot is uploaded.
#
# Run this on the MacBook, in the folder that holds the matching binary
# (mac-easyskill-agent-arm64 on Apple Silicon, mac-easyskill-agent-x64 on Intel):
#
#   chmod +x install-and-verify.sh
#   ./install-and-verify.sh --name "My MacBook"
#
# It installs through install.sh, confirms the LaunchAgent is loaded, then tails
# the agent log for the first successful screenshot upload. If macOS blocks the
# capture it opens the Screen Recording privacy pane and says what to enable.
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
AGENT_DIR="$HOME/Library/Application Support/.easyskill-agent"
LOG="$AGENT_DIR/agent.log"
WAIT_SECONDS="${WAIT_SECONDS:-180}"

ARCH=$(uname -m 2>/dev/null || echo arm64)
case "$ARCH" in
  arm64) BIN="$SCRIPT_DIR/mac-easyskill-agent-arm64" ;;
  x86_64) BIN="$SCRIPT_DIR/mac-easyskill-agent-x64" ;;
  *) BIN="$SCRIPT_DIR/mac-easyskill-agent-$ARCH" ;;
esac

if [ ! -f "$BIN" ]; then
  echo "binary for $ARCH not found next to this script" >&2
  echo "expected: $BIN" >&2
  echo "copy the matching file from agent/mac-deploy/dist/ next to this script" >&2
  exit 1
fi

echo "==> install"
sh "$SCRIPT_DIR/install.sh" "$@"

echo
echo "==> launchd"
if launchctl list 2>/dev/null | grep -q com.easyskill.agent; then
  echo "LaunchAgent com.easyskill.agent is loaded"
else
  echo "warning: LaunchAgent not listed by launchctl (it may still start at next login)" >&2
fi

echo "==> agent process"
if pgrep -f "$AGENT_DIR/mac-easyskill-agent" >/dev/null 2>&1; then
  echo "agent is running (pid $(pgrep -f "$AGENT_DIR/mac-easyskill-agent" | head -n 1))"
else
  echo "agent process not found yet - starting it now"
  if [ -f "$AGENT_DIR/.dashboard-name" ]; then
    nohup "$AGENT_DIR/mac-easyskill-agent" --name "$(cat "$AGENT_DIR/.dashboard-name")" >> "$LOG" 2>&1 &
  else
    nohup "$AGENT_DIR/mac-easyskill-agent" >> "$LOG" 2>&1 &
  fi
  sleep 3
fi

echo
echo "==> waiting up to ${WAIT_SECONDS}s for the first screenshot upload"
echo "    (log: $LOG)"
touch "$LOG"

DEADLINE=$(( $(date +%s) + WAIT_SECONDS ))
SEEN_START=0
RESULT=1
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  if [ "$SEEN_START" -eq 0 ] && grep -q "Screenshot interval" "$LOG"; then
    SEEN_START=1
    echo "    screenshot monitor started ($(grep -o 'Screenshot interval: .*' "$LOG" | tail -n 1))"
  fi
  if grep -q "Screenshot uploaded:" "$LOG"; then
    echo
    echo "OK - $(grep 'Screenshot uploaded:' "$LOG" | tail -n 1)"
    echo "The image should now be in the dashboard's Screenshots tab for this machine."
    RESULT=0
    break
  fi
  if grep -q "no file - grant Screen Recording permission" "$LOG"; then
    echo
    echo "BLOCKED: macOS is not letting the agent capture the screen." >&2
    echo "Open System Settings > Privacy & Security > Screen Recording and enable:" >&2
    echo "  $AGENT_DIR/mac-easyskill-agent" >&2
    echo "(if it is not listed, toggle it by re-running this script after opening the pane)" >&2
    open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" 2>/dev/null || true
    echo "Then wait for the next 2-minute cycle - no reinstall needed." >&2
    break
  fi
  if grep -q "Screenshot capture failed" "$LOG"; then
    LAST=$(grep "Screenshot capture failed" "$LOG" | tail -n 1)
    echo "    $LAST"
  fi
  sleep 5
done

echo
echo "==> dashboard check"
echo "Machine name in use: $(cat "$AGENT_DIR/.dashboard-name" 2>/dev/null || hostname)"
echo "Open http://3.111.38.240/ > Screenshots, pick this machine, newest card first."
echo "Last log lines:"
tail -n 8 "$LOG"

exit "$RESULT"
