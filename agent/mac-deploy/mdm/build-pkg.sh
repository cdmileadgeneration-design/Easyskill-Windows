#!/bin/sh
# Build a Mosyle-ready macOS installer package for ONE architecture.
#
# Run this on a Mac (it needs Apple's pkgbuild). The result is a single .pkg you
# upload to Mosyle as a custom package and assign to a Mac group:
#
#   dist/easyskill-agent-3.0.0-arm64.pkg
#   dist/easyskill-agent-3.0.0-x64.pkg
#
# The package carries the agent binary, guard.sh and install-system.sh under
# /usr/local/easyskill, and its postinstall runs
#
#   install-system.sh --mdm --name "<ComputerName>"
#
# so no dialog is shown and no operator is needed. Deliver the privacy profile
# first: the profile grants Screen Recording, the package only installs files.
#
# Usage:
#   ./build-pkg.sh                      # package the build host's architecture
#   ./build-pkg.sh --arch arm64
#   ./build-pkg.sh --arch x64 --version 3.0.0
#   ./build-pkg.sh --arch arm64 --dry-run     # stage and print, no pkgbuild
#
# Signing: set EASYSKILL_PKG_SIGN_ID to a "Developer ID Installer" identity (or
# pass --sign) and the package is signed and timestamped. An unsigned package is
# accepted by Mosyle, but a signed one survives stricter Gatekeeper policies and
# is what Apple documents for distribution.
#
# Uninstall stays deliberate and root-gated; see mdm/README.md.
#
# The package leaves /usr/local/easyskill in place (binary, guard, installer) so
# --status, --selftest, repair reinstalls and --uninstall keep working on the
# device. That is one extra copy of the agent on disk.
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
DEST="$ROOT/dist"
IDENTIFIER="com.easyskill.agent.pkg"
ASSET_DIR="/usr/local/easyskill"

ARCH=""
VERSION=""
DRY=0
SIGN_ID="${EASYSKILL_PKG_SIGN_ID:-}"

usage() {
  sed -n '2,/^set -eu$/p' "$0" | sed 's/^# \{0,1\}//; $d'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --arch|-a) ARCH="${2:-}"; shift 2 ;;
    --arch=*) ARCH="${1#*=}"; shift ;;
    --version|-v) VERSION="${2:-}"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --sign) SIGN_ID="${2:-}"; shift 2 ;;
    --sign=*) SIGN_ID="${1#*=}"; shift ;;
    --dry-run) DRY=1; shift ;;
    --help|-h) usage 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

if [ -z "$ARCH" ]; then
  case "$(uname -m 2>/dev/null || echo '')" in
    arm64|aarch64) ARCH="arm64" ;;
    x86_64|amd64) ARCH="x64" ;;
    *) echo "cannot tell the architecture; pass --arch arm64 or --arch x64" >&2; exit 2 ;;
  esac
fi

case "$ARCH" in
  arm64|x64) ;;
  *) echo "--arch must be arm64 or x64 (got '$ARCH')" >&2; exit 2 ;;
esac

if [ -z "$VERSION" ]; then
  VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/package.json" 2>/dev/null | head -n 1)"
fi
[ -n "$VERSION" ] || { echo "cannot read the version; pass --version 3.0.0" >&2; exit 2; }

BIN=""
for candidate in \
  "$ROOT/dist/mac-easyskill-agent-$ARCH" \
  "$HERE/mac-easyskill-agent-$ARCH" \
  "$ROOT/mac-easyskill-agent-$ARCH"; do
  if [ -f "$candidate" ]; then BIN="$candidate"; break; fi
done
[ -n "$BIN" ] || { echo "agent binary for $ARCH not found (looked in dist/ and mdm/)" >&2; exit 1; }

OUT="$DEST/easyskill-agent-$VERSION-$ARCH.pkg"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/easyskill-pkg.XXXXXX")"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT HUP INT TERM

