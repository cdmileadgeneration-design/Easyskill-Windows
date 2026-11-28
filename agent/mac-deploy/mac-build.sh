#!/bin/sh
# Build the macOS agent into a single signed-capable executable.
#
# This is the macOS equivalent of the Windows SEA build in tools/build.js. It
# bundles the mac-deploy source into one Mach-O executable with Node SEA
# (Single Executable Application) and postject.
#
# Prerequisites (macOS only):
#   - macOS
#   - the Node SEA toolchain: esbuild + postject, installed under
#     agent/mac-deploy/node_modules (see package.json)
#   - Node built with SEA support for the target macOS arch
#
# Usage:
#   ./mac-build.sh
#
# Output:
#   agent/mac-deploy/dist/mac-easyskill-agent
#
# If you run this on Windows, it will fail because it needs a macOS Node
# binary and Mach-O toolchain.
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST="$SCRIPT_DIR/dist"
BUILD="$SCRIPT_DIR/.build"
EXE_NAME="mac-easyskill-agent"

mkdir -p "$DIST"
mkdir -p "$BUILD"

cd "$SCRIPT_DIR"

# --- 1. bundle the mac-deploy source -----------------------------------------
echo "[build] bundling agent/mac-deploy/mac-agent.js ..."
npx esbuild mac-agent.js \
  --bundle \
  --platform=node \
  --format=cjs \
  --target=node20 \
  --outfile="$BUILD/bundle.cjs" \
  --define:__BUNDLED__=true \
  --minify=false \
  --log-level=warning \
  || { echo "[build] esbuild failed"; exit 1; }

BUNDLE_KB=$(du -k "$BUILD/bundle.cjs" | cut -f1)
echo "[build] bundle.cjs ${BUNDLE_KB} KB"

# --- 2. SEA blob -------------------------------------------------------------
echo "[build] generating SEA blob ..."
node --experimental-sea-config "$SCRIPT_DIR/sea-config.json" \
  || { echo "[build] sea-config step failed"; exit 1; }

# --- 3. copy runtime + inject ------------------------------------------------
# The macOS runtime used here must be a macOS Node binary with SEA support.
NODE_EXE="${NODE_EXE:-}"
if [ -z "$NODE_EXE" ]; then
  echo "[build] NODE_EXE not set" >&2
  echo "[build] set NODE_EXE to a macOS Node binary built with SEA support" >&2
  echo "[build] example: NODE_EXE=/opt/homebrew/bin/node ./mac-build.sh" >&2
  exit 1
fi

if [ ! -f "$NODE_EXE" ]; then
  echo "[build] NODE_EXE not found: $NODE_EXE" >&2
  exit 1
fi

cp "$NODE_EXE" "$DIST/$EXE_NAME"
FUSE=$(grep -ao 'NODE_SEA_FUSE_[0-9a-f]*' "$NODE_EXE" | head -n 1)
if [ -z "$FUSE" ]; then
  echo "[build] no NODE_SEA_FUSE sentinel found in $NODE_EXE" >&2
  exit 1
fi
echo "[build] fuse: $FUSE"

echo "[build] injecting blob into dist/$EXE_NAME ..."
node "$SCRIPT_DIR/node_modules/postject/dist/cli.js" \
  "$DIST/$EXE_NAME" \
  NODE_SEA_BLOB \
  "$BUILD/sea-prep.blob" \
  --sentinel-fuse "$FUSE" \
  --macho-segment-name NODE_SEA \
  || { echo "[build] postject failed"; exit 1; }

EXE_MB=$(du -m "$DIST/$EXE_NAME" | cut -f1)
echo "[build] done: dist/$EXE_NAME (${EXE_MB} MB)"
echo "[build] next: ./build-macos.sh --sign"
