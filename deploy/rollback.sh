#!/usr/bin/env bash
set -euo pipefail
# Whole-host recovery from a deploy/backup.sh backup: replaces ALL data with the backup's.
# A release that fails its health check needs none of this; update.sh rolls it back by itself.
[[ $EUID == 0 && $# == 1 ]] || { echo 'Usage (root): rollback.sh /path/to/backup.tar.gz' >&2; exit 1; }
script_dir=$(cd "$(dirname "$0")" && pwd)
"$script_dir/restore.sh" "$1" --replace-data
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace.service /etc/systemd/system/
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace-worker.service /etc/systemd/system/
if [[ -f /opt/ai-workspace/current/deploy/ai-workspace-runner.service ]]; then install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace-runner.service /etc/systemd/system/; fi
systemctl daemon-reload
systemctl start ai-workspace
echo 'The backup and its release are restored. Verify locally, then start caddy, ai-workspace-worker and ai-workspace-runner.'
