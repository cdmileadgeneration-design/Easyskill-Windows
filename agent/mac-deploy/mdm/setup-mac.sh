#!/bin/sh
# One command on the Mac: check the Mosyle relationship, install the agent
# unattended, then prove that screenshots and activity really reach the server.
#
#   sudo ./mdm/setup-mac.sh
#   sudo ./mdm/setup-mac.sh --enroll ~/Downloads/mosyle-enrollment.mobileconfig
#   sudo ./mdm/setup-mac.sh --generate-profile     # first Mac: build the profile to upload
#   sudo ./mdm/setup-mac.sh --dry-run              # print the plan, change nothing
#
# What this script CANNOT do, by Apple's design: enrol the Mac into Mosyle. That
# needs Mosyle's own Device Enrollment profile and a person approving it once in
# System Settings, or Automated Device Enrollment through Apple Business. The
# script can open the enrollment file for you and wait for the approval, but it
# will not pretend to have done it.
#
# Likewise it will not install the privacy profile itself: Apple marks the TCC
# payload allowmanualinstall=false, so a locally installed copy is ignored. The
# profile has to arrive from Mosyle. If it is missing, this script stops and
# tells you exactly which console action is outstanding instead of installing an
# agent whose permission the user can still revoke.
#
# Exit codes:
#   0  everything verified: agent running, screenshot captured and uploaded
#   3  privacy profile not delivered by the MDM (console action outstanding)
#   4  Mac not enrolled in the MDM, or approval was not given in time
#   5  agent installation failed
#   6  agent installed but delivery could not be verified in the wait window
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
BASE="/Library/Application Support/.easyskill-agent"
EXE="$BASE/mac-easyskill-agent"
GUARD_LABEL="com.easyskill.guard"
LABEL="com.easyskill.agent"

ENROLL_SRC=""
PROFILE_IN=""
PKG_IN=""
GEN_PROFILE=0
DRY=0
WAIT=180

usage() { sed -n '2,/^set -eu$/p' "$0" | sed 's/^# \{0,1\}//; $d'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --enroll) ENROLL_SRC="${2:-}"; shift 2 ;;
    --enroll=*) ENROLL_SRC="${1#*=}"; shift ;;
    --profile) PROFILE_IN="${2:-}"; shift 2 ;;
    --profile=*) PROFILE_IN="${1#*=}"; shift ;;
    --pkg) PKG_IN="${2:-}"; shift 2 ;;
    --pkg=*) PKG_IN="${1#*=}"; shift ;;
    --generate-profile) GEN_PROFILE=1; shift ;;
    --wait) WAIT="${2:-}"; shift 2 ;;
    --wait=*) WAIT="${1#*=}"; shift ;;
    --dry-run) DRY=1; shift ;;
    --help|-h) usage 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

PASS=0
FAIL=0
ok()  { PASS=$(( PASS + 1 )); printf '  [PASS] %s\n' "$1"; }
bad() { FAIL=$(( FAIL + 1 )); printf '  [FAIL] %s\n' "$1"; }
say() { printf '%s\n' "$*"; }

run() {
  if [ "$DRY" -eq 1 ]; then
    printf '    would run: %s\n' "$*"
    return 0
  fi
  "$@"
}

echo ""
echo "==> Easyskill on macOS: setup and verification"
echo ""

if [ "$DRY" -eq 0 ]; then
  if [ "$(id -u)" -ne 0 ]; then
    echo "run this with sudo: sudo $0 $*" >&2
    exit 1
  fi
  if [ "$(uname -s)" != "Darwin" ]; then
    echo "this script has to run on macOS" >&2
    exit 1
  fi
fi

ARCH="$(uname -m 2>/dev/null || echo arm64)"
case "$ARCH" in
  arm64|aarch64) PKG_ARCH="arm64" ;;
  x86_64) PKG_ARCH="x64" ;;
  *) PKG_ARCH="$ARCH" ;;
esac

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
if [ -z "$CONSOLE_USER" ]; then
  say "note: no user is logged in. The agent starts at the next login, so the"
  say "      delivery checks below cannot run until then."
  say ""
fi

# ---------------------------------------------------------------- assets -----
INSTALLER=""
for candidate in "$HERE/../install-system.sh" "$HERE/install-system.sh" "$PWD/install-system.sh"; do
  [ -f "$candidate" ] && INSTALLER="$candidate" && break
