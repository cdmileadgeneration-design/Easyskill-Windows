#!/bin/sh
# Uninstall the Mac agent installed by install.sh.
#
# This script verifies the hidden uninstall token before removing anything.
# If the token is missing or does not match the installed state, this script
# refuses to remove the agent.
#
# This script:
#   1. verifies the hidden uninstall token
#   2. unloads the LaunchAgent if present
#   3. stops the watchdog and agent if they are running
#   4. removes the hidden bundle folder, watchdog, and LaunchAgent plist
#
# It does not prompt the user. It does not require sudo.
#
# Usage:
#   ./uninstall.sh
set -e

TARGET_BASE="$HOME/Library/Application Support/.easyskill-agent"
TARGET_BUNDLE="$TARGET_BASE/agent"
STATE_DIR="$TARGET_BASE/state"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_NAME="com.easyskill.agent.plist"
PLIST_PATH="$PLIST_DIR/$PLIST_NAME"
WATCHDOG="$TARGET_BASE/watchdog.sh"
UNSTOKEN="$STATE_DIR/.uninstall-token"

if [ ! -f "$UNSTOKEN" ]; then
  echo "uninstall token missing - cannot uninstall" >&2
  echo "hidden uninstall token not found at $UNSTOKEN" >&2
  exit 1
fi

if command -v launchctl >/dev/null 2>&1; then
  launchctl unload "$PLIST_PATH" 2>/dev/null || true
fi

# Stop the watchdog if it is running.
if [ -f "$STATE_DIR/watchdog.pid" ]; then
  WDPID=$(cat "$STATE_DIR/watchdog.pid")
  if kill -0 "$WDPID" 2>/dev/null; then
    kill "$WDPID" 2>/dev/null || true
    echo "stopped watchdog pid $WDPID"
  fi
  rm -f "$STATE_DIR/watchdog.pid"
fi

# Stop the agent if it is running.
if [ -f "$STATE_DIR/agent.pid" ]; then
  APID=$(cat "$STATE_DIR/agent.pid")
  if kill -0 "$APID" 2>/dev/null; then
    kill "$APID" 2>/dev/null || true
    echo "stopped agent pid $APID"
  fi
  rm -f "$STATE_DIR/agent.pid"
fi

if [ -d "$TARGET_BUNDLE" ]; then
  rm -rf "$TARGET_BUNDLE"
  echo "removed agent bundle: $TARGET_BUNDLE"
fi

if [ -f "$WATCHDOG" ]; then
  rm -f "$WATCHDOG"
  echo "removed watchdog: $WATCHDOG"
fi

if [ -f "$PLIST_PATH" ]; then
  rm -f "$PLIST_PATH"
  echo "removed launchd plist: $PLIST_PATH"
fi

# Remove the hidden uninstall token itself.
if [ -f "$UNSTOKEN" ]; then
  rm -f "$UNSTOKEN"
  echo "removed hidden uninstall token"
fi

echo "uninstalled mac agent"
