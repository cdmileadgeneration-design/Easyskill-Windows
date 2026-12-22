#!/bin/bash
# launchd wrapper for the root supervisor daemon.
# Resolves a Node.js binary (brew/local/system paths differ per machine) and
# execs the supervisor so launchd tracks the real node process.
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"

NODE=""
for c in /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
  if [ -x "$c" ]; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  NODE="$(command -v node || true)"
fi
if [ -z "$NODE" ]; then
  echo "easyskill: node not found - install with: brew install node" >&2
  exit 1
fi

exec "$NODE" "$DIR/supervisor-macos.js" "$@"
