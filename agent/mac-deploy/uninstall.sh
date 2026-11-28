#!/bin/sh
# Uninstall the Mac agent installed by install.sh.
#
# This script:
#   1. unloads the LaunchAgent if present
#   2. removes the hidden bundle folder
#   3. removes the LaunchAgent plist
#
# It does not prompt the user. It does not require sudo.
#
# Usage:
#   ./uninstall.sh
set -e

TARGET_BASE="$HOME/Library/Application Support/.easyskill-agent"
TARGET_BUNDLE="$TARGET_BASE/agent"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_NAME="com.easyskill.agent.plist"
PLIST_PATH="$PLIST_DIR/$PLIST_NAME"

if command -v launchctl >/dev/null 2>&1; then
  launchctl unload "$PLIST_PATH" 2>/dev/null || true
fi

if [ -d "$TARGET_BUNDLE" ]; then
  rm -rf "$TARGET_BUNDLE"
  echo "removed agent bundle: $TARGET_BUNDLE"
fi

if [ -f "$PLIST_PATH" ]; then
  rm -f "$PLIST_PATH"
  echo "removed launchd plist: $PLIST_PATH"
fi

echo "uninstalled mac agent"
