#!/bin/sh
# Sign the macOS agent bundle and, optionally, submit it for notarization.
#
# This script does not require credentials to run the sign step. If an Apple
# Developer ID Application certificate is present in the keychain, it signs with
# that; otherwise it prints a clear message and stops before doing anything
# harmful.
#
# Notarization requires an Apple ID with App Store Connect access (or an
# app-specific password) and is only attempted if --notarize is passed and the
# credentials are available.
#
# Usage:
#   ./build-macos.sh
#   ./build-macos.sh --sign
#   ./build-macos.sh --sign --notarize
#
# Inputs (env or prompts):
#   MAC_SIGN_IDENTITY  - the codesign identity to use, e.g. "Developer ID Application: ..."
#   AC_PASSWORD        - App Store Connect password / app-specific password for notarization
#
# The destination is the installed single executable:
#   ~/Library/Application Support/.easyskill-agent/mac-easyskill-agent
# with a fallback to the legacy hidden bundle:
#   ~/Library/Application Support/.easyskill-agent/agent
set -e

BUNDLE_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_BASE="$HOME/Library/Application Support/.easyskill-agent"
TARGET_EXE="$TARGET_BASE/mac-easyskill-agent"
TARGET_BUNDLE="$TARGET_BASE/agent"

SIGN=false
NOTARIZE=false
for a in "$@"; do
  case "$a" in
    --sign) SIGN=true ;;
    --notarize) NOTARIZE=true ;;
    *) ;;
  esac
done

if [ "$SIGN" = false ]; then
  echo "nothing to do. pass --sign (and optionally --notarize)"
  exit 0
fi

if [ ! -f "$TARGET_EXE" ] && [ ! -d "$TARGET_BUNDLE" ]; then
  echo "no installed agent at $TARGET_BASE" >&2
  echo "run ./install.sh on the Mac first" >&2
  exit 1
fi

# Choose signing identity.
IDENTITY="${MAC_SIGN_IDENTITY:-}"
if [ -z "$IDENTITY" ]; then
  echo "MAC_SIGN_IDENTITY not set" >&2
  echo "listing Developer ID Application certificates in the keychain:" >&2
  security find-identity -v -p codesigning 2>/dev/null | grep -i "Developer ID Application" || true
  echo "set MAC_SIGN_IDENTITY to the exact name and re-run with --sign" >&2
  exit 1
fi

echo "signing with identity: $IDENTITY"

if [ -f "$TARGET_EXE" ]; then
  # Single-binary install: sign the one Mach-O executable and its shell helpers.
  echo "destination: $TARGET_EXE"
  codesign --force --sign "$IDENTITY" --options runtime "$TARGET_EXE" \
    || { echo "codesign failed for $TARGET_EXE" >&2; exit 1; }
  for f in "$TARGET_BASE"/watchdog.sh "$TARGET_BASE"/*.sh; do
    [ -f "$f" ] || continue
    echo "signing script: $f"
    codesign --force --sign "$IDENTITY" "$f" || echo "codesign failed for $f" >&2
  done
  SIGNED_TARGET="$TARGET_EXE"
else
  echo "destination: $TARGET_BUNDLE"
  # Legacy folder-of-scripts install.
  for f in "$TARGET_BUNDLE"/*.sh; do
    if [ -f "$f" ]; then
      echo "signing script: $f"
      codesign --force --sign "$IDENTITY" "$f" || echo "codesign failed for $f" >&2
    fi
  done
  codesign --force --sign "$IDENTITY" --options runtime "$TARGET_BUNDLE" || echo "codesign failed for bundle tree" >&2
  SIGNED_TARGET="$TARGET_BUNDLE"
fi

echo "signed $SIGNED_TARGET"

if [ "$NOTARIZE" = true ]; then
  if [ -z "$AC_PASSWORD" ]; then
    echo "AC_PASSWORD not set - skipping notarization" >&2
    echo "set AC_PASSWORD (App Store Connect / app-specific password) and re-run with --notarize" >&2
  else
    echo "submitting for notarization..."
    ZIP="$TARGET_BASE/easyskill-mac-agent.zip"
    rm -f "$ZIP"
    ditto -c -k --sequesterRsrc --keepParent "$SIGNED_TARGET" "$ZIP"
    NOTARIZE_UUID=$(xcrun notarytool submit "$ZIP" \
      --keychain-profile "AC_PROFILE" \
      --apple-id "${AC_APPLE_ID:-}" \
      --password "$AC_PASSWORD" \
      --team-id "${AC_TEAM_ID:-}" \
      --wait 2>&1 | tail -n 1)
    echo "notarization result: $NOTARIZE_UUID"
    rm -f "$ZIP"
    if command -v stapler >/dev/null 2>&1; then
      echo "stapling notarization ticket..."
      xcrun stapler staple "$SIGNED_TARGET" || echo "stapling failed" >&2
    fi
  fi
fi

echo "done"
