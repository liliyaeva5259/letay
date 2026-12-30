#!/bin/bash
# Установка сервера «Летай» на чистый Ubuntu 24.04. Запуск от root:
#   curl -fsSL https://raw.githubusercontent.com/liliyaeva5259/letay/main/server/install.sh | bash
# Повторный запуск обновляет программу и не трогает данные (/opt/letay/data).
set -euo pipefail
BASE="${BASE:-https://raw.githubusercontent.com/liliyaeva5259/letay/main/server}"
DIR=/opt/letay
echo "== Летай: установка =="

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q nodejs caddy ufw curl unattended-upgrades >/dev/null
echo "Node $(node -v)"

id letay >/dev/null 2>&1 || useradd --system --home "$DIR" --shell /usr/sbin/nologin letay
mkdir -p "$DIR/public" "$DIR/data"
for f in server.js public/index.html public/app.html public/client.html public/setup.html public/manifest.webmanifest public/icon.svg; do
  curl -fsSL "$BASE/$f?$(date +%s)" -o "$DIR/$f.new" && mv "$DIR/$f.new" "$DIR/$f"
done
chown -R letay:letay "$DIR"; chmod 700 "$DIR/data"

cat > /etc/systemd/system/letay.service <<EOF
[Unit]
Description=Letay app
After=network-online.target
[Service]
User=letay
WorkingDirectory=$DIR
ExecStart=/usr/bin/node $DIR/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DIR/data
PrivateTmp=true
[Install]
WantedBy=multi-user.target
EOF

IP=$(curl -fsS4 https://api.ipify.org || hostname -I | awk '{print $1}')
HOST="${HOST:-$(echo "$IP" | tr . -).sslip.io}"
cat > /etc/caddy/Caddyfile <<EOF
$HOST, partner.letay-fitness.ru, client.letay-fitness.ru {
  encode gzip
  header Strict-Transport-Security "max-age=31536000"
  reverse_proxy 127.0.0.1:3000
}
EOF

ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null

systemctl daemon-reload
systemctl enable --now letay >/dev/null 2>&1; systemctl restart letay
systemctl enable caddy >/dev/null 2>&1; systemctl restart caddy
sleep 3

echo
echo "=============================================="
echo " Адрес приложения:  https://$HOST"
if [ -f "$DIR/data/setup_code" ]; then
  echo " Страница настройки: https://$HOST/setup"
  echo " Код настройки:      $(cat $DIR/data/setup_code)"
else
  echo " Сервер уже настроен — данные сохранены."
fi
echo " Статус программы:   $(systemctl is-active letay)"
echo "=============================================="
