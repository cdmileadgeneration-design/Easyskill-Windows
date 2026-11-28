#!/bin/sh
# Run the Mac agent in the foreground from this folder.
# Usage:
#   ./run.sh                  # prompts for the dashboard name once
#   ./run.sh --name "Office-MBP"   # use this name on the dashboard
set -e
cd "$(dirname "$0")"
exec node index.js "$@"
