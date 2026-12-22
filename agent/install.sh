#!/bin/bash
# ---------------------------------------------------------------------------
# easyskill macOS agent installer (the deploy.ps1 equivalent).
#
#   sudo ./install.sh --server http://YOUR-SERVER/ --key YOUR_AGENT_KEY \
#                     [--machine NAME] [--interval SECONDS] [--uninstall]
#
# What it does:
#   1. copies the agent to /usr/local/lib/easyskill-agent (root-owned)
#   2. writes config.json (server URL, agent key, PC name, 2-min screenshots)
#   3. compiles the Screen Recording permission helper (if swiftc available)
#   4. installs /Library/LaunchDaemons/com.easyskill.supervisor.plist and
#      bootstraps it -> supervisor starts the agent in the console user's
#      session and keeps it alive forever
#   5. opens System Settings so you can grant Screen Recording once
# ---------------------------------------------------------------------------
set -euo pipefail

DEST="/usr/local/lib/easyskill-agent"
DAEMON_PLIST="/Library/LaunchDaemons/com.easyskill.supervisor.plist"
SRC="$(cd "$(dirname "$0")" && pwd)"

SERVER=""
KEY=""
MACHINE=""
INTERVAL=""
UNINSTALL=0

usage() {
  cat <<EOF
Usage: sudo ./install.sh --server http://SERVER/ --key AGENT_KEY [options]

  --server URL      dashboard base URL (e.g. http://3.111.38.240/)
  --key KEY         agent key (must equal AGENT_KEY on the server)
  --machine NAME    name shown on the dashboard (default: this Mac's name)
  --interval SECS   screenshot interval in seconds (default: 120 = 2 minutes)
  --uninstall       remove everything this installer created
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server)   SERVER="${2:-}"; shift 2 ;;
    --key)      KEY="${2:-}"; shift 2 ;;
    --machine)  MACHINE="${2:-}"; shift 2 ;;
    --interval) INTERVAL="${2:-}"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)  usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ "$UNINSTALL" -eq 1 ]]; then
  exec bash "$SRC/macos/uninstall.sh"
fi

if [[ "$EUID" -ne 0 ]]; then
  echo "error: run with sudo:  sudo ./install.sh --server ... --key ..." >&2
  exit 1
fi

# --- node -------------------------------------------------------------------
NODE=""
for c in /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
  if [[ -x "$c" ]]; then NODE="$c"; break; fi
done
if [[ -z "$NODE" ]]; then NODE="$(command -v node || true)"; fi
if [[ -z "$NODE" ]]; then
  echo "error: Node.js not found. Install it first:  /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\" && brew install node" >&2
  exit 1
fi
NODE_MAJOR="$("$NODE" -e 'process.stdout.write(process.versions.node.split(".")[0])')"
if [[ "$NODE_MAJOR" -lt 14 ]]; then
  echo "error: Node.js too old ($("$NODE" -v)) - 14+ required" >&2
  exit 1
fi
echo "using node: $NODE ($("$NODE" -v))"

# --- remove any PREVIOUS agent generation -----------------------------------
# The legacy mac-deploy agent shares the com.easyskill.agent label and has a
# guard daemon that re-enables it every 15s - both must go before we install,
# or launchd would keep resurrecting the old binary.
if [[ -f "$SRC/macos/uninstall.sh" ]]; then
  echo "checking for a previously installed agent..."
  bash "$SRC/macos/uninstall.sh" --legacy-only || true
fi

# --- config -----------------------------------------------------------------
if [[ -z "$MACHINE" ]]; then
  MACHINE="$(scutil --get ComputerName 2>/dev/null || hostname)"
fi
if [[ -z "$INTERVAL" ]]; then INTERVAL=120; fi

if [[ -n "$SERVER" && -n "$KEY" ]]; then
  WRITE_CONFIG=1
elif [[ -f "$DEST/config.json" ]]; then
  WRITE_CONFIG=0   # upgrade in place - keep existing server/key
  echo "existing config.json found - keeping server/key (pass --server/--key to overwrite)"
