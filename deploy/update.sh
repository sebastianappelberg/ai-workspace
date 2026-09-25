#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
[[ $# == 1 ]] || { echo 'Usage: update.sh /path/to/reviewed/checkout' >&2; exit 1; }
source_dir=$(cd "$1" && pwd)
[[ -f $source_dir/package-lock.json ]] || { echo 'A reviewed package-lock.json is required.' >&2; exit 1; }
if grep -q '=REPLACE' /etc/ai-workspace/app.env; then echo 'Configure GitHub credentials first.' >&2; exit 1; fi
if [[ -f /var/lib/ai-workspace/workspace.sqlite ]] && [[ $(sqlite3 /var/lib/ai-workspace/workspace.sqlite "SELECT count(*) FROM records WHERE kind IN ('monitors','observations','gaps') OR (kind='attention' AND json_extract(data,'$.kind')='incident') OR (kind='meta' AND id LIKE 'monitoring:%') OR (kind IN ('workItems','conversations') AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(data,'$.sources')='array' THEN json_extract(data,'$.sources') ELSE '[]' END) AS source WHERE json_extract(source.value,'$.kind')='monitor')) OR (((kind='workItems' AND instr(json_extract(data,'$.description'),'Evidence at capture:')>0 AND instr(json_extract(data,'$.description'),'Observed status:')>0) OR (kind IN ('workItems','conversations') AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(data,'$.sources')='array' THEN json_extract(data,'$.sources') ELSE '[]' END) AS source WHERE json_extract(source.value,'$.kind')='attention' AND instr(json_extract(source.value,'$.evidence'),char(10)||'Monitor ')>0 AND instr(json_extract(source.value,'$.evidence'),char(10)||'Observed status:')>0))) AND NOT EXISTS (SELECT 1 FROM records WHERE kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')='complete')) OR (kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')!='complete');") != 0 ]]; then
    echo 'Operations cleanup is required before update; no pre-update backup of legacy data will be created.' >&2
    exit 1
fi
release_id=$(date -u +%Y%m%dT%H%M%SZ)
release="/opt/ai-workspace/releases/$release_id"
mkdir "$release"
tar -C "$source_dir" --exclude=.git --exclude=node_modules --exclude=.env --exclude='.env.*' --exclude=.local --exclude=data --exclude=executions --exclude=repositories --exclude=dist -cf - . | tar -C "$release" -xf -
chown -R workspace:workspace "$release"
runuser -u workspace -- sh -c 'cd "$1" && npm ci && npm run build && npm test' sh "$release"
chown -R root:root "$release"
codex_version=$(npm view @openai/codex version)
claude_version=$(npm view @anthropic-ai/claude-code version)
migrating=false
docker build --pull -f "$release/deploy/agent.Dockerfile" --build-arg "CODEX_VERSION=$codex_version" --build-arg "CLAUDE_VERSION=$claude_version" --build-arg "AGENT_REVISION=$(sha256sum "$release/deploy/agent.Dockerfile" | cut -c1-12)" -t "workspace-agent:$release_id" "$release/deploy"
if [[ -L /opt/ai-workspace/current ]]; then
    if [[ -f /opt/ai-workspace/current/server/cleanup-monitoring.ts ]]; then
        "$source_dir/deploy/backup.sh" "/var/backups/ai-workspace/pre-update-$release_id.tar.gz"
        readlink /opt/ai-workspace/current > /opt/ai-workspace/previous-release
    else
        # A backup with the old active release cannot be a recovery point after cleanup.
        "$source_dir/deploy/checkpoint.sh"
        migrating=true
    fi
fi
docker tag "workspace-agent:$release_id" workspace-agent:local
ln -s "$release" /opt/ai-workspace/current.next
mv -Tf /opt/ai-workspace/current.next /opt/ai-workspace/current
if [[ $migrating == true ]]; then
    # Capture cleaned data with the first compatible release before starting it.
    "$source_dir/deploy/backup.sh" "/var/backups/ai-workspace/pre-update-$release_id.tar.gz"
fi
install -m 0644 "$release/deploy/ai-workspace.service" /etc/systemd/system/
install -m 0644 "$release/deploy/ai-workspace-worker.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable ai-workspace ai-workspace-worker caddy
systemctl restart ai-workspace
healthy=false
for attempt in $(seq 1 30); do
    if curl --fail --silent http://127.0.0.1:3000/api/health >/dev/null; then healthy=true; break; fi
    sleep 1
done
if [[ $healthy != true ]]; then
    systemctl stop ai-workspace
    echo 'Health check failed. Worker remains stopped. Recover only with a compatible cleaned backup and release; pre-removal rollback is unsupported.' >&2
    exit 1
fi
systemctl restart caddy ai-workspace-worker
echo "Running release $release_id. Review journalctl -u ai-workspace -u ai-workspace-worker."