done
BUILD_PROFILE=""
for candidate in "$HERE/build-profile.sh" "$HERE/../mdm/build-profile.sh"; do
  [ -f "$candidate" ] && BUILD_PROFILE="$candidate" && break
done

PKG=""
if [ -n "$PKG_IN" ]; then
  PKG="$PKG_IN"
else
  for candidate in \
    "$ROOT/dist/easyskill-agent-"*"-$PKG_ARCH.pkg" \
    "$HERE/easyskill-agent-"*"-$PKG_ARCH.pkg"; do
    [ -f "$candidate" ] && PKG="$candidate"
  done
fi

# --------------------------------------------------------- MDM enrollment ----
echo "==> Mosyle / MDM enrolment"
ENROLLED=0
ENROLL_STATUS=""
if [ "$DRY" -eq 0 ]; then
  ENROLL_STATUS="$(profiles status -type enrollment 2>/dev/null || true)"
  case "$ENROLL_STATUS" in
    *"MDM enrollment: Yes"*) ENROLLED=1 ;;
  esac
fi

if [ "$DRY" -eq 1 ]; then
  say "    would check: profiles status -type enrollment"
  if [ -n "$ENROLL_SRC" ]; then
    say "    would open $ENROLL_SRC as ${CONSOLE_USER:-the logged-in user} and wait up to ${WAIT}s for approval"
  fi
elif [ "$ENROLLED" -eq 1 ]; then
  ok "this Mac is enrolled in the MDM"
  printf '%s\n' "$ENROLL_STATUS" | sed 's/^/      /'
else
  if [ -n "$ENROLL_SRC" ]; then
    say "  the Mac is not enrolled yet - opening Mosyle's enrollment profile"
    if [ "$DRY" -eq 1 ]; then
      say "    would open: $ENROLL_SRC as $CONSOLE_USER"
    else
      ENROLL_FILE="$ENROLL_SRC"
      case "$ENROLL_SRC" in
        http://*|https://*)
          ENROLL_FILE="$(mktemp -t mosyle-enroll)"
          if ! curl -fsSL -o "$ENROLL_FILE" "$ENROLL_SRC"; then
            bad "could not download the enrollment profile from $ENROLL_SRC"
            exit 4
          fi
          # `open` runs as the logged-in user, who has to be able to read it.
          chmod 644 "$ENROLL_FILE" 2>/dev/null || true
          ;;
      esac
      if [ -n "$CONSOLE_UID" ]; then
        launchctl asuser "$CONSOLE_UID" sudo -u "$CONSOLE_USER" open "$ENROLL_FILE" 2>/dev/null || open "$ENROLL_FILE" 2>/dev/null || true
      else
        open "$ENROLL_FILE" 2>/dev/null || true
      fi
      say "  approve the management prompt in System Settings, then wait..."
      WAITED=0
      while [ "$WAITED" -lt "$WAIT" ]; do
        sleep 10
        WAITED=$(( WAITED + 10 ))
        ENROLL_STATUS="$(profiles status -type enrollment 2>/dev/null || true)"
        case "$ENROLL_STATUS" in
          *"MDM enrollment: Yes"*) ENROLLED=1; break ;;
        esac
        printf '      waiting for approval... %ss\n' "$WAITED"
      done
    fi
  fi

  if [ "$ENROLLED" -eq 1 ]; then
    ok "this Mac is now enrolled in the MDM"
  else
    bad "this Mac is NOT enrolled in Mosyle"
    say ""
    say "  Do this once, then run this script again:"
    say "    1. Mosyle Business > Enrollment (Device Enrollment, not User Enrollment)"
    say "    2. Download/open the macOS enrollment profile on this Mac, or pass its URL:"
    say "         sudo $0 --enroll https://.../mosyle.mobileconfig"
    say "    3. Approve the management prompt in System Settings"
    say ""
    say "  Until the Mac is enrolled it is not supervised, and Apple ignores the"
    say "  privacy payload - Screen Recording would still be a user switch."
    if [ "$DRY" -eq 1 ]; then
      say ""
      say "  (dry run: a real run would exit 4 here)"
    else
      exit 4
    fi
  fi
fi
echo ""

