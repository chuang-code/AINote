#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
dest="$HOME/.local/lib/ainote-cloud"
units="$HOME/.config/systemd/user"
mkdir -p "$dest" "$units"
for f in server.mjs sync.mjs store.mjs web-server.mjs; do
  node --check "$f"
  install -m600 "$f" "$dest/$f"
done
install -d -m700 "$dest/web"
for f in index.html app.js style.css; do
  install -m600 "web/$f" "$dest/web/$f"
done
cat > "$units/ainote-cloud.service" <<'EOF'
[Unit]
Description=AINote personal sync
[Service]
ExecStart=/usr/bin/node %h/.local/lib/ainote-cloud/server.mjs serve
Environment=AINOTE_SETUP_FILE=%t/ainote-cloud-setup-code
EnvironmentFile=-%h/.config/ainote-cloud.env
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
UMask=0077
[Install]
WantedBy=default.target
EOF
cat > "$units/ainote-backup.service" <<'EOF'
[Service]
Type=oneshot
ExecStart=/usr/bin/node %h/.local/lib/ainote-cloud/server.mjs backup
EnvironmentFile=-%h/.config/ainote-cloud.env
UMask=0077
EOF
cat > "$units/ainote-backup.timer" <<'EOF'
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable ainote-cloud.service
systemctl --user enable --now ainote-backup.timer
systemctl --user restart ainote-cloud.service
sleep 1
systemctl --user is-active ainote-cloud
env_file="$HOME/.config/ainote-cloud.env"
if [[ -f "$env_file" ]] && grep -Eq '^[[:space:]]*(PORT|PUBLIC_URL)=' "$env_file"; then
  echo 'Custom PORT/PUBLIC_URL configured; check /health using the configured origin.'
else
  curl -fsS http://127.0.0.1:3100/health
fi

echo
echo '打开控制台完成首次设置或登录。默认地址 http://127.0.0.1:3100/ ，自定义部署请使用配置的地址。'
code_file="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/ainote-cloud-setup-code"
if [[ -s "$code_file" ]]; then
  echo "首次设置的初始化码保存在 $code_file"
  if [[ -t 1 ]]; then
    printf '初始化码（请勿分享） '
    cat "$code_file"
  fi
fi
