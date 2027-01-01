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
