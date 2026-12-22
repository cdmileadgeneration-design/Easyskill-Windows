#!/bin/bash
# ---------------------------------------------------------------------------
# easyskill macOS agent doctor - read-only health check.
#
#   sudo bash macos/doctor.sh
#
# Runs every check the installer and supervisor rely on, prints PASS/FAIL per
# item plus log tails, then a verdict. Nothing is modified.
# ---------------------------------------------------------------------------
set +e

DEST="/usr/local/lib/easyskill-agent"
DAEMON="/Library/LaunchDaemons/com.easyskill.supervisor.plist"
AGENT_LABEL="com.easyskill.agent"
SUP_LABEL="com.easyskill.supervisor"

# When run under sudo, check the ORIGINAL user's GUI session, not root's.
RUID="${SUDO_UID:-$(id -u)}"
RUSER="${SUDO_USER:-$(id -un)}"
RHOME="$(dscl . -read "/Users/$RUSER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
[[ -d "${RHOME:-}" ]] || RHOME="/Users/$RUSER"

NODE_OK=0; FILES_OK=0; CFG_OK=0; SRV_OK=0; KEY_OK=0; SUP_OK=0; AGENT_OK=0

pass()  { echo "  PASS  $*"; }
fail()  { echo "  FAIL  $*"; }
warn()  { echo "  WARN  $*"; }
info()  { echo "        $*"; }
section(){ echo; echo "== $* =="; }

echo "easyskill agent doctor"
echo "macOS $(sw_vers -productVersion 2>/dev/null) / $(uname -m) / user: $RUSER (uid $RUID)"

section "1. Node.js (the launchd wrappers look in /usr/local/bin, /opt/homebrew/bin, /usr/bin)"
FOUND_NODE=""
for c in /usr/local/bin/node /opt/homebrew/bin/node /usr/bin/node; do
  if [[ -x "$c" ]]; then FOUND_NODE="$c"; break; fi
done
if [[ -z "$FOUND_NODE" ]]; then
  FOUND_NODE="$(command -v node 2>/dev/null)"
fi
if [[ -n "$FOUND_NODE" ]]; then
  pass "node: $FOUND_NODE ($("$FOUND_NODE" -v 2>/dev/null))"
  NODE_OK=1
  if [[ "$FOUND_NODE" == "$(command -v node 2>/dev/null)" || -x /usr/local/bin/node || -x /opt/homebrew/bin/node ]]; then :; fi
  case "$FOUND_NODE" in
    /usr/local/bin/node|/opt/homebrew/bin/node|/usr/bin/node) : ;;
    *) warn "node is at $FOUND_NODE - not in a path the launchd wrapper searches; copy or symlink it into /usr/local/bin" ;;
  esac
else
  fail "node not found - install: brew install node"
fi

section "2. Installed files"
if [[ -d "$DEST" ]]; then
  for f in monitor.js lib.js supervisor-macos.js package.json config.json; do
    if [[ -f "$DEST/$f" ]]; then pass "$f present"; else fail "$f MISSING"; fi
  done
  for d in monitors macos node_modules; do
    if [[ -d "$DEST/$d" ]]; then pass "$d/ present"; else fail "$d/ MISSING"; fi
  done
  for m in chokidar sql.js plist; do
    if [[ -d "$DEST/node_modules/$m" ]]; then pass "dependency $m bundled"; else fail "dependency $m MISSING"; fi
  done
  if [[ -f "$DEST/node_modules/sql.js/dist/sql-wasm.wasm" ]]; then pass "sql-wasm.wasm present"; else warn "sql-wasm.wasm missing (browser history may fail)"; fi
  if [[ -f "$DEST/monitors/macos/tabs-monitor.js" ]]; then pass "tabs-monitor present"; else warn "tabs-monitor missing - old package"; fi
  # state dir must be writable by the employee, not just root
  if [[ -d "$DEST/state" ]]; then
    if [ -w "$DEST/state" ] || [[ "$(stat -f '%Lp' "$DEST/state")" == "1777" ]]; then
      pass "state/ writable (mode $(stat -f '%Lp' "$DEST/state"))"
    else
      fail "state/ mode $(stat -f '%Lp' "$DEST/state") - agent cannot write logs/outbox (should be 1777)"
    fi
  else
    fail "state/ MISSING"
  fi
  FILES_OK=1
else
  fail "$DEST missing - the agent is not installed"
fi

section "3. Configuration"
if [[ -f "$DEST/config.json" ]]; then
  sed 's/"agentKey": *"[^"]*"/"agentKey": "****"/' "$DEST/config.json"
  if "$FOUND_NODE" -e "JSON.parse(require('fs').readFileSync('$DEST/config.json','utf8').replace(/^\\uFEFF/,''))" 2>/dev/null; then
    pass "config.json is valid JSON"; CFG_OK=1
  else
    fail "config.json is not valid JSON"
  fi
else
  fail "config.json missing - re-run install.sh with --server and --key"
fi

section "4. Server reachability + agent key"
SRV=""; KEY=""
if [[ -n "$FOUND_NODE" && -f "$DEST/config.json" ]]; then
  SRV="$("$FOUND_NODE" -e "try{console.log(require('$DEST/config.json').serverUrl||'')}catch(e){}" 2>/dev/null)"
  KEY="$("$FOUND_NODE" -e "try{console.log(require('$DEST/config.json').agentKey||'')}catch(e){}" 2>/dev/null)"
