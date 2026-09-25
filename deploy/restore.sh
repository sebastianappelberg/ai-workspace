#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && $# == 2 && $2 == --replace-data ]] || { echo 'Usage (root): restore.sh /backup.tar.gz --replace-data' >&2; exit 1; }
backup_path=$(realpath "$1")
[[ -f $backup_path && -f $backup_path.sha256 ]] || { echo 'Backup and checksum required.' >&2; exit 1; }
expected=$(awk 'NR == 1 {print $1}' "$backup_path.sha256")
actual=$(sha256sum "$backup_path" | awk '{print $1}')
[[ $expected == "$actual" ]] || { echo 'Backup checksum mismatch.' >&2; exit 1; }
script_dir=$(cd "$(dirname "$0")" && pwd)
# Reject a release that predates operations removal before changing installed data.
current_entry=$(tar -tvzf "$backup_path" opt/ai-workspace/current) || { echo 'Backup lacks an active release.' >&2; exit 1; }
current_target=${current_entry##* -> }
if [[ ! $current_target =~ ^/opt/ai-workspace/releases/([a-zA-Z0-9_-]+)$ ]]; then
    echo 'Backup has an incompatible active release.' >&2
    exit 1
fi
release_id=${BASH_REMATCH[1]}
if ! tar -tzf "$backup_path" | awk -v expected="opt/ai-workspace/releases/$release_id/server/cleanup-monitoring.ts" '$0 == expected { found=1 } END { exit !found }'; then
    echo 'Pre-removal backup is incompatible with this release.' >&2
    exit 1
fi
"$script_dir/checkpoint.sh"
# Only restore trusted backups created by backup.sh. Never extract arbitrary archives as root.
restore_stamp=$(date -u +%Y%m%dT%H%M%SZ)
for path in /etc/ai-workspace /etc/caddy /var/lib/ai-workspace /var/lib/workspace-executions /var/lib/workspace-worker /var/lib/workspace-repositories /var/lib/caddy /opt/ai-workspace; do
    if [[ -e $path ]]; then mv "$path" "$path.before-restore-$restore_stamp"; fi
done
tar --acls --xattrs --numeric-owner -C / -xzf "$backup_path"
[[ -f /opt/ai-workspace/current/server/cleanup-monitoring.ts ]] || { echo 'Restored current release predates operations removal; services remain stopped.' >&2; exit 1; }
chown -R workspace:workspace /var/lib/ai-workspace
chown -R workspace-worker:workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions /var/lib/workspace-repositories
chown -R caddy:caddy /var/lib/caddy
db_result=$(sqlite3 /var/lib/ai-workspace/workspace.sqlite 'PRAGMA integrity_check;')
[[ $db_result == ok ]] || { echo 'Database integrity check failed; services remain stopped.' >&2; exit 1; }
legacy_count=$(sqlite3 /var/lib/ai-workspace/workspace.sqlite "SELECT count(*) FROM records WHERE kind IN ('monitors','observations','gaps') OR (kind='attention' AND json_extract(data,'$.kind')='incident') OR (kind='meta' AND id LIKE 'monitoring:%') OR (kind IN ('workItems','conversations') AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(data,'$.sources')='array' THEN json_extract(data,'$.sources') ELSE '[]' END) AS source WHERE json_extract(source.value,'$.kind')='monitor')) OR (((kind='workItems' AND instr(json_extract(data,'$.description'),'Evidence at capture:')>0 AND instr(json_extract(data,'$.description'),'Observed status:')>0) OR (kind IN ('workItems','conversations') AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(data,'$.sources')='array' THEN json_extract(data,'$.sources') ELSE '[]' END) AS source WHERE json_extract(source.value,'$.kind')='attention' AND instr(json_extract(source.value,'$.evidence'),char(10)||'Monitor ')>0 AND instr(json_extract(source.value,'$.evidence'),char(10)||'Observed status:')>0))) AND NOT EXISTS (SELECT 1 FROM records WHERE kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')='complete')) OR (kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')!='complete');")
[[ $legacy_count == 0 ]] || { echo 'Backup contains legacy or incomplete operations cleanup; services remain stopped.' >&2; exit 1; }
docker build -f /opt/ai-workspace/current/deploy/agent.Dockerfile -t workspace-agent:local /opt/ai-workspace/current/deploy
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace.service /etc/systemd/system/
install -m 0644 /opt/ai-workspace/current/deploy/ai-workspace-worker.service /etc/systemd/system/
systemctl daemon-reload
echo 'Restored; services remain stopped. Follow the restoration rehearsal checklist before starting the worker.'
