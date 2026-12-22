#!/bin/sh
# Verify that the Easyskill MDM profile is actually installed and enforced.
#
# Run on a managed Mac, with sudo:
#   sudo ./verify-profile.sh
#
# It checks the pieces that can be read from the command line:
#   1. the agent binary is present and its signature verifies
#   2. the profile contains the TCC payload and the servicemanagement payload
#   3. the per-user agent job is running
#   4. a real screen capture works as the logged-in user
#
# It cannot tell whether a switch is greyed out - that is a visual check in
# System Settings > General > Login Items & Extensions and Privacy & Security >
# Screen Recording. If all four checks pass but the switches are still
# clickable, the profile was installed outside the MDM (a double-clicked
# .mobileconfig is ignored for TCC and servicemanagement).
set -u

BASE="/Library/Application Support/.easyskill-agent"
BIN="$BASE/mac-easyskill-agent"
LABEL="com.easyskill.agent"
PASS=0
FAIL=0

ok()  { PASS=$(( PASS + 1 )); printf '  [PASS] %s\n' "$1"; }
bad() { FAIL=$(( FAIL + 1 )); printf '  [FAIL] %s\n' "$1"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "run with sudo: sudo $0" >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "this script has to run on macOS" >&2
  exit 1
fi

echo ""
echo "==> Easyskill MDM enforcement check"
echo ""

# Enrollment context. A Mac enrolled through profile-based Device Enrollment is
# supervised from macOS 11 on, which is what lets the TCC payload apply. If this
# says "MDM enrollment: No", the profile below can never take effect.
if command -v profiles >/dev/null 2>&1; then
  profiles status -type enrollment 2>/dev/null | sed 's/^/  /' || true
  echo ""
fi

# --- 1. binary and signature ------------------------------------------------
if [ -x "$BIN" ]; then
  VERSION="$("$BIN" --version 2>/dev/null || echo unknown)"
  if codesign --verify --strict "$BIN" >/dev/null 2>&1; then
    ok "agent binary present and signature verifies (v$VERSION)"
  else
    bad "agent binary signature does not verify - reinstall with install-system.sh"
  fi
else
  bad "agent binary missing at $BIN - run install-system.sh first"
fi

# --- 2. profile payloads ----------------------------------------------------
PROFILE_TEXT=""
if command -v profiles >/dev/null 2>&1; then
  PROFILE_TEXT="$(profiles show -type configuration 2>/dev/null || true)"
fi
if [ -z "$PROFILE_TEXT" ]; then
  PROFILE_TEXT="$(system_profiler SPConfigurationProfileDataType 2>/dev/null || true)"
fi

if printf '%s\n' "$PROFILE_TEXT" | grep -q 'com.easyskill.agent.mdm'; then
  ok "Easyskill profile is installed"
else
  bad "Easyskill profile is NOT installed - upload it to the MDM and assign it to this Mac"
fi

if printf '%s\n' "$PROFILE_TEXT" | grep -q 'com.apple.TCC.configuration-profile-policy'; then
  ok "privacy (TCC) payload is present"
else
  bad "privacy (TCC) payload is missing - Screen Recording is still user-revocable"
fi

if printf '%s\n' "$PROFILE_TEXT" | grep -q 'com.apple.servicemanagement'; then
  ok "ServiceManagement payload is present"
else
  bad "ServiceManagement payload is missing - the background item is still user-switchable"
fi

if printf '%s\n' "$PROFILE_TEXT" | grep -q 'com.easyskill.agent.mdm'; then
  if printf '%s\n' "$PROFILE_TEXT" | grep -q 'ScreenCapture'; then
    ok "Screen Recording is granted by the profile"
  else
    bad "profile has no ScreenCapture entry - regenerate it with build-profile.sh"
  fi
fi

# --- 3. agent job -----------------------------------------------------------
CONSOLE_USER="$(stat -f%Su /dev/console 2>/dev/null || echo '')"
case "$CONSOLE_USER" in
  ''|root|loginwindow|_mbsetupuser) CONSOLE_USER="" ;;
esac

if [ -z "$CONSOLE_USER" ]; then
  bad "no GUI user logged in - log in and run this again"
else
  CONSOLE_UID="$(id -u "$CONSOLE_USER" 2>/dev/null || echo '')"
  if launchctl print "gui/$CONSOLE_UID/$LABEL" 2>/dev/null | grep -q 'state = running'; then
    ok "agent is running for $CONSOLE_USER (uid $CONSOLE_UID)"
  else
    bad "agent is not running for $CONSOLE_USER - check $BASE/guard.log"
  fi
fi

# --- 4. live capture --------------------------------------------------------
if [ -n "$CONSOLE_USER" ] && [ -x "$BIN" ]; then
  SHOT="$(mktemp -t easyskill-verify)"
  rm -f "$SHOT"
  launchctl asuser "$CONSOLE_UID" sudo -u "$CONSOLE_USER" \
    screencapture -x -t jpg "$SHOT" >/dev/null 2>&1 || true
  BYTES=0
  [ -f "$SHOT" ] && BYTES="$(stat -f%z "$SHOT" 2>/dev/null || echo 0)"
  rm -f "$SHOT"
  if [ "${BYTES:-0}" -gt 0 ]; then
    ok "a live screen capture succeeded (${BYTES} bytes)"
  else
    bad "screen capture produced no file - Screen Recording is not granted to the agent"
  fi
fi

echo ""
if [ "$FAIL" -eq 0 ]; then
  echo "All checks passed. Confirm visually that:"
  echo "  - Privacy & Security > Screen Recording shows the agent as managed"
  echo "  - Login Items & Extensions shows the agent greyed out / managed"
  echo "If either is still clickable, the profile is installed but not MDM-managed."
  exit 0
fi
echo "$FAIL check(s) failed. Fix the FAIL lines, then run this again."
exit 1
