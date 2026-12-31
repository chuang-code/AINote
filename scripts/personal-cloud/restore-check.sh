#!/bin/bash
set -euo pipefail
umask 077
cd "$HOME/.local/share/ainote-cloud"
latest=$(find backups -type f -name '*.sqlite' | sort | tail -1)
test -n "$latest"
tmp=$(mktemp -d)
trap 'rm -f -- "$tmp/cloud.sqlite" "$tmp/cloud.sqlite-shm" "$tmp/cloud.sqlite-wal"; rmdir -- "$tmp"' EXIT
cp "$latest" "$tmp/cloud.sqlite"
PORT=3118 AINOTE_DATA="$tmp" timeout 90 node "$HOME/.local/lib/ainote-cloud/server.mjs" serve &
pid=$!
sleep 1
if ! kill -0 "$pid"; then exit 1; fi
echo 'Backup copy ready'
read -r -t 80 || true
kill "$pid" 2>/dev/null || true
wait "$pid" || true
