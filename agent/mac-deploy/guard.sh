#!/bin/sh
# Root guard for the Mac agent (v3).
#
# Runs as a system LaunchDaemon owned by root:wheel, so a logged-in employee
# cannot stop it without an administrator password. Every pass it:
#
#   1. verifies the agent executable against the checksum recorded at install,
#      and restores it from the root-only backup if it was deleted or altered
#   2. restores a missing LaunchAgent / guard plist from the same backup
#   3. re-asserts the per-user agent: clears the "Allow in the Background"
#      toggle, bootstraps the job if it was booted out, and kickstarts it if its
#      health file stops being updated (alive but wedged, which launchd cannot
#      see)
#
# This is a company-managed machine control, not a hidden one: the item stays
# listed in Login Items & Extensions and every repair is written to guard.log.
# For a Screen Recording grant that cannot be switched off at all, deploy the
# MDM profile from mdm/ so the TCC decision is managed by the device management
# service.
#
# Usage (internal, launched by com.easyskill.guard.plist as root):
#   /bin/sh guard.sh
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

INTERVAL="${EASYSKILL_GUARD_INTERVAL:-10}"
HASH_EVERY="${EASYSKILL_GUARD_HASH_EVERY:-30}"

# How long the agent's health file may go unwritten before the guard treats the
# process as wedged. The agent writes it every 30 s.
HEALTH_STALE_MS=120000

HASH_STEPS=$(( HASH_EVERY / INTERVAL ))
[ "$HASH_STEPS" -lt 1 ] && HASH_STEPS=1

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" >> "$LOG" 2>/dev/null || true
}

rotate_log() {
  [ -f "$LOG" ] || return 0
  SIZE="$(stat -f%z "$LOG" 2>/dev/null || echo 0)"
  if [ "${SIZE:-0}" -gt 5242880 ]; then
    mv -f "$LOG" "$LOG.1" 2>/dev/null || true
  fi
}

restore_file() {
  # restore_file <backup file> <destination> <mode>
  SRC="$1"
  DST="$2"
  MODE="$3"
  [ -f "$SRC" ] || return 1
  cp "$SRC" "$DST.repair" 2>/dev/null || return 1
  chown root:wheel "$DST.repair" 2>/dev/null || true
  chmod "$MODE" "$DST.repair" 2>/dev/null || true
  mv -f "$DST.repair" "$DST" 2>/dev/null || return 1
  return 0
}

verify_executable() {
  [ -f "$EXE" ] && [ -x "$EXE" ] || return 1
  # On off-passes only existence is checked; the checksum runs once a minute so
  # a 120 MB hash does not spin the CPU every 15 s.
  [ "$CHECK_HASH" = 1 ] || return 0
  [ -s "$EXPECTED_HASH" ] || return 0
  WANT="$(cat "$EXPECTED_HASH" 2>/dev/null || echo '')"
  [ -n "$WANT" ] || return 0
  GOT="$(shasum -a 256 "$EXE" 2>/dev/null | awk '{print $1}')"
  [ -n "$GOT" ] && [ "$GOT" = "$WANT" ]
}

log "guard v3.2.0 started (pid $$, interval ${INTERVAL}s)"

# Self-check: ensure our own plist is loaded. If someone killed this process,
# launchd's KeepAlive restarts it, but if they also unloaded the job, this
# check catches it on the next pass from the OTHER guard instance (if any).
# More importantly: verify the guard plist exists and is enabled.
if [ ! -f "$GUARD_PLIST" ]; then
  log "WARNING: guard plist missing at start - attempting restore"
  restore_file "$BACKUP/com.easyskill.guard.plist" "$GUARD_PLIST" 644 || true
fi

