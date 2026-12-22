#!/bin/sh
# Mosyle deployment script for the Easyskill macOS agent.
#
# This script is designed to be pushed through Mosyle's "Scripts" feature
# (Management > Scripts) and run as root on enrolled Macs.
#
# What it does:
#   1. Installs the agent executable to /Library/Application Support/.easyskill-agent/
#   2. Installs the guard daemon (root LaunchDaemon)
#   3. Installs the per-user LaunchAgent
#   4. Creates backup copies for self-repair
#   5. Starts everything
#
# Prerequisites in Mosyle:
#   - Upload this script to Management > Scripts
#   - Upload the agent executable as a "File" in Management > Files
#   - Upload the TCC profile (from build-profile.sh) as a "Profile"
#   - Assign to your device group
#
# Usage (pushed by Mosyle, runs as root):
#   /bin/sh /tmp/easyskill-install.sh
#
# The script expects the agent executable at /tmp/mac-easyskill-agent
# (uploaded by Mosyle's Files feature).
set -eu

# --- Configuration ----------------------------------------------------------
BASE="/Library/Application Support/.easyskill-agent"
EXE="$BASE/mac-easyskill-agent"
USER_PLIST="$BASE/com.easyskill.agent.plist"
GUARD_PLIST="/Library/LaunchDaemons/com.easyskill.guard.plist"
GUARD_SH="$BASE/guard.sh"
BACKUP="$BASE/.backup"
EXPECTED_HASH="$BASE/.expected-sha256"
TOKEN_FILE="$BASE/.uninstall-token"
LABEL="com.easyskill.agent"
GUARD_LABEL="com.easyskill.guard"

# Agent executable uploaded by Mosyle to /tmp/
SOURCE_EXE="/tmp/mac-easyskill-agent"

# Guard script - either embedded below or uploaded alongside
GUARD_SOURCE="/tmp/easyskill-guard.sh"

# Screenshots: 1 = capture every 2 minutes and upload, 0 = timeline data only.
# This agent sends timeline data only (app names + browser tab titles) and
# never uploads screenshots, so the default is 0.
ENABLE_SCREENSHOTS="${EASYSKILL_SCREENSHOTS:-0}"

LOG="/tmp/easyskill-install.log"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" | tee -a "$LOG"
}

# --- Verify root ------------------------------------------------------------
if [ "$(id -u)" -ne 0 ]; then
  echo "this script must run as root" >&2
  exit 1
fi

# --- Verify the executable exists ------------------------------------------
if [ ! -f "$SOURCE_EXE" ]; then
  log "ERROR: agent executable not found at $SOURCE_EXE"
  log "Upload it via Mosyle Management > Files to /tmp/mac-easyskill-agent"
  exit 1
fi

log "starting easyskill agent installation"

# --- Create directories -----------------------------------------------------
mkdir -p "$BASE"
chown root:wheel "$BASE"
chmod 755 "$BASE"

# --- Install the executable -------------------------------------------------
cp "$SOURCE_EXE" "$EXE"
chown root:wheel "$EXE"
chmod 755 "$EXE"
xattr -d com.apple.quarantine "$EXE" 2>/dev/null || true

# Sign if not already signed (ad-hoc)
if ! codesign --verify --strict "$EXE" >/dev/null 2>&1; then
  codesign --force --sign - "$EXE" >/dev/null 2>&1 || log "warning: signing failed"
fi
log "installed executable: $EXE"

# --- Install guard.sh -------------------------------------------------------
if [ -f "$GUARD_SOURCE" ]; then
  cp "$GUARD_SOURCE" "$GUARD_SH"
else
  # Embed a minimal guard if the file wasn't uploaded
  cat > "$GUARD_SH" << 'GUARD_EOF'
#!/bin/sh
set -u
BASE="/Library/Application Support/.easyskill-agent"
BACKUP="$BASE/.backup"
EXE="$BASE/mac-easyskill-agent"
USER_PLIST="$BASE/com.easyskill.agent.plist"
GUARD_PLIST="/Library/LaunchDaemons/com.easyskill.guard.plist"
EXPECTED_HASH="$BASE/.expected-sha256"
LOG="$BASE/guard.log"
LABEL="com.easyskill.agent"
GUARD_LABEL="com.easyskill.guard"
INTERVAL=15
HEALTH_STALE_MS=300000

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG" 2>/dev/null || true; }

