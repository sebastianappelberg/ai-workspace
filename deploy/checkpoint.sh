#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
# shellcheck source=deploy/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
front=$(front_door)
own_caddy=$(managed_caddy "$front")
installation=$(installation_id /etc/ai-workspace/worker.env)
# Docker is asked before anything stops: without an answer, everything still runs.
by_owner "$installation" container ls
by_owner "$installation" volume ls
# What the worker made until it stopped, asked for once more. Docker containers are
# owned by the daemon, so stopping the service alone is insufficient. backup.sh
# copies these volumes; once the worker has stopped, nothing makes another.
listed() {
    by_owner "$installation" container ls || return 1
    containers=("${mine[@]}" "${unlabelled[@]}") other_containers=("${others[@]}")
    by_owner "$installation" volume ls || return 1
    # shellcheck disable=SC2034 # backup.sh, which sources this, copies them
    volumes=("${mine[@]}" "${unlabelled[@]}") other_volumes=("${others[@]}") unlabelled_volumes=("${unlabelled[@]}")
}
was_running=()
for unit in ai-workspace-worker ai-workspace-runner; do
    if systemctl is-active --quiet "$unit"; then was_running+=("$unit"); fi
done
systemctl stop ai-workspace-worker
systemctl stop ai-workspace-runner 2>/dev/null || true
if ! listed; then
    # Without an answer, what stopped for it starts again, and everything still runs.
    if (( ${#was_running[@]} )); then systemctl start "${was_running[@]}"; fi
    echo 'Nothing was stopped: Docker did not answer, so the worker and runner were started again.' >&2
    exit 1
fi
if (( ${#containers[@]} )); then docker stop --time 45 "${containers[@]}"; fi
if (( ${#other_containers[@]} )); then echo "Still running, as their labels say that they are another workbench's: ${other_containers[*]}"; fi
systemctl stop ai-workspace
# With --proxy external, a Caddy here is the owner's and serves other things.
[[ $own_caddy == false ]] || systemctl stop caddy
echo 'Worker, execution containers, and application stopped. Durable state remains on disk.'
