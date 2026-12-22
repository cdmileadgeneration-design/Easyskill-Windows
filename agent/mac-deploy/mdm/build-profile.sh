#!/bin/sh
# Build the MDM configuration profile for the Easyskill macOS agent.
#
# Run this ON THE MAC that already has the 3.0.0 agent installed
# (install-system.sh). It reads the agent's real code requirement with codesign
# and writes a profile that an MDM can push to supervised Macs:
#
#   - com.apple.servicemanagement -> the login item is tagged managed, so the
#     "Allow in the Background" switch is greyed out for the employee
#   - com.apple.TCC.configuration-profile-policy -> Screen Recording and
#     Accessibility are granted and cannot be revoked in System Settings
#
# Why the code requirement has to come from the Mac: TCC matches the permission
# to the exact binary that was signed. A requirement copied from somewhere else
# either matches nothing or matches the wrong build, in which case the profile
# installs fine and silently does nothing.
#
# Usage:
#   ./build-profile.sh                                  # default install path
#   ./build-profile.sh --out ~/Desktop/easyskill.mobileconfig
#   ./build-profile.sh --binary ./dist/mac-easyskill-agent-x64
#   ./build-profile.sh --org "Acme Ltd"
#   ./build-profile.sh --requirement 'identifier "mac-easyskill-agent"'
#   ./build-profile.sh --print-requirement               # inspect, write nothing
#
# Then upload the produced .mobileconfig to your MDM. See README.md.
set -eu

DEFAULT_BIN="/Library/Application Support/.easyskill-agent/mac-easyskill-agent"
BIN="$DEFAULT_BIN"
OUT=""
ORG="${EASYSKILL_ORG:-Easyskill}"
REQ_OVERRIDE=""
PRINT_ONLY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --binary) BIN="${2:-}"; shift 2 ;;
    --binary=*) BIN="${1#*=}"; shift ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --out=*) OUT="${1#*=}"; shift ;;
    --org) ORG="${2:-}"; shift 2 ;;
    --org=*) ORG="${1#*=}"; shift ;;
    --requirement) REQ_OVERRIDE="${2:-}"; shift 2 ;;
    --requirement=*) REQ_OVERRIDE="${1#*=}"; shift ;;
    --print-requirement) PRINT_ONLY=1; shift ;;
    -h|--help) sed -n '2,32p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 1 ;;
  esac
done

if [ ! -f "$BIN" ]; then
  echo "agent binary not found: $BIN" >&2
  echo "install it first (sudo ./install-system.sh), or pass --binary <path>" >&2
  exit 1
fi

