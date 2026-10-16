#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
[[ $# == 1 ]] || { echo 'Usage: update.sh /path/to/reviewed/checkout' >&2; exit 1; }
source_dir=$(cd "$1" && pwd)
[[ -f $source_dir/package-lock.json ]] || { echo 'A reviewed package-lock.json is required.' >&2; exit 1; }
if grep -q '=REPLACE' /etc/ai-workspace/app.env; then echo 'Configure GitHub credentials first.' >&2; exit 1; fi
release_id=$(date -u +%Y%m%dT%H%M%SZ)
release="/opt/ai-workspace/releases/$release_id"
mkdir "$release"
tar -C "$source_dir" --exclude=.git --exclude=node_modules --exclude=.env --exclude='.env.*' --exclude=.local --exclude=data --exclude=executions --exclude=repositories --exclude=dist -cf - . | tar -C "$release" -xf -
chown -R workspace:workspace "$release"
runuser -u workspace -- sh -c 'cd "$1" && npm ci && npm run build && npm test' sh "$release"
chown -R root:root "$release"
codex_version=$(npm view @openai/codex version)
claude_version=$(npm view @anthropic-ai/claude-code version)
docker build --pull -f "$release/deploy/agent.Dockerfile" --build-arg "CODEX_VERSION=$codex_version" --build-arg "CLAUDE_VERSION=$claude_version" --build-arg "AGENT_REVISION=$(sha256sum "$release/deploy/agent.Dockerfile" | cut -c1-12)" -t "workspace-agent:$release_id" "$release/deploy"
if [[ -L /opt/ai-workspace/current ]]; then
    "$source_dir/deploy/backup.sh" "/var/backups/ai-workspace/pre-update-$release_id.tar.gz"
    readlink /opt/ai-workspace/current > /opt/ai-workspace/previous-release
fi
docker tag "workspace-agent:$release_id" workspace-agent:local
# Services use only workspace-agent:local. Release tags would keep every earlier
# image; once untagged, the worker prunes images no container uses.
docker image ls --format '{{.Tag}}' workspace-agent | { grep -E '^[0-9]{8}T[0-9]{6}Z$' || true; } | while read -r tag; do
    docker image rm "workspace-agent:$tag" >/dev/null || true
done
ln -s "$release" /opt/ai-workspace/current.next
mv -Tf /opt/ai-workspace/current.next /opt/ai-workspace/current
install -m 0644 "$release/deploy/ai-workspace.service" /etc/systemd/system/
install -m 0644 "$release/deploy/ai-workspace-worker.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable ai-workspace ai-workspace-worker caddy
systemctl stop ai-workspace-worker
systemctl restart ai-workspace
healthy=false
for attempt in $(seq 1 30); do
    if curl --fail --silent http://127.0.0.1:3000/api/health >/dev/null; then healthy=true; break; fi
    sleep 1
done
if [[ $healthy != true ]]; then
    systemctl stop ai-workspace
    echo 'Health check failed. Worker remains stopped. Restore the pre-update backup and previous release using rollback.sh.' >&2
    exit 1
fi
systemctl restart caddy ai-workspace-worker
echo "Running release $release_id. Review journalctl -u ai-workspace -u ai-workspace-worker."
