#!/bin/bash
# launchd wrapper for the per-user agent (runs inside gui/<uid> as the user).
# Resolves Node.js the same way the supervisor wrapper does, then starts the
# normal agent - identical entry point to `node monitor.js` on Windows.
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

exec "$NODE" "$DIR/monitor.js" "$@"