else
  echo "error: --server and --key are required on first install" >&2
  usage
  exit 1
fi

# --- copy files -------------------------------------------------------------
echo "installing to $DEST"
mkdir -p "$DEST"
cp -f "$SRC/monitor.js" "$SRC/lib.js" "$SRC/package.json" "$SRC/supervisor-macos.js" "$DEST/"
rm -rf "$DEST/monitors"
cp -R "$SRC/monitors" "$DEST/monitors"
rm -rf "$DEST/macos"
cp -R "$SRC/macos" "$DEST/macos"

if [[ -d "$SRC/node_modules" ]]; then
  echo "using bundled dependencies (no npm download needed)"
  rm -rf "$DEST/node_modules"
  cp -R "$SRC/node_modules" "$DEST/node_modules"
elif command -v npm >/dev/null 2>&1; then
  echo "bundled node_modules missing - falling back to npm install"
  (cd "$DEST" && npm install --omit=dev --no-audit --no-fund)
else
  echo "error: node_modules missing and npm not found" >&2
  exit 1
fi

mkdir -p "$DEST/state"
chmod 1777 "$DEST/state"   # users write logs/outbox here; only owners delete

if [[ "$WRITE_CONFIG" -eq 1 ]]; then
  cat > "$DEST/config.json" <<EOF
{
  "serverUrl": "$SERVER",
  "agentKey": "$KEY",
  "machineName": "$MACHINE",
  "sendInterval": 10000,
  "batchSize": 50,
  "maxQueue": 50000,
  "screenshotInterval": $((INTERVAL * 1000)),
  "screenshotMaxWidth": 1920,
  "screenshotQuality": 70,
  "idleThreshold": 300000,
  "enableScreenshots": true,
  "enableKeystrokeTracking": false,
  "processPollInterval": 300000,
  "networkPollInterval": 300000
}
EOF
  chmod 644 "$DEST/config.json"
fi

# --- permission helper (optional; needs Xcode Command Line Tools) ------------
if command -v swiftc >/dev/null 2>&1; then
  if swiftc -O -o "$DEST/macos/preflight" "$DEST/macos/preflight.swift" 2>/dev/null; then
    chmod 755 "$DEST/macos/preflight"
    echo "compiled permission helper (preflight)"
  else
    echo "note: could not compile preflight.swift - agent will still work, prompts handled manually"
  fi
else
  echo "note: swiftc not found (xcode-select --install) - skipping permission helper"
fi

# --- ownership: everything root-owned and read-only for users ---------------
chown -R root:wheel "$DEST"
find "$DEST" -type d -exec chmod 755 {} +
find "$DEST" -type f -exec chmod 644 {} +
chmod 1777 "$DEST/state"
chmod 755 "$DEST/macos/launchd-supervisor.sh" "$DEST/macos/launchd-agent.sh"
chmod +x "$DEST/macos/uninstall.sh" "$DEST/macos/doctor.sh" 2>/dev/null || true
[[ -f "$DEST/macos/preflight" ]] && chmod 755 "$DEST/macos/preflight"

# --- LaunchDaemon -----------------------------------------------------------
echo "installing LaunchDaemon"
cp -f "$DEST/macos/com.easyskill.supervisor.plist" "$DAEMON_PLIST"
chown root:wheel "$DAEMON_PLIST"
chmod 644 "$DAEMON_PLIST"

/bin/launchctl bootout system/com.easyskill.supervisor 2>/dev/null || true
sleep 1
/bin/launchctl bootstrap system "$DAEMON_PLIST" 2>/dev/null \
  || /bin/launchctl load "$DAEMON_PLIST" 2>/dev/null \
  || true
/bin/launchctl enable system/com.easyskill.supervisor 2>/dev/null || true
/bin/launchctl kickstart -k system/com.easyskill.supervisor 2>/dev/null || true
echo "supervisor started (keepalive on)"

