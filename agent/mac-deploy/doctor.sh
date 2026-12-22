#!/bin/sh
# Diagnose why the Mac agent does not appear on the dashboard.
#
# Run on the MacBook, in the folder that holds the agent binary:
#   chmod +x doctor.sh
#   ./doctor.sh                       # dashboard name = this Mac's hostname
#   ./doctor.sh --name "My MacBook"   # same name you used before
#
# Prints one section per layer (arch, Gatekeeper, network, agent key, agent
# startup) and a verdict at the end. Nothing is installed or changed except
# removing the quarantine flag and ad-hoc signing the binary, which macOS
# requires before an off-Mac built binary can run.
set -u

SERVER="http://3.111.38.240"
KEY="6138abd7e31445f9e92c04a55087517fc1869699d2128b04b78cd18381506545"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
AGENT_DIR="$HOME/Library/Application Support/.easyskill-agent"
LOG="$AGENT_DIR/agent.log"
NAME=""
OUT="/tmp/easyskill-doctor.out"
VERDICT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --name|-n) NAME="$2"; shift 2 ;;
    --name=*) NAME="${1#*=}"; shift ;;
    *) shift ;;
  esac
done
[ -n "$NAME" ] || NAME="$(hostname)"

echo "==> system"
sw_vers 2>/dev/null
echo "uname -m: $(uname -m)"
echo "dashboard name that will be used: $NAME"
echo

echo "==> binary"
ARCH="$(uname -m)"
BIN=""
for c in "$SCRIPT_DIR/mac-easyskill-agent-$ARCH" "$SCRIPT_DIR/mac-easyskill-agent-x64" \
         "$SCRIPT_DIR/mac-easyskill-agent-arm64" "$AGENT_DIR/mac-easyskill-agent"; do
  if [ -f "$c" ] && [ -x "$c" ]; then BIN="$c"; break; fi
done
if [ -z "$BIN" ]; then
  for c in "$SCRIPT_DIR"/mac-easyskill-agent* "$AGENT_DIR/mac-easyskill-agent"; do
    if [ -f "$c" ]; then BIN="$c"; break; fi
  done
fi
if [ -z "$BIN" ]; then
  echo "FAIL: no agent binary found in $SCRIPT_DIR"
  echo "      put mac-easyskill-agent-arm64 (Apple Silicon) or -x64 (Intel) here"
  exit 1
fi
echo "found: $BIN"
chmod +x "$BIN" 2>/dev/null
file "$BIN" 2>/dev/null | sed 's/^/  /'

case "$(file -b "$BIN" 2>/dev/null)" in
  *arm64*)
    if [ "$ARCH" != "arm64" ]; then
      echo "  note: this is an Apple Silicon binary on a $ARCH shell"
    fi
    ;;
  *x86_64*)
    if [ "$ARCH" = "arm64" ]; then
      VERDICT="$VERDICT
- WRONG BINARY: this Mac is Apple Silicon but the binary is x86_64."
      if arch -x86_64 /usr/bin/true 2>/dev/null; then
        echo "  Rosetta 2 is installed, so the x86_64 binary can still run"
      else
        echo "  FAIL: Rosetta 2 is NOT installed, so an x86_64 binary cannot run here"
        VERDICT="$VERDICT Rosetta is not installed, so it dies with 'Bad CPU type in executable'.
  Use mac-easyskill-agent-arm64 instead (it runs natively, no Rosetta needed)."
      fi
    fi
    ;;
esac

if xattr "$BIN" 2>/dev/null | grep -q com.apple.quarantine; then
  echo "  quarantine flag present - removing it"
  xattr -d com.apple.quarantine "$BIN" 2>/dev/null || true
fi
SIG="$(codesign -dv "$BIN" 2>&1 | head -n 3 | tr '\n' ' ')"
case "$SIG" in
  *"code object is not signed"*|*"not signed at all"*|"")
    echo "  not signed - ad-hoc signing now"
    if codesign --force --sign - "$BIN" 2>&1 | sed 's/^/  /'; then :; fi
    ;;
  *) echo "  signature: $SIG" ;;
