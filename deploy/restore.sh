#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && $# == 2 && $2 == --replace-data ]] || { echo 'Usage (root): restore.sh /backup.tar.gz --replace-data' >&2; exit 1; }
backup_path=$(realpath "$1")
[[ -f $backup_path && -f $backup_path.sha256 ]] || { echo 'Backup and checksum required.' >&2; exit 1; }
expected=$(awk 'NR == 1 {print $1}' "$backup_path.sha256")
actual=$(sha256sum "$backup_path" | awk '{print $1}')
[[ $expected == "$actual" ]] || { echo 'Backup checksum mismatch.' >&2; exit 1; }
script_dir=$(cd "$(dirname "$0")" && pwd)
"$script_dir/checkpoint.sh"
# Only restore trusted backups created by backup.sh. Never extract arbitrary archives as root.
restore_stamp=$(date -u +%Y%m%dT%H%M%SZ)
for path in /etc/ai-workspace /etc/caddy /var/lib/ai-workspace /var/lib/workspace-executions /var/lib/workspace-worker /var/lib/workspace-repositories /var/lib/caddy /opt/ai-workspace; do
    if [[ -e $path ]]; then mv "$path" "$path.before-restore-$restore_stamp"; fi
done
tar --acls --xattrs --numeric-owner -C / -xzf "$backup_path"
chown -R workspace:workspace /var/lib/ai-workspace
chown -R workspace-worker:workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions /var/lib/workspace-repositories
chown -R caddy:caddy /var/lib/caddy
db_result=$(sqlite3 /var/lib/ai-workspace/workspace.sqlite 'PRAGMA integrity_check;')
[[ $db_result == ok ]] || { echo 'Database integrity check failed; services remain stopped.' >&2; exit 1; }
docker build -f /opt/ai-workspace/current/deploy/agent.Dockerfile -t workspace-agent:local /opt/ai-workspace/current/deploy
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace.service /etc/systemd/system/
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace-worker.service /etc/systemd/system/
systemctl daemon-reload
echo 'Restored; services remain stopped. Follow the restoration rehearsal checklist before starting the worker.'