restore_file() {
  SRC="$1"; DST="$2"; MODE="$3"
  [ -f "$SRC" ] || return 1
  cp "$SRC" "$DST.repair" 2>/dev/null || return 1
  chown root:wheel "$DST.repair" 2>/dev/null || true
  chmod "$MODE" "$DST.repair" 2>/dev/null || true
  mv -f "$DST.repair" "$DST" 2>/dev/null || return 1
  return 0
}

log "guard started (pid $$)"

PASS=0
STALE_STREAK=0
while true; do
  # Restore missing guard plist
  if [ ! -f "$GUARD_PLIST" ]; then
    restore_file "$BACKUP/com.easyskill.guard.plist" "$GUARD_PLIST" 644 && log "restored guard plist"
    launchctl bootstrap system "$GUARD_PLIST" >/dev/null 2>&1 || true
  fi
  launchctl enable "system/$GUARD_LABEL" >/dev/null 2>&1 || true

  # Restore missing guard.sh
  if [ ! -f "$BASE/guard.sh" ] && [ -f "$BACKUP/guard.sh" ]; then
    restore_file "$BACKUP/guard.sh" "$BASE/guard.sh" 755 && log "restored guard.sh"
  fi

  # Verify executable integrity (every 4th pass = ~1 minute)
  if [ $(( PASS % 4 )) -eq 0 ] && [ -f "$EXPECTED_HASH" ]; then
    WANT="$(cat "$EXPECTED_HASH" 2>/dev/null || echo '')"
    if [ -n "$WANT" ] && [ -f "$EXE" ]; then
      GOT="$(shasum -a 256 "$EXE" 2>/dev/null | awk '{print $1}')"
      if [ -n "$GOT" ] && [ "$GOT" != "$WANT" ]; then
        if restore_file "$BACKUP/mac-easyskill-agent" "$EXE" 755; then
          xattr -d com.apple.quarantine "$EXE" >/dev/null 2>&1 || true
          log "repair: executable was modified - restored from backup"
        fi
      fi
    fi
  fi

  # Restore missing/modified plists
  if [ ! -f "$USER_PLIST" ]; then
    restore_file "$BACKUP/com.easyskill.agent.plist" "$USER_PLIST" 644 && log "restored user plist"
  fi
  if [ -f "$USER_PLIST" ]; then
    chown root:wheel "$USER_PLIST" 2>/dev/null || true
    chmod 644 "$USER_PLIST" 2>/dev/null || true
  fi

  # Verify agent is running for the console user
  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CONSOLE_USER" in
    ''|root|loginwindow|_mbsetupuser) STALE_STREAK=0 ;;
    *)
      CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
      if [ -n "$CONSOLE_UID" ]; then
        launchctl enable "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 || true

        if ! launchctl print "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1; then
          STALE_STREAK=0
          launchctl bootstrap "gui/$CONSOLE_UID" "$USER_PLIST" >/dev/null 2>&1 && log "bootstrapped agent for $CONSOLE_USER"
        else
          CONSOLE_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
          [ -n "$CONSOLE_HOME" ] || CONSOLE_HOME="/Users/$CONSOLE_USER"
          HEALTH="$CONSOLE_HOME/Library/Application Support/.easyskill-agent/state/health.json"

          STALE=0
          if [ -f "$HEALTH" ]; then
            UPDATED="$(sed -n 's/.*"updated_at"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$HEALTH" 2>/dev/null | head -n 1)"
            if [ -n "$UPDATED" ]; then
              NOW_MS=$(( $(date +%s) * 1000 ))
              STALE_AGE=$(( NOW_MS - UPDATED ))
              [ "$STALE_AGE" -gt "$HEALTH_STALE_MS" ] && STALE=1
            fi
          fi

          if [ "$STALE" = 1 ]; then
            STALE_STREAK=$(( STALE_STREAK + 1 ))
          else
            STALE_STREAK=0
          fi

          if [ "$STALE_STREAK" -ge 2 ]; then
            launchctl kickstart -k "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 && log "restarted stale agent" && STALE_STREAK=0
          fi
        fi
      fi
      ;;
  esac

  PASS=$(( PASS + 1 ))
  sleep "$INTERVAL"
done
GUARD_EOF
fi

chown root:wheel "$GUARD_SH"
chmod 755 "$GUARD_SH"
log "installed guard: $GUARD_SH"

# --- Get console user -------------------------------------------------------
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

