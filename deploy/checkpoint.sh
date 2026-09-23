#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
systemctl stop ai-workspace-worker
# Docker containers are owned by the daemon, so stopping the service alone is insufficient.
mapfile -t containers < <(docker ps --filter 'name=^/workspace-run-' --format '{{.ID}}')
if (( ${#containers[@]} )); then docker stop --time 45 "${containers[@]}"; fi
systemctl stop ai-workspace
systemctl stop caddy
echo 'Worker, execution containers, and application stopped. Durable state remains on disk.'