PASS=0
STALE_STREAK=0
while true; do
  rotate_log
  CHECK_HASH=0
  [ $(( PASS % HASH_STEPS )) -eq 0 ] && CHECK_HASH=1

  # --- 1. the guard's own launchd registration -------------------------------
  if [ ! -f "$GUARD_PLIST" ]; then
    restore_file "$BACKUP/com.easyskill.guard.plist" "$GUARD_PLIST" 644 \
      && log "repair: restored missing guard plist"
    launchctl bootstrap system "$GUARD_PLIST" >/dev/null 2>&1 || true
  fi
  # Re-enable every pass: `launchctl disable` persists across reboots and is
  # the first thing an employee tries. enable clears the override.
  launchctl enable "system/$GUARD_LABEL" >/dev/null 2>&1 || true

  # The daemon re-runs this script on every boot; if the copy was removed the
  # next boot would fail, so keep it restored too.
  if [ ! -f "$BASE/guard.sh" ] && [ -f "$BACKUP/guard.sh" ]; then
    restore_file "$BACKUP/guard.sh" "$BASE/guard.sh" 755 \
      && log "repair: restored missing guard.sh"
  fi

  # --- 2. the agent executable ---------------------------------------------
  if ! verify_executable; then
    if [ -f "$BACKUP/mac-easyskill-agent" ]; then
      if restore_file "$BACKUP/mac-easyskill-agent" "$EXE" 755; then
        # The backup is the already-signed copy, and copying a Mach-O keeps its
        # embedded signature. Re-signing here would change the bytes and make
        # the checksum fail on the next pass, so only quarantine is cleared.
        xattr -d com.apple.quarantine "$EXE" >/dev/null 2>&1 || true
        log "repair: restored agent executable from backup"
      else
        log "repair FAILED: could not write $EXE"
      fi
    else
      log "repair FAILED: agent executable missing and no backup at $BACKUP"
    fi
  fi

  # --- 3. the per-user LaunchAgent plist ------------------------------------
  if [ ! -f "$USER_PLIST" ]; then
    restore_file "$BACKUP/com.easyskill.agent.plist" "$USER_PLIST" 644 \
      && log "repair: restored missing LaunchAgent plist"
  fi
  # Verify integrity EVERY pass (10s): a modified plist could redirect the
  # agent to a different executable at the next login.
  if [ -f "$USER_PLIST" ] && [ -f "$BACKUP/com.easyskill.agent.plist" ] && ! cmp -s "$USER_PLIST" "$BACKUP/com.easyskill.agent.plist"; then
    restore_file "$BACKUP/com.easyskill.agent.plist" "$USER_PLIST" 644 \
      && log "repair: LaunchAgent plist was modified - restored"
  fi
  if [ -f "$USER_PLIST" ]; then
    chown root:wheel "$USER_PLIST" 2>/dev/null || true
    chmod 644 "$USER_PLIST" 2>/dev/null || true
  fi

  # Guard plist integrity (every pass): a modified guard plist could disable
  # the entire self-repair mechanism.
  if [ -f "$GUARD_PLIST" ] && [ -f "$BACKUP/com.easyskill.guard.plist" ] && ! cmp -s "$GUARD_PLIST" "$BACKUP/com.easyskill.guard.plist"; then
    restore_file "$BACKUP/com.easyskill.guard.plist" "$GUARD_PLIST" 644 \
      && log "repair: guard plist was modified - restored"
  fi

  # --- 4. the logged-in user's agent --------------------------------------
  CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
  case "$CONSOLE_USER" in
    ''|root|loginwindow|_mbsetupuser)
      # No GUI session to supervise; check again on the next pass.
      STALE_STREAK=0
      ;;
    *)
      CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
      if [ -n "$CONSOLE_UID" ]; then
        # Clears the override written by the Settings > Login Items toggle.
        # This runs EVERY pass (10s) so the toggle never sticks.
        launchctl enable "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 || true

        # Also clear the per-user override if the employee used
        # `launchctl disable gui/$UID/com.easyskill.agent` in Terminal.
        launchctl enable "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1 || true

        if ! launchctl print "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1; then
          STALE_STREAK=0
          if launchctl bootstrap "gui/$CONSOLE_UID" "$USER_PLIST" >/dev/null 2>&1; then
            log "repair: bootstrapped $LABEL for $CONSOLE_USER ($CONSOLE_UID)"
          elif [ -f "$USER_PLIST" ]; then
            log "repair FAILED: could not bootstrap $LABEL for $CONSOLE_USER ($CONSOLE_UID)"
          fi
        else
          CONSOLE_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
          [ -n "$CONSOLE_HOME" ] || CONSOLE_HOME="/Users/$CONSOLE_USER"
          HEALTH="$CONSOLE_HOME/Library/Application Support/.easyskill-agent/state/health.json"

          STATE_RUNNING=0
          if launchctl print "gui/$CONSOLE_UID/$LABEL" 2>/dev/null | grep -q 'state = running'; then
            STATE_RUNNING=1
          fi

          STALE=0
          STALE_AGE=0
          if [ -f "$HEALTH" ]; then
            UPDATED="$(sed -n 's/.*"updated_at"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$HEALTH" 2>/dev/null | head -n 1)"
            if [ -n "$UPDATED" ]; then
              NOW_MS=$(( $(date +%s) * 1000 ))
              STALE_AGE=$(( NOW_MS - UPDATED ))
              [ "$STALE_AGE" -gt "$HEALTH_STALE_MS" ] && STALE=1
            fi
          elif [ "$STATE_RUNNING" = 0 ]; then
            # Job loaded but not running and it never wrote health: nudge it.
            STALE=1
          fi

          # Two consecutive stale passes, not one: after sleep/wake the guard
          # and the agent resume together, and a single stale reading would
          # restart a healthy agent for no reason.
          if [ "$STALE" = 1 ]; then
            STALE_STREAK=$(( STALE_STREAK + 1 ))
          else
            STALE_STREAK=0
          fi

          # Restart immediately if the process is dead (state not running)
          # or after 2 consecutive stale health checks.
          if [ "$STATE_RUNNING" = 0 ] || [ "$STALE_STREAK" -ge 2 ]; then
            if launchctl kickstart -k "gui/$CONSOLE_UID/$LABEL" >/dev/null 2>&1; then
              if [ "$STATE_RUNNING" = 0 ]; then
                log "repair: agent process was dead - restarted"
              else
                log "repair: agent for $CONSOLE_USER was not reporting (${STALE_AGE}ms since health write) - restarted"
              fi
              STALE_STREAK=0
            else
              log "repair FAILED: could not restart $LABEL for $CONSOLE_USER"
              STALE_STREAK=0
            fi
          fi
        fi
      fi
      ;;
  esac

  # A quiet liveness line every ~10 minutes, so the log shows the guard itself
  # is alive without repeating the same message every 15 s.
  if [ $(( PASS % 40 )) -eq 0 ]; then
    SPOOL=0
    if [ -n "${CONSOLE_HOME:-}" ]; then
      SPOOL="$(find "$CONSOLE_HOME/Library/Application Support/.easyskill-agent/screenshots/spool" -name 'shot-*.json' 2>/dev/null | wc -l | tr -d ' ')"
    fi
    log "guard alive: user=${CONSOLE_USER:-none} agent_running=${STATE_RUNNING:-0} spool=${SPOOL:-0}"
  fi

  PASS=$(( PASS + 1 ))
  sleep "$INTERVAL"
done