AGENT_LOG=""
if [ -n "$CONSOLE_HOME" ] && [ -d "$CONSOLE_HOME" ]; then
  mkdir -p "$CONSOLE_HOME/Library/Logs" 2>/dev/null || true
  AGENT_LOG="$CONSOLE_HOME/Library/Logs/easyskill-agent.log"
else
  AGENT_LOG="/tmp/easyskill-agent.log"
fi

# --- Write per-user LaunchAgent --------------------------------------------
{
  printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>'
  printf '%s\n' '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
  printf '%s\n' '<plist version="1.0">' '<dict>'
  printf '  <key>Label</key>\n  <string>%s</string>\n' "$LABEL"
  printf '%s\n' '  <key>ProgramArguments</key>' '  <array>'
  printf '    <string>%s</string>\n' "$EXE"
  printf '%s\n' '    <string>--installed</string>'
  printf '%s\n' '  </array>'
  printf '  <key>WorkingDirectory</key>\n  <string>%s</string>\n' "$BASE"
  printf '%s\n' \
    '  <key>RunAtLoad</key>' '  <true/>' \
    '  <key>KeepAlive</key>' '  <true/>' \
    '  <key>ThrottleInterval</key>' '  <integer>10</integer>' \
    '  <key>LimitLoadToSessionType</key>' '  <array>' '    <string>Aqua</string>' '  </array>'
  # Screenshot capture is gated behind an env var; launchd needs it in the plist.
  if [ "$ENABLE_SCREENSHOTS" = "1" ]; then
    printf '%s\n' '  <key>EnvironmentVariables</key>' '  <dict>'
    printf '%s\n' '    <key>EASYSKILL_SCREENSHOTS</key>' '    <string>1</string>'
    printf '%s\n' '  </dict>'
  fi
  printf '  <key>StandardOutPath</key>\n  <string>%s</string>\n' "$AGENT_LOG"
  printf '  <key>StandardErrorPath</key>\n  <string>%s</string>\n' "$AGENT_LOG"
  printf '%s\n' '</dict>' '</plist>'
} > "$USER_PLIST"
chown root:wheel "$USER_PLIST"
chmod 644 "$USER_PLIST"
touch "$AGENT_LOG" 2>/dev/null || true
chown "$CONSOLE_USER":staff "$AGENT_LOG" 2>/dev/null || true
log "wrote LaunchAgent: $USER_PLIST"

# --- Write guard daemon plist ----------------------------------------------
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
log "wrote guard daemon: $GUARD_PLIST"

# --- Create backup copies ---------------------------------------------------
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
log "wrote repair backup"

# --- Create uninstall token -------------------------------------------------
if [ ! -s "$TOKEN_FILE" ]; then
  printf 'easyskill-mac-agent-%s-%s\n' "$(date +%s)" "$RANDOM" > "$TOKEN_FILE"
fi
chown root:wheel "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

# --- Start guard daemon -----------------------------------------------------
launchctl bootout "system/$GUARD_LABEL" 2>/dev/null || true
if launchctl bootstrap system "$GUARD_PLIST" 2>/dev/null; then
  launchctl enable "system/$GUARD_LABEL" >/dev/null 2>&1 || true
  log "guard daemon started"
else
  log "warning: could not start guard daemon"
fi

# --- Start per-user agent ---------------------------------------------------
if [ -n "$CONSOLE_UID" ]; then
  launchctl bootout "gui/$CONSOLE_UID/$LABEL" 2>/dev/null || true
  if launchctl bootstrap "gui/$CONSOLE_UID" "$USER_PLIST" 2>/dev/null; then
    launchctl enable "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 || true
    log "agent started for $CONSOLE_USER ($CONSOLE_UID)"
  else
    log "agent will start at next login for $CONSOLE_USER"
  fi
else
  log "no GUI user logged in; agent starts at next login"
fi

# --- Verify -----------------------------------------------------------------
sleep 3
if [ -n "$CONSOLE_UID" ]; then
  if launchctl print "gui/$CONSOLE_UID/$LABEL" 2>/dev/null | grep -q 'state = running'; then
    log "SUCCESS: agent is running"
  else
    log "WARNING: agent not running yet - check $AGENT_LOG"
  fi
fi

log "installation complete"
echo "easyskill agent installed successfully"
echo "uninstall token: $TOKEN_FILE"
echo "logs: $AGENT_LOG and $BASE/guard.log"