fi
if [[ -z "$SRV" ]]; then SRV="http://3.111.38.240/"; fi
info "server: $SRV"
HC="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "${SRV%/}/api/health" 2>/dev/null)"
if [[ "$HC" == "200" ]]; then
  pass "GET /api/health -> 200"
  SRV_OK=1
else
  fail "GET /api/health -> ${HC:-no response} (network/proxy/firewall?)"
fi
if [[ -n "$KEY" ]]; then
  BODY="{\"machine_name\":\"doctor-$(hostname)\",\"hostname\":\"$(hostname)\",\"ip\":\"127.0.0.1\",\"agent_version\":\"doctor\",\"platform\":\"darwin\"}"
  KC="$(curl -s -m 10 -o /tmp/easyskill-doctor-hb.json -w '%{http_code}' -X POST "${SRV%/}/api/agent/heartbeat" \
        -H 'Content-Type: application/json' -H "X-Agent-Key: $KEY" -d "$BODY" 2>/dev/null)"
  if [[ "$KC" == "200" ]]; then
    pass "heartbeat with agentKey -> 200 $(cat /tmp/easyskill-doctor-hb.json 2>/dev/null)"
    KEY_OK=1
  elif [[ "$KC" == "401" ]]; then
    fail "heartbeat with agentKey -> 401 (key does not match the server)"
  else
    fail "heartbeat -> ${KC:-no response}"
  fi
else
  fail "no agentKey in config.json"
fi

section "5. launchd services"
if [[ -f "$DAEMON" ]]; then pass "supervisor plist installed"; else fail "supervisor plist missing ($DAEMON)"; fi
if launchctl print "system/$SUP_LABEL" >/tmp/easyskill-sup.txt 2>/dev/null; then
  pass "supervisor loaded"
  info "$(grep -E 'state =|pid =|last exit code' /tmp/easyskill-sup.txt | tr '\n' ' ')"
  SUP_OK=1
else
  fail "supervisor NOT loaded - run: sudo launchctl bootstrap system $DAEMON"
fi

USER_PLIST="$RHOME/Library/LaunchAgents/$AGENT_LABEL.plist"
if [[ -f "$USER_PLIST" ]]; then pass "user LaunchAgent plist present"; else fail "user LaunchAgent plist missing ($USER_PLIST)"; fi
if launchctl print "gui/$RUID/$AGENT_LABEL" >/tmp/easyskill-agent.txt 2>/dev/null; then
  pass "agent loaded in gui/$RUID"
  info "$(grep -E 'state =|pid =|last exit code' /tmp/easyskill-agent.txt | tr '\n' ' ')"
  AGENT_OK=1
else
  warn "agent NOT loaded in gui/$RUID - log in as $RUSER on the console, or: launchctl bootstrap gui/$RUID \"$USER_PLIST\""
fi

section "6. Processes"
pgrep -fl 'supervisor-macos.js' 2>/dev/null | sed 's/^/  /' || echo "  (no supervisor process)"
pgrep -fl "$DEST/monitor.js" 2>/dev/null | sed 's/^/  /' || echo "  (no agent process)"

section "7. Logs (last 25 lines each)"
for f in "$DEST/state/supervisor.log" "$DEST/state"/agent-*.log "$DEST/state/agent-stderr.log" "$DEST/state/agent-stdout.log"; do
  [[ -f "$f" ]] || continue
  echo "--- $f"
  tail -25 "$f" | sed 's/^/  /'
done

for log in "$DEST/state"/agent-*.log; do
  [[ -f "$log" ]] || continue
  if grep -q 'Error starting .* monitor' "$log" 2>/dev/null; then
    warn "a monitor failed to start: $(grep -m1 'Error starting' "$log")"
  fi
  if grep -q 'Uncaught exception' "$log" 2>/dev/null; then
    warn "the agent logged a crash: $(grep -m1 'Uncaught exception' "$log" | cut -c1-140)"
  fi
done

section "Verdict"
if [[ "$NODE_OK$FILES_OK$CFG_OK$SRV_OK$KEY_OK" == "11111" && "$SUP_OK" == "1" && "$AGENT_OK" == "1" ]]; then
  echo "  Agent looks healthy. If the dashboard is still empty, check that the"
  echo "  MAC's machine name matches a machine in the dropdown, and that Events"
  echo "  shows permission events (Screen Recording / Accessibility / Automation)."
  exit 0
fi
echo "  Fix the FAIL lines above, in this order:"
[[ "$NODE_OK" != "1" ]]   && echo "   - install Node:  brew install node   (then re-run install.sh)"
[[ "$FILES_OK" != "1" ]]  && echo "   - re-run:  sudo ./install.sh --server ... --key ..."
[[ "$CFG_OK" != "1" ]]    && echo "   - config.json broken/invalid - re-run install.sh with --server/--key"
[[ "$SRV_OK" != "1" ]]    && echo "   - Mac cannot reach the server - check network/proxy/firewall"
[[ "$KEY_OK" != "1" ]]    && echo "   - agent key rejected - copy agentKey from the working Windows agent config"
[[ "$SUP_OK" != "1" ]]    && echo "   - sudo launchctl bootstrap system $DAEMON"
[[ "$AGENT_OK" != "1" ]]  && echo "   - agent not in the GUI session - run install.sh from Terminal.app while logged in as $RUSER"
echo
echo "  Then re-run this doctor."
exit 1
