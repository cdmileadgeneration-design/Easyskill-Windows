#!/bin/sh
# Install the Mac agent as an invisible, zero-interaction, per-user, self-healing agent.
#
# This script installs the single macOS executable built by mac-build.sh into a
# hidden folder under the user home Library, creates a LaunchAgent so the agent
# starts at login, drops the watchdog wrapper, and writes a locked uninstall
# token.
#
# It does not prompt the user. It does not require sudo.
#
# Usage:
#   ./install.sh
#   ./install.sh --name "Office-MBP"
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NAME_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --name|-n) NAME_ARG="$2"; shift 2 ;;
    --name=*) NAME_ARG="${1#*=}"; shift ;;
    *) shift ;;
  esac
done

ARCH=$(uname -m 2>/dev/null || echo arm64)
# uname reports x86_64 / arm64; the shipped files are named -x64 / -arm64.
case "$ARCH" in
  x86_64) PKG_ARCH="x64" ;;
  arm64|aarch64) PKG_ARCH="arm64" ;;
  *) PKG_ARCH="$ARCH" ;;
esac
EXECUTABLE=""
for candidate in "$SCRIPT_DIR/mac-easyskill-agent-$PKG_ARCH" "$SCRIPT_DIR/dist/mac-easyskill-agent-$PKG_ARCH" "$SCRIPT_DIR/mac-easyskill-agent-$ARCH" "$SCRIPT_DIR/dist/mac-easyskill-agent-$ARCH" "$SCRIPT_DIR/dist/mac-easyskill-agent" "$SCRIPT_DIR/mac-easyskill-agent"; do
  if [ -f "$candidate" ]; then
    EXECUTABLE="$candidate"
    break
  fi
done

TARGET_BASE="$HOME/Library/Application Support/.easyskill-agent"
TARGET_BASE_EXECUTABLE="$TARGET_BASE/mac-easyskill-agent"
STATE_DIR="$TARGET_BASE/state"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_NAME="com.easyskill.agent.plist"
PLIST_PATH="$PLIST_DIR/$PLIST_NAME"
WATCHDOG_SRC="$SCRIPT_DIR/watchdog.sh"
UNSTOKEN="$STATE_DIR/.uninstall-token"

if [ -z "$EXECUTABLE" ]; then
  echo "single executable not found for arch $ARCH" >&2
  echo "expected mac-easyskill-agent-$ARCH next to this script" >&2
  exit 1
fi

mkdir -p "$TARGET_BASE"
mkdir -p "$PLIST_DIR"
mkdir -p "$STATE_DIR"

cp "$EXECUTABLE" "$TARGET_BASE_EXECUTABLE"
chmod 700 "$TARGET_BASE_EXECUTABLE"

# The prebuilt binary is unsigned because the SEA blob is injected off-Mac.
# macOS will not run an unsigned arm64 binary, so ad-hoc sign the installed copy.
xattr -d com.apple.quarantine "$TARGET_BASE_EXECUTABLE" 2>/dev/null || true
if command -v codesign >/dev/null 2>&1; then
  if codesign --force --sign - "$TARGET_BASE_EXECUTABLE" 2>/dev/null; then
    echo "ad-hoc signed: $TARGET_BASE_EXECUTABLE"
  else
    echo "warning: ad-hoc signing failed; the agent may not start until signed" >&2
  fi
fi

echo "installed executable to: $TARGET_BASE_EXECUTABLE"

# If a name was passed, write a tiny override file the launch wrapper can read.
if [ -n "$NAME_ARG" ]; then
  printf '%s\n' "$NAME_ARG" > "$TARGET_BASE/.dashboard-name"
  echo "dashboard name set to: $NAME_ARG"
fi

if [ -f "$WATCHDOG_SRC" ]; then
  cp "$WATCHDOG_SRC" "$TARGET_BASE/watchdog.sh"
  chmod 700 "$TARGET_BASE/watchdog.sh"
  echo "installed watchdog to: $TARGET_BASE/watchdog.sh"
fi

# Create the LaunchAgent plist that runs the installed executable.
cat > "$PLIST_PATH" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.easyskill.agent</string>
PLIST_EOF

if [ -f "$TARGET_BASE/.dashboard-name" ]; then
  cat >> "$PLIST_PATH" <<PLIST_EOF
  <key>ProgramArguments</key>
  <array>
    <string>$TARGET_BASE_EXECUTABLE</string>
    <string>--name</string>
    <string>$(cat "$TARGET_BASE/.dashboard-name")</string>
  </array>
PLIST_EOF
else
  cat >> "$PLIST_PATH" <<PLIST_EOF
  <key>Program</key>
  <string>$TARGET_BASE_EXECUTABLE</string>
PLIST_EOF
fi

cat >> "$PLIST_PATH" <<PLIST_EOF
  <key>WorkingDirectory</key>
  <string>$TARGET_BASE</string>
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

TOKEN_VALUE="easyskill-mac-agent-$(date +%s)-$RANDOM"
echo "$TOKEN_VALUE" > "$UNSTOKEN"
chmod 600 "$UNSTOKEN" 2>/dev/null || true

if command -v launchctl >/dev/null 2>&1; then
  launchctl load "$PLIST_PATH" 2>/dev/null || true
fi

# Ask for Screen Recording once, now, instead of failing silently on every
# screenshot cycle later. Already-granted machines return immediately.
if [ -x "$TARGET_BASE_EXECUTABLE" ] && [ "$(cd "$(dirname "$TARGET_BASE_EXECUTABLE")" && pwd)" != "$SCRIPT_DIR" ]; then
  echo
  echo "==> Screen Recording permission"
  EASYSKILL_PERMISSION_WAIT="${EASYSKILL_PERMISSION_WAIT:-180}" \
    "$TARGET_BASE_EXECUTABLE" --request-permissions || \
    echo "warning: Screen Recording still off; re-run: sudo ./install-system.sh --permissions-only" >&2
fi

echo "installed executable to: $TARGET_BASE_EXECUTABLE"
echo "installed watchdog to: $TARGET_BASE/watchdog.sh"
echo "installed launchd plist to: $PLIST_PATH"
echo "installed hidden uninstall token to: $UNSTOKEN"
