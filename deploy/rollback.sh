#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && $# == 1 ]] || { echo 'Usage (root): rollback.sh /path/to/pre-update-backup.tar.gz' >&2; exit 1; }
script_dir=$(cd "$(dirname "$0")" && pwd)
"$script_dir/restore.sh" "$1" --replace-data
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace.service /etc/systemd/system/
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace-worker.service /etc/systemd/system/
systemctl daemon-reload
systemctl start ai-workspace
echo 'Compatible cleaned release and database restored. Verify locally, then start caddy and ai-workspace-worker.'
