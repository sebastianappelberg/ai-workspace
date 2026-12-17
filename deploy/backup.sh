#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && $# == 1 && $1 == /* ]] || { echo 'Usage (root): backup.sh /absolute/path/backup.tar.gz' >&2; exit 1; }
backup_path=$1
[[ ! -e $backup_path ]] || { echo 'Refusing to overwrite an existing backup.' >&2; exit 1; }
case "$backup_path" in /var/lib/ai-workspace/*|/var/lib/workspace-executions/*|/var/lib/workspace-worker/*|/var/lib/workspace-runner/*|/etc/ai-workspace/*|/opt/ai-workspace/*) echo 'Store backups outside included directories.' >&2; exit 1;; esac
script_dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=deploy/lib.sh
source "$script_dir/lib.sh"
# The workbench's own Caddy, with its certificates. One of the owner's is not its to copy.
front=$(front_door)
own_caddy=$(managed_caddy "$front")
caddy_paths=()
[[ $own_caddy == false ]] || caddy_paths=(etc/caddy var/lib/caddy)
install -d -m 0700 "$(dirname "$backup_path")"
# It also leaves which Docker volumes are whose, asked for before anything stopped
# and again once the worker had: without an answer it ends this with everything running.
# shellcheck source=deploy/checkpoint.sh
source "$script_dir/checkpoint.sh"
umask 077
# Services stay stopped after success or failure; the caller explicitly resumes them.
# Include WAL/SHM files alongside the stopped database, all artifacts, harness secrets,
# current release code, certificates and unfinished execution state.
# Export the backing volumes after all session processes have stopped: this
# installation's, and those without a label, since a copy with too much is better
# than one that silently misses something.
volume_names=("${volumes[@]}")
volume_paths=()
if (( ${#volume_names[@]} )); then
    docker volume inspect "${volume_names[@]}" > /var/lib/ai-workspace/backing-volumes.json
    volume_list=$(python3 - /var/lib/ai-workspace/backing-volumes.json <<'PYVOL'
import json, re, sys
for volume in json.load(open(sys.argv[1])):
    name=volume['Name']; path=volume['Mountpoint']
    if not re.fullmatch(r'workbench-[A-Za-z0-9-]+',name) or path != '/var/lib/docker/volumes/'+name+'/_data':
        raise SystemExit(f'The Docker volume {name} cannot be backed up automatically: its name or place is not one the workbench uses. Nothing was backed up')
    print(path.lstrip('/'))
PYVOL
)
    if [[ -n $volume_list ]]; then mapfile -t volume_paths <<< "$volume_list"; else volume_paths=(); fi
else
    printf '[]\n' > /var/lib/ai-workspace/backing-volumes.json
fi
# The runner's vault holds production credentials, so copies of this archive
# need the same care as the host: store them encrypted.
runner_paths=()
if [[ -d /var/lib/workspace-runner ]]; then runner_paths=(var/lib/workspace-runner); fi
# Collected production logs are large and expendable: apps send what they still
# hold again after a restore, so they stay out of copies.
tar --acls --xattrs --numeric-owner -C / --exclude='var/lib/ai-workspace/workbench/operations-logs.sqlite*' -czf "$backup_path.partial" \
    etc/ai-workspace "${caddy_paths[@]}" var/lib/ai-workspace var/lib/workspace-executions \
    var/lib/workspace-worker "${runner_paths[@]}" var/lib/workspace-repositories opt/ai-workspace "${volume_paths[@]}"
gzip -t "$backup_path.partial"
mv "$backup_path.partial" "$backup_path"
sha256sum "$backup_path" > "$backup_path.sha256"
if (( ${#unlabelled_volumes[@]} )); then
    echo "Included without a label that says whose they are, as volumes from before 2026-12-16 can be: ${unlabelled_volumes[*]}"
fi
if (( ${#other_volumes[@]} )); then
    echo "NOT included, as their labels say that they are another workbench's: ${other_volumes[*]}"
fi
echo "Consistent backup: $backup_path. Copy backup and checksum off-server. Services remain stopped."