esac
if codesign --verify "$BIN" >/dev/null 2>&1; then
  echo "  signature verifies OK"
else
  echo "  warning: signature does not verify (macOS may kill the process on launch)"
  VERDICT="$VERDICT
- The binary signature is invalid, so macOS kills it instantly. Re-sign with:
    codesign --force --sign - \"$BIN\""
fi
echo

echo "==> network reachability"
CODE="$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "$SERVER/" 2>/tmp/easyskill-doctor.curlerr)"
if [ "$CODE" = "200" ]; then
  echo "  dashboard reachable: HTTP $CODE"
else
  echo "  FAIL: dashboard not reachable (HTTP ${CODE:-none})"
  sed 's/^/  curl: /' /tmp/easyskill-doctor.curlerr
  VERDICT="$VERDICT
- This Mac cannot reach $SERVER at all (network, firewall, VPN or the server itself).
  Until this succeeds the agent cannot connect."
fi
echo

echo "==> agent heartbeat (the exact request the agent sends)"
HB="$(printf '{"machine_name":"%s","hostname":"%s","agent_version":"doctor","platform":"darwin"}' "$NAME" "$(hostname)")"
CODE="$(curl -sS -m 20 -o /tmp/easyskill-doctor.hb -w '%{http_code}' \
  -X POST "$SERVER/api/agent/heartbeat" \
  -H "X-Agent-Key: $KEY" -H 'Content-Type: application/json' \
  -d "$HB" 2>/tmp/easyskill-doctor.curlerr)"
BODY="$(cat /tmp/easyskill-doctor.hb 2>/dev/null)"
echo "  HTTP $CODE  $BODY"
case "$CODE" in
  200) echo "  OK: server accepted the agent key and recorded machine '$NAME'" ;;
  401|403) VERDICT="$VERDICT
- The agent key was rejected (HTTP $CODE). The key in the binary does not match this server." ;;
  *) VERDICT="$VERDICT
- Heartbeat failed with HTTP $CODE: $BODY" ;;
esac
echo

echo "==> running the agent for 20s"
rm -f "$OUT"
( "$BIN" --name "$NAME" >"$OUT" 2>&1 & echo $! >/tmp/easyskill-doctor.pid )
sleep 20
PID="$(cat /tmp/easyskill-doctor.pid 2>/dev/null)"
if kill -0 "$PID" 2>/dev/null; then
  echo "  agent is alive (pid $PID)"
  kill "$PID" 2>/dev/null
  sleep 1
else
  echo "  FAIL: the agent exited within 20s"
  VERDICT="$VERDICT
- The agent process dies immediately. Output:
$(tail -n 6 "$OUT" | sed 's/^/    /')"
fi
echo "  first output:"
sed -n '1,12p' "$OUT" 2>/dev/null | sed 's/^/    /'
echo

echo "==> log ($LOG)"
if [ -f "$LOG" ]; then
  STARTED="$(grep -o 'Starting macOS agent v[0-9.]*' "$LOG" | tail -n 1)"
  [ -n "$STARTED" ] && echo "    last start: $STARTED"
  tail -n 15 "$LOG" | sed 's/^/    /'
  if grep -q "Heartbeat failed" "$LOG"; then
    echo "    last heartbeat error: $(grep 'Heartbeat failed' "$LOG" | tail -n 1)"
    VERDICT="$VERDICT
- The agent cannot reach the API (see 'Heartbeat failed' above). Builds before
  v2.2.2 requested '//api/...' and got HTTP 404, so nothing ever arrived."
  fi
else
  echo "    (no log file yet)"
fi
if [ -f "$AGENT_DIR/state/outbox.json" ]; then
  echo "    unsent events in outbox: $(wc -c <"$AGENT_DIR/state/outbox.json" | tr -d ' ') bytes"
fi
echo

echo "==> verdict"
if [ -z "$VERDICT" ]; then
  echo "  All layers passed: the machine '$NAME' should now appear in the dashboard"
  echo "  machine dropdown with a green dot, for the next 5 minutes."
  echo "  Sign in at $SERVER/ and pick it in the machine selector."
else
  printf '%s\n' "$VERDICT"
fi
