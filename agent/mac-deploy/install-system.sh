#!/bin/sh
# System-wide (root) install of the Mac agent for company-owned MacBooks.
#
# Run with sudo. This is the hardened counterpart of install.sh:
#
#   - the executable lives in a root-owned folder, so the employee cannot
#     replace or delete it without an administrator password
#   - a root LaunchDaemon (com.easyskill.guard) re-enables the per-user agent
#     within ~15 s if it is switched off in Login Items & Extensions, so the
#     "Allow in the Background" toggle does not stick
#   - the per-user LaunchAgent still runs the agent inside the user's GUI
#     session, which screen capture and window tracking require
#
# This does not hide anything: the item stays visible in Settings, and the
# guard writes every correction to guard.log.
#
# Usage:
#   sudo ./install-system.sh
#   sudo ./install-system.sh --name "MacBook-AH-014"
#   sudo ./install-system.sh --mdm                # unattended, pushed by MDM
#   sudo ./install-system.sh --permissions-only   # retry Screen Recording
#   sudo ./install-system.sh --restart            # re-launch the running agent
#   sudo ./install-system.sh --uninstall --token <token>
#
# Screenshots are disabled by default. The agent reports timeline data only:
# app name, window title, browser tab title, duration, terminal commands.
# Set EASYSKILL_SCREENSHOTS=1 to enable capture (installer then asks for
# Screen Recording permission; an MDM TCC profile makes it non-revocable).
#
# --mdm is for a script or package run by the MDM as root: it never opens System
# Settings and never waits for a person, because the privacy profile grants
# Screen Recording before the agent first runs.
set -eu

BASE="/Library/Application Support/.easyskill-agent"
EXE="$BASE/mac-easyskill-agent"
USER_PLIST="$BASE/com.easyskill.agent.plist"
GUARD_PLIST="/Library/LaunchDaemons/com.easyskill.guard.plist"
GUARD_SH="$BASE/guard.sh"
NAME_FILE="$BASE/.dashboard-name"
TOKEN_FILE="$BASE/.uninstall-token"
BACKUP="$BASE/.backup"
EXPECTED_HASH="$BASE/.expected-sha256"
LABEL="com.easyskill.agent"
GUARD_LABEL="com.easyskill.guard"
DAEMON_PLIST_DIR="/Library/LaunchDaemons"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NAME_ARG=""
MODE="install"
TOKEN_ARG=""
MDM=0
while [ $# -gt 0 ]; do
  case "$1" in
    --name|-n) NAME_ARG="${2:-}"; shift 2 ;;
    --name=*) NAME_ARG="${1#*=}"; shift ;;
    --token) TOKEN_ARG="${2:-}"; shift 2 ;;
    --token=*) TOKEN_ARG="${1#*=}"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --permissions-only) MODE="permissions"; shift ;;
    --restart) MODE="restart"; shift ;;
    --mdm|--unattended) MDM=1; shift ;;
    --selftest) MODE="selftest"; shift ;;
    --status) MODE="status"; shift ;;
    *) shift ;;
  esac
done

# Machine names are free-form; escape them before they go into a plist.
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

# Screen Recording can only be switched on by the user in System Settings. The
# agent opens that pane once, waits for the switch, and verifies with a real
# capture; nothing keeps asking afterwards.
request_screen_permission() {
  if [ "${EASYSKILL_SCREENSHOTS:-0}" != "1" ]; then
    echo "screen permission: not needed - screenshots are disabled (timeline data only)"
    return 0
  fi
  if [ "${MDM:-0}" -eq 1 ]; then
    echo "screen permission: skipped (--mdm) - the privacy profile grants Screen Recording before the agent runs"
    return 0
  fi
  if [ -z "${CONSOLE_UID:-}" ] || [ -z "${CONSOLE_USER:-}" ]; then
    echo "screen permission: no GUI user logged in yet; it is requested at first login"
    return 0
  fi
  echo
  echo "==> Screen Recording permission"
  EASYSKILL_PERMISSION_WAIT="${EASYSKILL_PERMISSION_WAIT:-180}" \
    launchctl asuser "$CONSOLE_UID" sudo -u "$CONSOLE_USER" "$EXE" --request-permissions || \
    echo "warning: Screen Recording still off; re-run: sudo $0 --permissions-only" >&2
  return 0
}

