#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && $# == 2 && $2 == --replace-data ]] || { echo 'Usage (root): restore.sh /backup.tar.gz --replace-data' >&2; exit 1; }
backup_path=$(realpath "$1")
[[ -f $backup_path && -f $backup_path.sha256 ]] || { echo 'Backup and checksum required.' >&2; exit 1; }
expected=$(awk 'NR == 1 {print $1}' "$backup_path.sha256")
actual=$(sha256sum "$backup_path" | awk '{print $1}')
[[ $expected == "$actual" ]] || { echo 'Backup checksum mismatch.' >&2; exit 1; }
script_dir=$(cd "$(dirname "$0")" && pwd)
# Read now: this script's own directory is among those moved aside below.
# shellcheck source=deploy/lib.sh
source "$script_dir/lib.sh"
"$script_dir/checkpoint.sh"
# Only restore trusted backups created by backup.sh. Never extract arbitrary archives as root.
restore_stamp=$(date -u +%Y%m%dT%H%M%SZ)
for path in /etc/ai-workspace /etc/caddy /var/lib/ai-workspace /var/lib/workspace-executions /var/lib/workspace-worker /var/lib/workspace-runner /var/lib/workspace-repositories /var/lib/caddy /opt/ai-workspace; do
    if [[ -e $path ]]; then mv "$path" "$path.before-restore-$restore_stamp"; fi
done
# Restore the trusted manifest first and recreate its managed volume registrations.
tar --acls --xattrs --numeric-owner -C / -xzf "$backup_path" var/lib/ai-workspace/backing-volumes.json
mapfile -t containers < <(docker ps -aq --filter 'name=^/workbench-')
if (( ${#containers[@]} )); then docker rm "${containers[@]}"; fi
# With their labels, which say whose they are (deploy/uninstall.sh).
volume_list=$(python3 - /var/lib/ai-workspace/backing-volumes.json <<'PYVOL'
import json, re, sys
for volume in json.load(open(sys.argv[1])):
    name=volume['Name']
    if not re.fullmatch(r'workbench-[A-Za-z0-9-]+',name): raise SystemExit('Invalid managed volume name')
    labels=[f'--label={key}={value}' for key, value in (volume.get('Labels') or {}).items()]
    print('\x1f'.join([name, *labels]).replace('\n', ' '))
PYVOL
)
while IFS=$'\x1f' read -r -a volume; do
    (( ${#volume[@]} )) || continue
    docker volume rm "${volume[0]}" 2>/dev/null || true
    docker volume create "${volume[@]:1}" "${volume[0]}" >/dev/null
done <<< "$volume_list"
tar --acls --xattrs --numeric-owner -C / -xzf "$backup_path"
chown -R workspace:workspace /var/lib/ai-workspace
chown -R workspace-worker:workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions /var/lib/workspace-repositories
chown -R caddy:caddy /var/lib/caddy
if [[ -d /var/lib/workspace-runner ]] && id workspace-runner >/dev/null 2>&1; then chown -R workspace-runner:workspace-runner /var/lib/workspace-runner; fi
db_result=$(sqlite3 /var/lib/ai-workspace/workbench/workbench.sqlite 'PRAGMA integrity_check;')
[[ $db_result == ok ]] || { echo 'Database integrity check failed; services remain stopped.' >&2; exit 1; }
docker build -f /opt/ai-workspace/current/deploy/agent.Dockerfile -t workspace-agent:local /opt/ai-workspace/current/deploy
# The Node.js and gh the release pins. They are in the backup, unless it is from
# before the workbench had its own.
# shellcheck source=deploy/versions.env
source /opt/ai-workspace/current/deploy/versions.env
install_node "$NODE_VERSION"
install_gh "$GH_VERSION"
release=/opt/ai-workspace/current/deploy
install_units "$release/ai-workspace.service" "$release/ai-workspace-worker.service"
if [[ -f $release/ai-workspace-runner.service ]]; then install_units "$release/ai-workspace-runner.service"; fi
systemctl daemon-reload
echo 'Restored; services remain stopped. Follow the restoration rehearsal checklist before starting the worker.'