# TCC's path identifier is case-sensitive, so store the absolute path.
case "$BIN" in
  /*) ;;
  *) BIN="$(cd "$(dirname "$BIN")" && pwd)/$(basename "$BIN")" ;;
esac

DR=""
if [ -n "$REQ_OVERRIDE" ]; then
  DR="$REQ_OVERRIDE"
else
  if ! command -v codesign >/dev/null 2>&1; then
    echo "codesign not found - this script has to run on macOS" >&2
    echo "(or pass --requirement to use a requirement generated elsewhere)" >&2
    exit 1
  fi
  DR_RAW="$(codesign -dr - "$BIN" 2>&1 || true)"
  DR="$(printf '%s\n' "$DR_RAW" | sed -n 's/.*designated => //p' | head -n 1)"
  if [ -z "$DR" ]; then
    echo "could not read the code requirement of $BIN" >&2
    printf '%s\n' "$DR_RAW" >&2
    echo "" >&2
    echo "The binary is probably unsigned. Sign it, then run this again:" >&2
    echo "  sudo codesign --force --sign - \"$BIN\"" >&2
    exit 1
  fi
fi

if [ "$PRINT_ONLY" = 1 ]; then
  printf '%s\n' "$DR"
  exit 0
fi

[ -n "$OUT" ] || OUT="$PWD/easyskill-agent.mobileconfig"

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

new_uuid() {
  if command -v uuidgen >/dev/null 2>&1; then
    uuidgen | tr 'A-Z' 'a-z'
  else
    printf '%s-%s-4%s-a%s-%s\n' "$(date +%s)" "$RANDOM" "$RANDOM" "$RANDOM" "$RANDOM"
  fi
}

BIN_XML="$(xml_escape "$BIN")"
DR_XML="$(xml_escape "$DR")"
ORG_XML="$(xml_escape "$ORG")"

UUID_TCC="$(new_uuid)"
UUID_SM="$(new_uuid)"
UUID_PROFILE="$(new_uuid)"

# Note on the TCC payload shape: every service is an ARRAY of identity
# dictionaries, and IdentifierType must be the lowercase bundleID or path.
# A dictionary there (as an earlier version of this script wrote) makes macOS
# accept the profile but ignore the grant.
cat > "$OUT" <<PROFILE_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadType</key>
      <string>com.apple.servicemanagement</string>
      <key>PayloadIdentifier</key>
      <string>com.easyskill.agent.mdm.servicemanagement</string>
      <key>PayloadUUID</key>
      <string>$UUID_SM</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>PayloadDisplayName</key>
      <string>Easyskill agent background item</string>
      <key>Rules</key>
      <array>
        <dict>
          <key>RuleType</key>
          <string>Label</string>
          <key>RuleValue</key>
          <string>com.easyskill.agent</string>
          <key>Comment</key>
          <string>Easyskill monitoring agent - managed by the company</string>
        </dict>
      </array>
    </dict>
    <dict>
      <key>PayloadType</key>
      <string>com.apple.TCC.configuration-profile-policy</string>
      <key>PayloadIdentifier</key>
      <string>com.easyskill.agent.mdm.tcc</string>
      <key>PayloadUUID</key>
      <string>$UUID_TCC</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>PayloadDisplayName</key>
      <string>Easyskill agent privacy permissions</string>
      <key>Services</key>
      <dict>
        <key>ScreenCapture</key>
        <array>
          <dict>
            <key>Allowed</key>
            <true/>
            <key>Identifier</key>
            <string>$BIN_XML</string>
            <key>IdentifierType</key>
            <string>path</string>
            <key>CodeRequirement</key>
            <string>$DR_XML</string>
            <key>StaticCode</key>
            <false/>
            <key>Comment</key>
            <string>Screen Recording for the Easyskill agent screenshots</string>
          </dict>
        </array>
        <key>Accessibility</key>
        <array>
          <dict>
            <key>Allowed</key>
            <true/>
            <key>Identifier</key>
            <string>$BIN_XML</string>
            <key>IdentifierType</key>
            <string>path</string>
            <key>CodeRequirement</key>
            <string>$DR_XML</string>
            <key>StaticCode</key>
            <false/>
            <key>Comment</key>
            <string>Accessibility for foreground window titles</string>
          </dict>
        </array>
      </dict>
    </dict>
  </array>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadIdentifier</key>
  <string>com.easyskill.agent.mdm</string>
  <key>PayloadUUID</key>
  <string>$UUID_PROFILE</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
  <key>PayloadDisplayName</key>
  <string>Easyskill Agent (managed)</string>
  <key>PayloadDescription</key>
  <string>Keeps the company monitoring agent running and keeps its Screen Recording and Accessibility permissions granted.</string>
  <key>PayloadOrganization</key>
  <string>$ORG_XML</string>
  <key>PayloadScope</key>
  <string>System</string>
  <key>PayloadRemovalDisallowed</key>
  <true/>
</dict>
</plist>
PROFILE_EOF

if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$OUT" >/dev/null || { echo "generated profile is not a valid plist: $OUT" >&2; exit 1; }
  echo "profile is a valid plist"
fi

echo "binary:           $BIN"
echo "code requirement: $DR"
echo "wrote:            $OUT"

case "$DR" in
  *cdhash*)
    echo ""
    echo "NOTE: this requirement is a cdhash, because the agent is ad-hoc signed."
    echo "It matches this one build only, so re-run this script and re-push the"
    echo "profile after every agent upgrade. Signing the agent with a Developer ID"
    echo "certificate makes the requirement stable across builds."
    ;;
esac

echo ""
echo "next: upload that file to your MDM as a custom macOS configuration profile"
echo "for the device (system) channel, scoped to the Mac group. It only takes"
echo "effect on supervised Macs enrolled through Device Enrollment or Automated"
echo "Device Enrollment. A double-clicked .mobileconfig is ignored for these two"
echo "payloads. Verify with: sudo ./verify-profile.sh"
