#!/bin/sh
# Run the Mac agent in the background from this folder.
# Usage:
#   ./start-bg.sh                  # prompts for the dashboard name once
#   ./start-bg.sh --name "Office-MBP"   # use this name on the dashboard
set -e
cd "$(dirname "$0")"

NAME_ARG=""
for a in "$@"; do
  case "$a" in
    --name) ;; # handled by shifting below
    *) NAME_ARG="$NAME_ARG $a" ;;
  esac
done

# Write the pid file into this folder so stop-bg.sh can find it.
nohup node index.js --name "${NAME_ARG# }" > agent.log 2>&1 &
PID=$!
echo $PID > agent.pid
echo "mac-agent started with pid $PID (name: ${NAME_ARG# })"