# ------------------------------------------------------- privacy profile -----
echo "==> Privacy profile (Screen Recording + managed login item)"
PROFILE_TEXT=""
if [ "$DRY" -eq 0 ]; then
  PROFILE_TEXT="$(profiles show -type configuration 2>/dev/null || true)"
  if [ -z "$PROFILE_TEXT" ]; then
    PROFILE_TEXT="$(system_profiler SPConfigurationProfileDataType 2>/dev/null || true)"
  fi
fi

HAVE_PROFILE=0
case "$PROFILE_TEXT" in
  *com.easyskill.agent.mdm*) HAVE_PROFILE=1 ;;
esac

if [ "$DRY" -eq 1 ]; then
  say "    would look for profile com.easyskill.agent.mdm in: profiles show -type configuration"
elif [ "$HAVE_PROFILE" -eq 1 ]; then
  ok "the Easyskill privacy profile is installed by the MDM"
  case "$PROFILE_TEXT" in
    *com.apple.TCC.configuration-profile-policy*) ok "TCC payload present (Screen Recording is managed)" ;;
    *) bad "profile is present but has no TCC payload - regenerate it with build-profile.sh" ;;
  esac
  case "$PROFILE_TEXT" in
    *ScreenCapture*) ok "ScreenCapture grant is in the profile" ;;
    *) bad "profile has no ScreenCapture entry - regenerate it with build-profile.sh" ;;
  esac
else
  bad "the Easyskill privacy profile is NOT installed on this Mac"
  if [ -n "$PROFILE_IN" ]; then
    say "      A local copy ($PROFILE_IN) cannot fix this: Apple marks these payloads"
    say "      allowmanualinstall=false, so only the MDM can deliver them."
  fi
  say ""
  say "  Outstanding console action, then run this script again:"
  say "    1. Mosyle > Custom Profile > upload the generated easyskill-agent.mobileconfig"
  say "    2. Assign it to the Mac group that contains this Mac"
  if [ "$GEN_PROFILE" -eq 0 ] && [ -n "$BUILD_PROFILE" ]; then
    say ""
    say "  If you do not have that file yet, install the agent first and build it here:"
    say "      sudo $0 --generate-profile"
  fi
  if [ "$GEN_PROFILE" -eq 1 ]; then
    say ""
    say "  --generate-profile: installing the agent, then building the profile to upload."
  elif [ "$DRY" -eq 1 ]; then
    say ""
    say "  (dry run: a real run would exit 3 here)"
  else
    say ""
    say "  Installing the agent now would work, but the user could switch Screen"
    say "  Recording off at any time, so this script stops here on purpose."
    exit 3
  fi
fi
echo ""

# ---------------------------------------------------------------- install ----
echo "==> Agent installation"
if [ "$DRY" -eq 1 ]; then
  if [ -n "$PKG" ]; then
    say "    would install package: $PKG"
  elif [ -n "$INSTALLER" ]; then
    say "    would run: $INSTALLER --mdm --name <ComputerName>"
  else
    say "    no package and no install-system.sh found next to this script"
  fi
elif [ -n "$PKG" ]; then
  say "  installing $PKG"
  if ! installer -pkg "$PKG" -target /; then
    bad "package installation failed"
    exit 5
  fi
  ok "package installed"
elif [ -n "$INSTALLER" ]; then
  say "  no .pkg found, running the installer from the unpacked zip"
  if ! "$INSTALLER" --mdm --name "$(scutil --get ComputerName 2>/dev/null || hostname)"; then
    bad "install-system.sh failed"
    exit 5
  fi
  ok "installer finished"
else
  bad "found neither an easyskill .pkg for $PKG_ARCH nor install-system.sh"
  say "  unpack the zip next to this script, or pass --pkg /path/to/pkg"
  exit 5
fi

if [ "$DRY" -eq 0 ]; then
  if [ -x "$EXE" ]; then
    ok "agent binary is in place ($("$EXE" --version 2>/dev/null || echo unknown))"
  else
    bad "agent binary missing at $EXE"
    exit 5
  fi
  if launchctl print "system/$GUARD_LABEL" >/dev/null 2>&1; then
    ok "root guard daemon is loaded"
  else
    bad "guard daemon is not loaded - check $BASE/guard.log"
  fi
fi
echo ""

