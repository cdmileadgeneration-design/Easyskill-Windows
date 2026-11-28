#!/bin/sh
# Run the Mac agent in the foreground from this folder.
# No prompts. If you do not pass a name, the bundle uses its own configured
# machine name on the dashboard.
#
# Usage:
#   ./run.sh
#   ./run.sh --name "Office-MBP"
set -e
cd "$(dirname "$0")"
exec node index.js "$@"