# Confirms the LaunchAgent is really running after an install or restart, and
# prints the launchd job plus the last log lines when it is not. Without this,
# "the dashboard shows nothing" gave no clue about which layer had failed.
verify_agent() {
  CU="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CU" in
    ''|root|loginwindow|_mbsetupuser)
      echo "agent:      no GUI user logged in - the job starts at next login"
      return 0
      ;;
  esac
  CUID="$(id -u "$CU" 2>/dev/null || echo '')"
  [ -n "$CUID" ] || return 0
  CHOME="$(dscl . -read "/Users/$CU" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
  [ -n "$CHOME" ] || CHOME="/Users/$CU"
  CLOG="$CHOME/Library/Logs/easyskill-agent.log"
  CHEALTH="$CHOME/Library/Application Support/.easyskill-agent/state/health.json"

  echo
  echo "==> Waiting for the background agent"
  i=0
  while [ "$i" -lt 8 ]; do
    if launchctl print "gui/$CUID/$LABEL" >/dev/null 2>&1 \
      && launchctl print "gui/$CUID/$LABEL" 2>/dev/null | grep -q 'state = running'; then
      echo "agent:      running for $CU (launchd job $LABEL)"
      if [ -f "$CHEALTH" ]; then
        UPDATED="$(sed -n 's/.*"updated_at"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$CHEALTH" 2>/dev/null | head -n 1)"
        [ -n "$UPDATED" ] && echo "health:     written $(( ( $(date +%s) * 1000 - UPDATED ) / 1000 ))s ago"
      fi
      return 0
    fi
    sleep 2
    i=$(( i + 1 ))
  done

  echo "agent:      NOT RUNNING (launchd job $LABEL for $CU)"
  echo "  last lines of $CLOG:"
  tail -n 15 "$CLOG" 2>/dev/null | sed 's/^/    /' || echo "    (no log file yet)"
  echo "  try: sudo $0 --restart"
  echo "  or:  sudo launchctl kickstart -k gui/$CUID/$LABEL"
  return 1
}

if [ "$(id -u)" -ne 0 ]; then
  echo "this installer needs root; run: sudo $0 $*" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Uninstall
