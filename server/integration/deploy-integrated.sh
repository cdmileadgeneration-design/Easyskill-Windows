#!/usr/bin/env bash
# Integrate Android monitoring into an existing "Activity Monitor" (Node) server
# WITHOUT replacing the Windows dashboard.
#
# Run ON the EC2 box (3.111.38.240) as a user with sudo.
# Idempotent: safe to re-run.
set -euo pipefail

APP_DIR=/opt/employee-monitor
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"   # .../server
STATIC_DIR="$REPO_DIR/static"
NGINX_SITE=/etc/nginx/sites-available/activity-monitor
NGINX_ENABLED=/etc/nginx/sites-enabled/activity-monitor

echo "==> 1/5 Install Python deps + app files"
sudo apt-get update -y >/dev/null
sudo apt-get install -y python3 python3-venv python3-pip >/dev/null
sudo mkdir -p "$APP_DIR/data/recordings" "$APP_DIR/static"
sudo cp "$REPO_DIR/app.py" "$APP_DIR/"
sudo cp "$REPO_DIR/requirements.txt" "$APP_DIR/"
sudo cp -r "$STATIC_DIR"/. "$APP_DIR/static/"

if [ ! -d "$APP_DIR/venv" ]; then
  sudo python3 -m venv "$APP_DIR/venv"
fi
sudo "$APP_DIR/venv/bin/pip" install -q --upgrade pip
sudo "$APP_DIR/venv/bin/pip" install -q -r "$APP_DIR/requirements.txt"

echo "==> 2/5 systemd unit (port 8001, loopback only)"
sudo tee /etc/systemd/system/employee-monitor.service > /dev/null <<'EOF'
[Unit]
Description=Employee Monitor Android API
After=network.target

