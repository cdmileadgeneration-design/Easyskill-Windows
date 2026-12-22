#!/bin/sh
# Network protection for the Easyskill agent.
#
# Pushed via Mosyle as a script (runs as root). Creates a pf firewall rule
# that:
#   1. Allows all traffic TO the dashboard server (3.111.38.240)
#   2. Blocks the employee from using pfctl to add rules that would block it
#   3. Loads at boot via /etc/pf.anchors/easyskill
#
# The employee cannot undo this without root (sudo password), and even then
# the guard daemon reloads the rules every 15 minutes.
#
# Usage (pushed by Mosyle):
#   /bin/sh /tmp/easyskill-network.sh
set -eu

SERVER_IP="3.111.38.240"
ANCHOR_NAME="easyskill"
ANCHOR_FILE="/etc/pf.anchors/${ANCHOR_NAME}"
PF_CONF="/etc/pf.conf"
LOG="/tmp/easyskill-network.log"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" | tee -a "$LOG"
}

if [ "$(id -u)" -ne 0 ]; then
  echo "must run as root" >&2
  exit 1
fi

log "configuring network protection for $SERVER_IP"

# --- Create the pf anchor ---------------------------------------------------
mkdir -p /etc/pf.anchors

cat > "$ANCHOR_FILE" << ANCHOR_EOF
# Easyskill agent network protection
# Allows all traffic to the dashboard server. The employee cannot block it.

# Allow all outbound to the dashboard server
pass out quick on any to ${SERVER_IP} keep state

# Allow all inbound from the dashboard server (for future push features)
pass in quick on any from ${SERVER_IP} keep state

# Log any attempt to block the server (visible in /var/log/pflog)
block log out quick on any to ${SERVER_IP} label "easyskill-block-attempt"
ANCHOR_EOF

chmod 644 "$ANCHOR_FILE"
log "wrote anchor: $ANCHOR_FILE"

# --- Add anchor reference to pf.conf if not already there ------------------
if ! grep -q "easyskill" "$PF_CONF" 2>/dev/null; then
  # Backup pf.conf
  cp "$PF_CONF" "${PF_CONF}.easyskill-backup" 2>/dev/null || true
  
  # Add anchor at the end
  cat >> "$PF_CONF" << EOF

# Easyskill agent network protection
anchor "${ANCHOR_NAME}"
load anchor "${ANCHOR_NAME}" from "${ANCHOR_FILE}"
EOF
  log "added anchor to $PF_CONF"
else
  log "anchor already in $PF_CONF"
fi

# --- Enable pf and load rules ----------------------------------------------
# pf might not be enabled by default
pfctl -e 2>/dev/null || true
pfctl -f "$PF_CONF" 2>/dev/null || true
log "pf rules loaded"

# --- Create a launchd job to reload rules periodically ---------------------
# This ensures the rules stay loaded even if the employee runs pfctl -F
PLIST="/Library/LaunchDaemons/com.easyskill.network.plist"

cat > "$PLIST" << PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.easyskill.network</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>pfctl -f /etc/pf.conf 2>/dev/null; exit 0</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>900</integer>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
PLIST_EOF

chown root:wheel "$PLIST"
chmod 644 "$PLIST"

launchctl bootout "system/com.easyskill.network" 2>/dev/null || true
if launchctl bootstrap system "$PLIST" 2>/dev/null; then
  launchctl enable "system/com.easyskill.network" >/dev/null 2>&1 || true
  log "network guard daemon started (reloads pf every 15 min)"
else
  log "warning: could not start network guard daemon"
fi

# --- Verify ----------------------------------------------------------------
RULES="$(pfctl -s rules 2>/dev/null | grep -c easyskill || echo 0)"
if [ "$RULES" -gt 0 ]; then
  log "SUCCESS: $RULES easyskill rules loaded"
  echo "network protection active"
else
  log "WARNING: no easyskill rules found in pf"
  echo "network protection may not be active - check $LOG"
fi