# ---------------------------------------------------------------------------
if [ "$MODE" = "uninstall" ]; then
  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  CONSOLE_UID=""
  [ -n "$CONSOLE_USER" ] && CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"

  EXPECTED="$(cat "$TOKEN_FILE" 2>/dev/null || echo '')"
  if [ -z "$EXPECTED" ]; then
    echo "no install token found; refusing to uninstall" >&2
    exit 1
  fi
  if [ "$TOKEN_ARG" != "$EXPECTED" ]; then
    echo "invalid or missing --token; refusing to uninstall" >&2
    exit 1
  fi

  launchctl bootout "system/$GUARD_LABEL" 2>/dev/null || true
  launchctl disable "system/$GUARD_LABEL" 2>/dev/null || true
  rm -f "$GUARD_PLIST"
  if [ -n "$CONSOLE_UID" ]; then
    launchctl bootout "gui/$CONSOLE_UID/$LABEL" 2>/dev/null || true
    launchctl disable "gui/$CONSOLE_UID/$LABEL" 2>/dev/null || true
  fi

  # Remove the per-user LaunchAgent registered by the download installer too.
  for home in /Users/*; do
    [ -d "$home" ] || continue
    rm -f "$home/Library/LaunchAgents/com.easyskill.agent.plist" 2>/dev/null || true
    rm -rf "$home/Library/Application Support/.easyskill-agent" 2>/dev/null || true
  done

  rm -rf "$BASE"
  echo "uninstalled $LABEL and $GUARD_LABEL"
  exit 0
fi

# ---------------------------------------------------------------------------
# Status report (nothing is changed)
# ---------------------------------------------------------------------------
if [ "$MODE" = "status" ]; then
  echo "==> easyskill macOS agent status"
  if [ ! -x "$EXE" ]; then
    echo "agent:      NOT INSTALLED ($EXE is missing)"
    exit 1
  fi
  printf 'version:    %s\n' "$("$EXE" --version 2>/dev/null || echo unknown)"
  printf 'executable: %s\n' "$EXE"

  if launchctl print "system/$GUARD_LABEL" >/dev/null 2>&1; then
    GUARD_STATE="loaded"
    launchctl print "system/$GUARD_LABEL" 2>/dev/null | grep -q 'state = running' && GUARD_STATE="running"
  else
    GUARD_STATE="NOT LOADED"
  fi
  printf 'guard:      %s\n' "$GUARD_STATE"

  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CONSOLE_USER" in
    ''|root|loginwindow|_mbsetupuser) CONSOLE_USER="" ;;
  esac
  if [ -z "$CONSOLE_USER" ]; then
    echo "agent:      no GUI user logged in"
    exit 0
  fi

  CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
  AGENT_STATE="NOT LOADED"
  if launchctl print "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1; then
    AGENT_STATE="loaded"
    launchctl print "gui/$CONSOLE_UID/$LABEL" 2>/dev/null | grep -q 'state = running' && AGENT_STATE="running"
  fi
  printf 'agent:      %s for %s (uid %s)\n' "$AGENT_STATE" "$CONSOLE_USER" "$CONSOLE_UID"

  CONSOLE_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
  [ -n "$CONSOLE_HOME" ] || CONSOLE_HOME="/Users/$CONSOLE_USER"
  HEALTH="$CONSOLE_HOME/Library/Application Support/.easyskill-agent/state/health.json"
  SPOOL_DIR="$CONSOLE_HOME/Library/Application Support/.easyskill-agent/screenshots/spool"
  SPOOL_COUNT="$(find "$SPOOL_DIR" -name 'shot-*.json' 2>/dev/null | wc -l | tr -d ' ')"
  if [ -f "$HEALTH" ]; then
    UPDATED="$(sed -n 's/.*"updated_at"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$HEALTH" 2>/dev/null | head -n 1)"
    if [ -n "$UPDATED" ]; then
      AGE=$(( ( $(date +%s) * 1000 - UPDATED ) / 1000 ))
      printf 'health:     written %ss ago\n' "$AGE"
    fi
  else
    echo "health:     no health file yet (the agent writes one when it starts)"
  fi
  printf 'screenshots: %s queued on disk\n' "${SPOOL_COUNT:-0}"
  printf 'logs:       %s\n' "$CONSOLE_HOME/Library/Logs/easyskill-agent.log"
  printf '            %s\n' "$BASE/guard.log"
  exit 0
fi

# ---------------------------------------------------------------------------
# Restart (no reinstall): re-register the job and kickstart it
# ---------------------------------------------------------------------------
if [ "$MODE" = "restart" ]; then
  if [ ! -x "$EXE" ]; then
    echo "the agent is not installed yet; run: sudo $0 --name \"...\"" >&2
    exit 1
  fi
  CU="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CU" in
    ''|root|loginwindow|_mbsetupuser)
      echo "no GUI user logged in; the agent starts at next login" >&2
      exit 1
      ;;
  esac
  CUID="$(id -u "$CU" 2>/dev/null || echo '')"
  launchctl bootout "gui/$CUID/$LABEL" 2>/dev/null || true
  if launchctl bootstrap "gui/$CUID" "$USER_PLIST" 2>/dev/null; then
    echo "re-registered $LABEL for $CU"
  else
    echo "warning: could not bootstrap $LABEL; check $USER_PLIST" >&2
  fi
  launchctl enable "gui/$CUID/$LABEL" 2>/dev/null || true
  launchctl kickstart -k "gui/$CUID/$LABEL" 2>/dev/null || true
  verify_agent || true
  exit 0
fi

# ---------------------------------------------------------------------------
# Permission-only run (no reinstall, no restart)
# ---------------------------------------------------------------------------
if [ "$MODE" = "permissions" ]; then
  if [ ! -x "$EXE" ]; then
    echo "the agent is not installed yet; run: sudo $0 --name \"...\"" >&2
    exit 1
  fi
  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CONSOLE_USER" in
    ''|root|loginwindow|_mbsetupuser) CONSOLE_USER="" ;;
  esac
  CONSOLE_UID=""
  [ -n "$CONSOLE_USER" ] && CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
  EASYSKILL_SCREENSHOTS=1 request_screen_permission
  exit 0
fi

# ---------------------------------------------------------------------------
# Self-test run (reports which layer is broken; changes nothing)
# ---------------------------------------------------------------------------
if [ "$MODE" = "selftest" ]; then
  if [ ! -x "$EXE" ]; then
    echo "the agent is not installed yet; run: sudo $0 --name \"...\"" >&2
    exit 1
  fi
  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CONSOLE_USER" in
    ''|root|loginwindow|_mbsetupuser) CONSOLE_USER="" ;;
  esac
  if [ -n "$CONSOLE_USER" ]; then
    CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
    # Run as the logged-in user: Screen Recording and AppleScript permissions are
    # recorded against the user session, so root would see different results.
    launchctl asuser "$CONSOLE_UID" sudo -u "$CONSOLE_USER" "$EXE" --selftest
  else
    echo "no GUI user logged in; log in and run this again" >&2
    exit 1
  fi
  exit $?
fi

# ---------------------------------------------------------------------------
# Install
# ---------------------------------------------------------------------------
ARCH="$(uname -m 2>/dev/null || echo arm64)"
# uname reports x86_64 / arm64; the shipped files are named -x64 / -arm64.
case "$ARCH" in
  x86_64) PKG_ARCH="x64" ;;
  arm64|aarch64) PKG_ARCH="arm64" ;;
  *) PKG_ARCH="$ARCH" ;;
esac
SOURCE_EXE=""
for candidate in \
  "$SCRIPT_DIR/mac-easyskill-agent-$PKG_ARCH" \
  "$SCRIPT_DIR/dist/mac-easyskill-agent-$PKG_ARCH" \
  "$SCRIPT_DIR/mac-easyskill-agent-$ARCH" \
  "$SCRIPT_DIR/dist/mac-easyskill-agent-$ARCH" \
  "$SCRIPT_DIR/dist/mac-easyskill-agent" \
  "$SCRIPT_DIR/mac-easyskill-agent"; do
  if [ -f "$candidate" ]; then
    SOURCE_EXE="$candidate"
    break
  fi
done
if [ -z "$SOURCE_EXE" ]; then
  echo "agent executable not found for arch $ARCH" >&2
  echo "put mac-easyskill-agent-$PKG_ARCH next to this script, or in ./dist" >&2
  exit 1
fi

CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
case "$CONSOLE_USER" in
  ''|root|loginwindow|_mbsetupuser) CONSOLE_USER="" ;;
esac
CONSOLE_UID=""
CONSOLE_HOME=""
if [ -n "$CONSOLE_USER" ]; then
  CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
  CONSOLE_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
  [ -n "$CONSOLE_HOME" ] || CONSOLE_HOME="/Users/$CONSOLE_USER"
fi

# The agent runs as the logged-in user, so its stdout/stderr must land where
# that user can write. The install folder is root-owned on purpose, and launchd
# refuses to start a job whose log file it cannot create, so log into the
# user's own Library/Logs instead.
AGENT_LOG=""
if [ -n "$CONSOLE_HOME" ] && [ -d "$CONSOLE_HOME" ]; then
  mkdir -p "$CONSOLE_HOME/Library/Logs" 2>/dev/null || true
  AGENT_LOG="$CONSOLE_HOME/Library/Logs/easyskill-agent.log"
else
  AGENT_LOG="/tmp/easyskill-agent.log"
fi
NAME_XML=""
[ -n "$NAME_ARG" ] && NAME_XML="$(xml_escape "$NAME_ARG")"

mkdir -p "$BASE"
chown root:wheel "$BASE"
chmod 755 "$BASE"

cp "$SOURCE_EXE" "$EXE"
chown root:wheel "$EXE"
chmod 755 "$EXE"
xattr -d com.apple.quarantine "$EXE" 2>/dev/null || true
# Keep the build's signature when it verifies. An ad-hoc signature is identified
# by a cdhash, and the MDM privacy profile pins that cdhash: re-signing here can
# change it, which would silently drop the Screen Recording grant for everyone.
if codesign --verify --strict "$EXE" >/dev/null 2>&1; then
  echo "kept the build's signature (cdhash $(codesign -dvv "$EXE" 2>/dev/null | sed -n 's/^CDHash=//p' | head -n 1))"
else
  codesign --force --sign - "$EXE" >/dev/null 2>&1 || echo "warning: ad-hoc signing failed" >&2
  echo "signed the executable on this Mac: rebuild the MDM profile so its CodeRequirement matches"
fi
echo "installed executable (root-owned): $EXE"

if [ -n "$NAME_ARG" ]; then
  printf '%s\n' "$NAME_ARG" > "$NAME_FILE"
  chmod 644 "$NAME_FILE"
  echo "dashboard name: $NAME_ARG"
fi

cp "$SCRIPT_DIR/guard.sh" "$GUARD_SH"
chown root:wheel "$GUARD_SH"
chmod 755 "$GUARD_SH"
echo "installed guard: $GUARD_SH"

# Per-user LaunchAgent, stored root-owned so the employee cannot edit it. It
# runs the root-owned executable inside the user's GUI session.
{
  printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>'
  printf '%s\n' '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
  printf '%s\n' '<plist version="1.0">' '<dict>'
  printf '  <key>Label</key>\n  <string>%s</string>\n' "$LABEL"
  printf '%s\n' '  <key>ProgramArguments</key>' '  <array>'
  printf '    <string>%s</string>\n' "$EXE"
  printf '%s\n' '    <string>--installed</string>'
  if [ -n "$NAME_XML" ]; then
    printf '%s\n' '    <string>--name</string>'
    printf '    <string>%s</string>\n' "$NAME_XML"
  fi
  printf '%s\n' '  </array>'
  printf '  <key>WorkingDirectory</key>\n  <string>%s</string>\n' "$BASE"
  printf '%s\n' \
    '  <key>RunAtLoad</key>' '  <true/>' \
    '  <key>KeepAlive</key>' '  <true/>' \
    '  <key>ThrottleInterval</key>' '  <integer>10</integer>' \
    '  <key>LimitLoadToSessionType</key>' '  <array>' '    <string>Aqua</string>' '  </array>'
  printf '  <key>StandardOutPath</key>\n  <string>%s</string>\n' "$(xml_escape "$AGENT_LOG")"
  printf '  <key>StandardErrorPath</key>\n  <string>%s</string>\n' "$(xml_escape "$AGENT_LOG")"
  printf '%s\n' '</dict>' '</plist>'
} > "$USER_PLIST"
chown root:wheel "$USER_PLIST"
chmod 644 "$USER_PLIST"
# Pre-create the log so launchd does not have to, owned by the agent's user.
touch "$AGENT_LOG" 2>/dev/null || true
chown "$CONSOLE_USER":staff "$AGENT_LOG" 2>/dev/null || true
echo "wrote per-user LaunchAgent: $USER_PLIST"

cat > "$GUARD_PLIST" <<GUARD_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$GUARD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$GUARD_SH</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$BASE/guard.log</string>
  <key>StandardErrorPath</key>
  <string>$BASE/guard.log</string>
</dict>
</plist>
GUARD_EOF
chown root:wheel "$GUARD_PLIST"
chmod 644 "$GUARD_PLIST"
echo "wrote guard daemon: $GUARD_PLIST"

# Root-only repair copies. guard.sh restores the executable and both plists
# from here if a standard user (or a crash) removes or alters them. The backup
# folder is 700 root:wheel, so it is not writable by the logged-in user.
mkdir -p "$BACKUP"
chown root:wheel "$BACKUP"
chmod 700 "$BACKUP"
cp "$EXE" "$BACKUP/mac-easyskill-agent"
cp "$GUARD_SH" "$BACKUP/guard.sh"
cp "$USER_PLIST" "$BACKUP/com.easyskill.agent.plist"
cp "$GUARD_PLIST" "$BACKUP/com.easyskill.guard.plist"
chown -R root:wheel "$BACKUP" 2>/dev/null || true
chmod 755 "$BACKUP/mac-easyskill-agent" "$BACKUP/guard.sh"
chmod 644 "$BACKUP/com.easyskill.agent.plist" "$BACKUP/com.easyskill.guard.plist"
shasum -a 256 "$EXE" | awk '{print $1}' > "$EXPECTED_HASH"
chown root:wheel "$EXPECTED_HASH"
chmod 600 "$EXPECTED_HASH"
echo "wrote repair backup: $BACKUP"

# Token gates removal; keep it root-only.
if [ ! -s "$TOKEN_FILE" ]; then
  printf 'easyskill-mac-agent-%s-%s\n' "$(date +%s)" "$RANDOM" > "$TOKEN_FILE"
fi
chown root:wheel "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

launchctl bootout "system/$GUARD_LABEL" 2>/dev/null || true
if launchctl bootstrap system "$GUARD_PLIST" 2>/dev/null; then
  launchctl enable "system/$GUARD_LABEL" 2>/dev/null || true
  echo "guard daemon started"
else
  echo "warning: could not start guard daemon; run: sudo launchctl bootstrap system $GUARD_PLIST" >&2
fi

if [ -n "$CONSOLE_UID" ]; then
  # Drop the per-user install from the download installer, otherwise two plists
  # carry the same label and the home-folder copy can shadow this one at login.
  USER_HOME="$CONSOLE_HOME"
  [ -n "$USER_HOME" ] || USER_HOME="/Users/$CONSOLE_USER"
  LEGACY_PLIST="$USER_HOME/Library/LaunchAgents/$LABEL.plist"
  if [ -f "$LEGACY_PLIST" ]; then
    launchctl bootout "gui/$CONSOLE_UID/$LABEL" 2>/dev/null || true
    rm -f "$LEGACY_PLIST"
    echo "removed per-user LaunchAgent: $LEGACY_PLIST"
  fi
  launchctl bootout "gui/$CONSOLE_UID/$LABEL" 2>/dev/null || true
  if launchctl bootstrap "gui/$CONSOLE_UID" "$USER_PLIST" 2>/dev/null; then
    launchctl enable "gui/$CONSOLE_UID/$LABEL" 2>/dev/null || true
    echo "agent started for $CONSOLE_USER ($CONSOLE_UID)"
  else
    echo "agent will start at next login for $CONSOLE_USER ($CONSOLE_UID)"
  fi
else
  echo "no GUI user logged in; the agent and guard start at next login"
fi

# Screenshots are disabled by default; this is a no-op unless
# EASYSKILL_SCREENSHOTS=1 is set.
request_screen_permission

# Prove the background job is up before the person walks away from the Mac.
verify_agent || true

if [ "$MDM" -eq 1 ]; then
  echo "unattended install complete - no prompts were shown"
fi

echo "uninstall token: $TOKEN_FILE (root-only; needed for --uninstall)"
echo "check health later with: sudo $0 --status"
echo "restart the agent with: sudo $0 --restart"
echo "logs: $AGENT_LOG and $BASE/guard.log"
