#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
# shellcheck source=deploy/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
front=$(front_door)
own_caddy=$(managed_caddy "$front")
systemctl stop ai-workspace-worker
systemctl stop ai-workspace-runner 2>/dev/null || true
# Docker containers are owned by the daemon, so stopping the service alone is insufficient.
mapfile -t containers < <(docker ps --filter 'name=^/workbench-'  --format '{{.ID}}')
if (( ${#containers[@]} )); then docker stop --time 45 "${containers[@]}"; fi
systemctl stop ai-workspace
# With --proxy external, a Caddy here is the owner's and serves other things.
[[ $own_caddy == false ]] || systemctl stop caddy
echo 'Worker, execution containers, and application stopped. Durable state remains on disk.'
