#!/usr/bin/env bash
# Deploy Employee Monitor server on Ubuntu/Debian AWS EC2
# Target: http://3.111.38.240/
set -euo pipefail

APP_DIR=/opt/employee-monitor
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "==> Installing system packages"
sudo apt-get update -y
sudo apt-get install -y python3 python3-venv python3-pip nginx

echo "==> Creating app directory"
sudo mkdir -p "$APP_DIR/data/recordings"
sudo cp -r "$REPO_DIR"/{app.py,requirements.txt,static} "$APP_DIR/"

echo "==> Python venv"
if [ ! -d "$APP_DIR/venv" ]; then
  sudo python3 -m venv "$APP_DIR/venv"
fi
sudo "$APP_DIR/venv/bin/pip" install --upgrade pip
sudo "$APP_DIR/venv/bin/pip" install -r "$APP_DIR/requirements.txt"

echo "==> systemd unit"
sudo tee /etc/systemd/system/employee-monitor.service > /dev/null <<'EOF'
[Unit]
Description=Employee Activity Monitor API
After=network.target

[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=/opt/employee-monitor
Environment=EM_DB=/opt/employee-monitor/data/monitor.db
Environment=EM_RECORDINGS=/opt/employee-monitor/data/recordings
Environment=EM_PORT=8000
Environment=EM_ADMIN_PASSWORD=CHANGE_ME_NOW
ExecStart=/opt/employee-monitor/venv/bin/uvicorn app:app --host 127.0.0.1 --port 8000
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable employee-monitor

echo "==> nginx site"
sudo tee /etc/nginx/sites-available/employee-monitor > /dev/null <<'EOF'
server {
    listen 80 default_server;
    server_name _;

    client_max_body_size 200M;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
EOF

sudo rm -f /etc/nginx/sites-enabled/default
sudo ln -sf /etc/nginx/sites-available/employee-monitor /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx

sudo systemctl restart employee-monitor
sudo systemctl enable nginx

echo ""
echo "==> Done. Dashboard:  http://3.111.38.240/"
echo "==> IMPORTANT: edit /etc/systemd/system/employee-monitor.service"
echo "    set EM_ADMIN_PASSWORD to a strong password, then:"
echo "      sudo systemctl daemon-reload && sudo systemctl restart employee-monitor"
echo ""
echo "==> Optional TLS (recommended):"
echo "      sudo apt install certbot python3-certbot-nginx"
echo "      sudo certbot --nginx -d your.domain.com"