# -------------------------------------------------------- build profile? -----
if [ "$GEN_PROFILE" -eq 1 ] && [ "$HAVE_PROFILE" -eq 0 ]; then
  echo "==> Building the privacy profile for upload"
  if [ -z "$BUILD_PROFILE" ]; then
    bad "build-profile.sh not found next to this script"
    exit 5
  fi
  OUT="$ROOT/dist/easyskill-agent.mobileconfig"
  run mkdir -p "$ROOT/dist"
  run "$BUILD_PROFILE" --out "$OUT"
  if [ "$DRY" -eq 0 ]; then
    chmod 644 "$OUT" 2>/dev/null || true
    ok "profile written to $OUT"
    say ""
    say "  Upload that file to Mosyle as a custom macOS profile, device channel,"
    say "  scoped to this Mac's group, then run this script again to verify."
  fi
  echo ""
  exit 0
fi

# -------------------------------------------------------------- verify ------
if [ -z "$CONSOLE_USER" ]; then
  echo "==> Delivery checks skipped: log in as the employee and run this again"
  exit 0
fi

echo "==> Waiting for the first capture and upload (up to ${WAIT}s)"
HEALTH="$CONSOLE_HOME/Library/Application Support/.easyskill-agent/state/health.json"
LOG="$CONSOLE_HOME/Library/Logs/easyskill-agent.log"

value_of() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$HEALTH" 2>/dev/null | head -n 1; }

CAPTURED=0
UPLOADED=0
DELIVERED=0
PAUSED=0
WAITED=0
while [ "$WAITED" -lt "$WAIT" ]; do
  if [ -f "$HEALTH" ]; then
    CAPTURED="$(value_of last_capture_at)"; CAPTURED="${CAPTURED:-0}"
    UPLOADED="$(value_of last_upload_at)"; UPLOADED="${UPLOADED:-0}"
    DELIVERED="$(value_of event_delivery_at)"; DELIVERED="${DELIVERED:-0}"
    case "$(cat "$HEALTH" 2>/dev/null)" in
      *'"paused": true'*) PAUSED=1 ;;
      *) PAUSED=0 ;;
    esac
    if [ "$CAPTURED" -gt 0 ] && [ "$UPLOADED" -gt 0 ] && [ "$DELIVERED" -gt 0 ]; then
      break
    fi
  fi
  sleep 10
  WAITED=$(( WAITED + 10 ))
  printf '      waiting... %ss (capture=%s upload=%s events=%s)\n' "$WAITED" "$CAPTURED" "$UPLOADED" "$DELIVERED"
done

if [ "$CAPTURED" -gt 0 ]; then
  ok "a screenshot was captured"
else
  if [ "$PAUSED" -eq 1 ]; then
    bad "capture is paused because Screen Recording is not granted"
    say "      the profile is installed but the grant is not applying: run"
    say "        sudo $HERE/verify-profile.sh"
  else
    bad "no screenshot captured yet (first capture is due ~2 minutes after start)"
  fi
fi

if [ "$UPLOADED" -gt 0 ]; then
  ok "that screenshot was accepted by the server"
elif grep -q 'Screenshot delivered' "$LOG" 2>/dev/null; then
  ok "the server accepted a screenshot (per the agent log)"
else
  bad "no confirmed screenshot upload yet - check $LOG"
fi

if [ "$DELIVERED" -gt 0 ]; then
  ok "activity events are being accepted by the server"
else
  bad "no confirmed activity upload yet - check $LOG"
fi

if [ "$DRY" -eq 0 ] && [ -f "$HEALTH" ]; then
  UPDATED="$(value_of updated_at)"; UPDATED="${UPDATED:-0}"
  if [ "$UPDATED" -gt 0 ]; then
    NOW_MS=$(( $(date +%s) * 1000 ))
    AGE=$(( (NOW_MS - UPDATED) / 1000 ))
    if [ "$AGE" -lt 60 ]; then
      ok "agent health is fresh (${AGE}s old)"
    else
      bad "agent health is stale (${AGE}s old) - check $BASE/guard.log"
    fi
  fi
fi

echo ""
if [ "$FAIL" -eq 0 ]; then
  say "All checks passed. This Mac now sends an encrypted screenshot every 2 minutes"
  say "and activity events continuously; the employee cannot switch it off."
  echo ""
  say "  logs:   $LOG"
  say "          $BASE/guard.log"
  say "  status: sudo $INSTALLER --status"
  exit 0
fi
say "$FAIL check(s) failed. Fix the FAIL lines above; the logs named there say why."
exit 6
