#!/bin/sh
# Install the Mac agent as an invisible, zero-interaction, per-user agent.
#
# This script:
#   1. copies the bundle into a hidden folder under the user home Library
#   2. creates a LaunchAgent plist in ~/Library/LaunchAgents
#   3. loads the LaunchAgent so the agent starts at login
#
# It does not prompt the user. It does not require sudo.
#
# Usage:
#   ./install.sh
#   ./install.sh --name "Office-MBP"
set -e

BUNDLE_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_BASE="$HOME/Library/Application Support/.easyskill-agent"
TARGET_BUNDLE="$TARGET_BASE/agent"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_NAME="com.easyskill.agent.plist"
PLIST_PATH="$PLIST_DIR/$PLIST_NAME"

# Allow an explicit dashboard name to be baked into the installed bundle.
NAME_ARG=""
for a in "$@"; do
  case "$a" in
    --name) ;;
    *) NAME_ARG="$NAME_ARG $a" ;;
  esac
done

mkdir -p "$TARGET_BUNDLE"
mkdir -p "$PLIST_DIR"

# Copy the bundle files, but not the install/uninstall scripts themselves.
for f in index.js run.sh start-bg.sh stop-bg.sh package.json package-lock.json monitors monitors.js; do
  if [ -e "$BUNDLE_DIR/$f" ]; then
    if [ -d "$BUNDLE_DIR/$f" ]; then
      cp -R "$BUNDLE_DIR/$f" "$TARGET_BUNDLE/$f"
    else
      cp "$BUNDLE_DIR/$f" "$TARGET_BUNDLE/$f"
    fi
  fi
done

# Make shell scripts executable.
chmod +x "$TARGET_BUNDLE/run.sh" 2>/dev/null || true

# If a name was passed, write a tiny override file the launch wrapper can read.
if [ -n "$NAME_ARG" ]; then
  printf '%s\n' "${NAME_ARG# }" > "$TARGET_BUNDLE/.dashboard-name"
  echo "dashboard name set to: ${NAME_ARG# }"
fi

# Create the LaunchAgent plist fragment that runs the agent from the hidden bundle.
cat > "$PLIST_PATH" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.easyskill.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>$TARGET_BUNDLE/run.sh</string>
PLIST_EOF

if [ -f "$TARGET_BUNDLE/.dashboard-name" ]; then
  cat >> "$PLIST_PATH" <<PLIST_EOF
    <string>--name</string>
    <string>$(cat "$TARGET_BUNDLE/.dashboard-name")</string>
PLIST_EOF
fi

cat >> "$PLIST_PATH" <<PLIST_EOF
  </array>
  <key>WorkingDirectory</key>
  <string>$TARGET_BUNDLE</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$TARGET_BASE/agent.log</string>
  <key>StandardErrorPath</key>
  <string>$TARGET_BASE/agent.log</string>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>LimitLoadToSessionType</key>
  <array>
    <string>Aqua</string>
  </array>
</dict>
</plist>
PLIST_EOF

# Load the agent if launchd is available.
if command -v launchctl >/dev/null 2>&1; then
  launchctl load "$PLIST_PATH" 2>/dev/null || true
fi

echo "installed agent bundle to: $TARGET_BUNDLE"
echo "installed launchd plist to: $PLIST_PATH"