PAYLOAD="$STAGE/root"
SCRIPTS="$STAGE/scripts"
mkdir -p "$PAYLOAD$ASSET_DIR" "$SCRIPTS" "$DEST"

# Exactly the file names install-system.sh looks for, in the directory it treats
# as SCRIPT_DIR.
cp "$BIN" "$PAYLOAD$ASSET_DIR/mac-easyskill-agent-$ARCH"
cp "$HERE/../guard.sh" "$PAYLOAD$ASSET_DIR/guard.sh"
cp "$HERE/../install-system.sh" "$PAYLOAD$ASSET_DIR/install-system.sh"
chmod 755 "$PAYLOAD$ASSET_DIR/mac-easyskill-agent-$ARCH" \
          "$PAYLOAD$ASSET_DIR/guard.sh" \
          "$PAYLOAD$ASSET_DIR/install-system.sh"

# postinstall: runs as root inside Installer. --mdm keeps it silent; the name is
# the Mac's friendly name so the dashboard does not show a bare hostname.
cat > "$SCRIPTS/postinstall" <<'POSTINSTALL'
#!/bin/sh
# Runs as root from the installer package, not from a terminal.
LOG="/var/log/easyskill-pkg-install.log"
exec >>"$LOG" 2>&1
echo "=== easyskill postinstall: $(date) ==="

NAME="$(scutil --get ComputerName 2>/dev/null || true)"
[ -n "$NAME" ] || NAME="$(hostname)"

/usr/local/easyskill/install-system.sh --mdm --name "$NAME"
STATUS=$?
echo "install-system.sh exit status: $STATUS"
exit $STATUS
POSTINSTALL
chmod 755 "$SCRIPTS/postinstall"

echo "==> easyskill installer package"
echo "    arch:       $ARCH"
echo "    version:    $VERSION"
echo "    binary:     $BIN ($(wc -c < "$BIN" | tr -d ' ') bytes)"
echo "    payload:    $ASSET_DIR"
echo "    output:     $OUT"
if [ -n "$SIGN_ID" ]; then
  echo "    signed by:  $SIGN_ID"
else
  echo "    signed by:  (unsigned - set EASYSKILL_PKG_SIGN_ID to sign)"
fi

if [ "$DRY" -eq 1 ]; then
  echo ""
  echo "==> staged files (dry run, nothing built)"
  ( cd "$STAGE" && find . -type f | sort | sed 's|^\./||' )
  echo ""
  echo "==> postinstall"
  sed 's/^/    /' "$SCRIPTS/postinstall"
  echo ""
  echo "dry run only: run again on macOS without --dry-run to write $OUT"
  exit 0
fi

command -v pkgbuild >/dev/null 2>&1 || {
  echo "pkgbuild is missing - this script has to run on macOS" >&2
  exit 1
}

set -- --root "$PAYLOAD" \
       --scripts "$SCRIPTS" \
       --identifier "$IDENTIFIER" \
       --version "$VERSION" \
       --install-location / \
       --ownership recommended
if [ -n "$SIGN_ID" ]; then
  set -- "$@" --sign "$SIGN_ID"
  # Timestamping contacts Apple, so it is opt-in: a build on a locked-down
  # network should still succeed without it.
  if [ "${EASYSKILL_PKG_TIMESTAMP:-0}" = "1" ]; then
    set -- "$@" --timestamp
  fi
fi

pkgbuild "$@" "$OUT"

echo ""
echo "==> built $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes)"
echo "    sha256:  $(shasum -a 256 "$OUT" | awk '{print $1}')"
echo "    payload:"
pkgutil --payload-files "$OUT" 2>/dev/null | sed 's/^/      /' || true
if [ -n "$SIGN_ID" ]; then
  pkgutil --check-signature "$OUT" 2>/dev/null | sed 's/^/    /' || true
fi
echo ""
echo "Upload this package to Mosyle (Custom Package, install as root) and assign"
echo "it to the Mac group that already has the privacy profile. Profile first:"
echo "the profile is what grants Screen Recording, the package only installs."
