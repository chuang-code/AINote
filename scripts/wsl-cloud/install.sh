#!/bin/bash
set -eu
umask 077
cd "$(dirname "$0")/../.."
node --check docs/1-AI-Code/skills/mobile-adb-e2e/scripts/mock-baishou-cloud.mjs
dir="$HOME/.local/share/ainote-test-cloud"
mkdir -p "$dir" "$HOME/.config/systemd/user"
install -m 600 docs/1-AI-Code/skills/mobile-adb-e2e/scripts/mock-baishou-cloud.mjs "$dir/server.mjs"
cat > "$HOME/.config/systemd/user/ainote-test-cloud.service" <<'UNIT'
[Unit]
Description=AINote loopback test cloud
[Service]
WorkingDirectory=%h/.local/share/ainote-test-cloud
Environment=MOCK_CLOUD_STATE=state.bin
ExecStart=/usr/bin/node server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=yes
UMask=0077
[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable ainote-test-cloud
systemctl --user restart ainote-test-cloud
sleep 1
systemctl --user is-active ainote-test-cloud
curl -fsS http://127.0.0.1:3199/health