[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=/opt/employee-monitor
Environment=EM_DB=/opt/employee-monitor/data/monitor.db
Environment=EM_RECORDINGS=/opt/employee-monitor/data/recordings
Environment=EM_PORT=8001
Environment=EM_ADMIN_PASSWORD=CHANGE_ME_NOW
ExecStart=/opt/employee-monitor/venv/bin/uvicorn app:app --host 127.0.0.1 --port 8001
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# Allow password override without editing unit every time
if [ -f /etc/default/employee-monitor ]; then
  set -a; . /etc/default/employee-monitor; set +a
  sudo sed -i "s/^Environment=EM_ADMIN_PASSWORD=.*/Environment=EM_ADMIN_PASSWORD=${EM_ADMIN_PASSWORD:-CHANGE_ME_NOW}/" \
    /etc/systemd/system/employee-monitor.service
fi

sudo systemctl daemon-reload
sudo systemctl enable employee-monitor
sudo systemctl restart employee-monitor

echo "==> 3/5 Detect your existing Node port + nginx site"
NODE_PORT=""
# common places the Activity Monitor node app might listen
for p in 3000 3001 4000 5000 8080 8081 8888 9000; do
  if sudo ss -ltnp 2>/dev/null | grep -q "127.0.0.1:$p\|0.0.0.0:$p\|:::$p"; then
    # only pick ports that are NOT our 8001
    if [ "$p" != "8001" ]; then
      # heuristic: first non-8001 listener that also has nginx proxying to it
      if sudo grep -rqs "127.0.0.1:$p\|localhost:$p\|:$p" /etc/nginx/sites-enabled/ 2>/dev/null; then
        NODE_PORT="$p"
        break
      fi
    fi
  fi
done

if [ -z "$NODE_PORT" ]; then
  # fall back: first proxy_pass target found in enabled nginx sites (excluding 8001)
  NODE_PORT=$(sudo grep -rhoE 'proxy_pass\s+http://127\.0\.0\.1:[0-9]+' /etc/nginx/sites-enabled/ 2>/dev/null \
    | grep -oE '[0-9]+$' | grep -v '^8001$' | head -1 || true)
fi

echo "    Detected Node backend port: ${NODE_PORT:-UNKNOWN}"

echo "==> 4/5 Patch nginx: inject /api/v1 + /android locations into existing site"
# Prefer editing the site that already has proxy_pass to Node
TARGET_SITE="$NGINX_SITE"
if [ -f "$NGINX_ENABLED" ]; then
  TARGET_SITE="$NGINX_ENABLED"
elif [ -L "$NGINX_ENABLED" ]; then
  TARGET_SITE=$(readlink -f "$NGINX_ENABLED")
else
  # use whatever site currently answers on :80
  CAND=$(sudo grep -rl 'listen.*80' /etc/nginx/sites-enabled/ 2>/dev/null | head -1 || true)
  if [ -n "$CAND" ]; then TARGET_SITE="$CAND"; fi
fi

echo "    Patching: $TARGET_SITE"
sudo cp -n "$TARGET_SITE" "${TARGET_SITE}.bak.android" 2>/dev/null || true

# Remove any previous android marker block so re-runs stay clean
sudo sed -i '/# BEGIN ANDROID-MONITOR/,/# END ANDROID-MONITOR/d' "$TARGET_SITE"

ANDROID_BLOCK=$(cat <<'NGX'
# BEGIN ANDROID-MONITOR
location /api/v1/ {
    proxy_pass http://127.0.0.1:8001;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 200M;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
location = /android { return 302 /android/; }
location /android/ {
    proxy_pass http://127.0.0.1:8001/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
location /recordings/ {
    proxy_pass http://127.0.0.1:8001;
    proxy_set_header Host $host;
    client_max_body_size 200M;
}
# END ANDROID-MONITOR
NGX
)

# Insert before the first `location /` or at end of server block
if sudo grep -q 'location /' "$TARGET_SITE"; then
  # insert before first location / line
  TMP=$(mktemp)
  sudo awk -v blk="$ANDROID_BLOCK" '
    !done && /^[[:space:]]*location[[:space:]]+\/[[:space:]]*\{/ {
      print blk; done=1
    }
    { print }
  ' "$TARGET_SITE" > "$TMP"
  sudo cp "$TMP" "$TARGET_SITE"
  rm -f "$TMP"
else
  # append before last closing brace
  sudo sed -i '$d' "$TARGET_SITE" 2>/dev/null || true
  printf '%s\n}\n' "$ANDROID_BLOCK" | sudo tee -a "$TARGET_SITE" >/dev/null
fi

# Also inject dashboard tab into static index if we can find it
INDEX=$(sudo grep -rl 'tabTimeline' /var/www /opt /home /srv 2>/dev/null | head -1 || true)
if [ -n "$INDEX" ] && [ -f "$INDEX" ]; then
  echo "==> 5/5 Inject Android tab into $INDEX"
  sudo cp -n "$INDEX" "${INDEX}.bak.android" 2>/dev/null || true
  if ! sudo grep -q 'tabAndroid' "$INDEX"; then
    sudo sed -i 's|<button id="tabSettings"|<button id="tabAndroid" onclick="switchView('"'"'android'"'"')" style="background:#333;border-color:#444;color:#ccc;">Android</button>\n                <button id="tabSettings"|' "$INDEX"
    # insert androidView panel before settingsView
    sudo sed -i 's|<div id="settingsView"|<div id="androidView" style="display:none;width:100%;height:calc(100vh - 120px);border:0;"><iframe src="/android/" style="width:100%;height:100%;border:0;background:#0b1220;"></iframe></div>\n        <div id="settingsView"|' "$INDEX"
  fi
fi

# Patch app.js switchView to know about android tab (if found next to index)
if [ -n "${INDEX:-}" ]; then
  APPJS=$(dirname "$INDEX")/app.js
  if [ -f "$APPJS" ] && ! sudo grep -q "tabAndroid" "$APPJS"; then
    sudo cp -n "$APPJS" "${APPJS}.bak.android" 2>/dev/null || true
    # add androidView hide logic after settingsView toggle
    sudo sed -i "s|document.getElementById('settingsView').classList.toggle('active', view === 'settings');|document.getElementById('settingsView').classList.toggle('active', view === 'settings');\n  const av = document.getElementById('androidView'); if (av) av.style.display = view === 'android' ? 'block' : 'none';|" "$APPJS"
    # add tab to tabs map
    sudo sed -i "s|machines: 'tabMachines', settings: 'tabSettings'|machines: 'tabMachines', settings: 'tabSettings', android: 'tabAndroid'|" "$APPJS"
  fi
fi

sudo nginx -t
sudo systemctl reload nginx

echo ""
echo "============================================================"
echo " Android integration deployed."
echo "   Agent API : http://3.111.38.240/api/v1/..."
echo "   Panel     : http://3.111.38.240/android/"
echo "   Dashboard : Android tab (if index patch applied)"
echo ""
echo " NEXT: set admin password:"
echo "   sudo sed -i 's/EM_ADMIN_PASSWORD=.*/EM_ADMIN_PASSWORD=YourStrongPass/' /etc/systemd/system/employee-monitor.service"
echo "   sudo systemctl daemon-reload && sudo systemctl restart employee-monitor"
echo "============================================================"