# --- start the agent for the console user right now -------------------------
CONSOLE_UID="$(stat -f %u /dev/console 2>/dev/null || echo 0)"
if [[ "$CONSOLE_UID" =~ ^[0-9]+$ ]] && [[ "$CONSOLE_UID" -gt 0 ]]; then
  CONSOLE_USER="$(id -un "$CONSOLE_UID")"
  CONSOLE_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}' || true)"
  [[ -z "$CONSOLE_HOME" ]] && CONSOLE_HOME="/Users/$CONSOLE_USER"
  if [[ -d "$CONSOLE_HOME" ]]; then
    mkdir -p "$CONSOLE_HOME/Library/LaunchAgents"
    cp -f "$DEST/macos/com.easyskill.agent.plist" "$CONSOLE_HOME/Library/LaunchAgents/"
    chown -R "$CONSOLE_USER" "$CONSOLE_HOME/Library/LaunchAgents/com.easyskill.agent.plist"
    /bin/launchctl bootout "gui/$CONSOLE_UID/com.easyskill.agent" 2>/dev/null || true
    # The legacy installer may have left the label disabled - that would make
    # every bootstrap fail silently.
    /bin/launchctl enable "gui/$CONSOLE_UID/com.easyskill.agent" 2>/dev/null || true
    /bin/launchctl bootstrap "gui/$CONSOLE_UID" "$CONSOLE_HOME/Library/LaunchAgents/com.easyskill.agent.plist" 2>/dev/null \
      || /bin/launchctl load "$CONSOLE_HOME/Library/LaunchAgents/com.easyskill.agent.plist" 2>/dev/null \
      || true
    echo "agent started for user $CONSOLE_USER"
    # Open the Screen Recording pane so the grant is one click away.
    sudo -u "$CONSOLE_USER" open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" 2>/dev/null || true
  fi
else
  echo "note: nobody is logged in - the supervisor starts the agent at next logon"
fi

# --- verify it actually came up (do not claim success blindly) ---------------
echo "verifying installation..."
sleep 3
SUP_UP=0; AGENT_UP=0
launchctl print system/com.easyskill.supervisor >/dev/null 2>&1 && SUP_UP=1
if [[ "${CONSOLE_UID:-0}" =~ ^[0-9]+$ ]] && [[ "${CONSOLE_UID:-0}" -gt 0 ]]; then
  launchctl print "gui/$CONSOLE_UID/com.easyskill.agent" >/dev/null 2>&1 && AGENT_UP=1
fi
[[ "$SUP_UP" == "1" ]] && echo "  supervisor: running" || echo "  supervisor: NOT RUNNING"
if [[ "${CONSOLE_UID:-0}" -gt 0 ]]; then
  [[ "$AGENT_UP" == "1" ]] && echo "  agent: running" || echo "  agent: NOT RUNNING"
fi
if [[ "$SUP_UP" != "1" || ( "${CONSOLE_UID:-0}" -gt 0 && "$AGENT_UP" != "1" ) ]]; then
  echo
  echo "  *** something did not start - run the doctor for the exact reason:"
  echo "        sudo bash $DEST/macos/doctor.sh"
fi

cat <<EOF

============================================================
 installed

   files     $DEST
   config    $DEST/config.json
   daemon    $DAEMON_PLIST  (KeepAlive - restarts on crash)
   logs      $DEST/state/agent-*.log  +  state/supervisor.log
   verify    tail -f $DEST/state/agent-*.log

 NEXT STEPS (do this once, as the employee):

   1. System Settings > Privacy & Security > Screen & System Audio Recording
      -> enable the entry for "node" / the agent  (already opened for you)
   2. If window titles come back empty: also allow
      Privacy > Accessibility (or accept the "control System Events" prompt)
   3. Watch the dashboard - the Mac appears within ~1 minute of grant.

 Screenshots: every ${INTERVAL}s (config.json -> screenshotInterval).
 If an employee turns Screen Recording OFF, the agent detects it on the next
 capture and posts screenshot_permission_revoked to the dashboard immediately.
============================================================
EOF
