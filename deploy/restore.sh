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
# What is in front of the application belongs to the host, not to the backup.
# Where both have the workbench's own Caddy, it comes along with its
# certificates. Otherwise this host keeps what it has, for the backup's hostnames.
front=$(front_door)
own_caddy=$(managed_caddy "$front")
settings=$(mktemp -d)
trap 'rm -rf "$settings"' EXIT
cp "$front_file" "$settings/host.env"
tar --occurrence=1 -xOzf "$backup_path" etc/ai-workspace/caddy.env > "$settings/backup.env" \
    || { echo 'The backup has no etc/ai-workspace/caddy.env, or could not be read. Nothing was changed.' >&2; exit 1; }
from=$(front_door "$settings/backup.env")
# Whose containers and volumes may be replaced: this host's, and those that the
# backup's installation has here from a restore that stopped halfway.
tar --occurrence=1 -xOzf "$backup_path" etc/ai-workspace/worker.env > "$settings/worker.env" \
    || { echo 'The backup has no etc/ai-workspace/worker.env, or could not be read. Nothing was changed.' >&2; exit 1; }
host_installation=$(installation_id /etc/ai-workspace/worker.env)
backup_installation=$(installation_id "$settings/worker.env")
installations="$host_installation $backup_installation"
# Its updater would put a Caddy in place of the owner's web server.
if [[ $front == external && $from != external ]]; then
    release=$(tar --occurrence=1 -tvzf "$backup_path" opt/ai-workspace/current | sed -n 's#.* -> /##p')
    library=$(tar --occurrence=1 -xOzf "$backup_path" "$release/deploy/lib.sh")
    grep -q '^front_door()' <<< "$library" || { echo 'The release in this backup is from before --proxy external, which this host uses, and would replace its web server. Restore it on a host with the Caddy of the workbench. Nothing was changed.' >&2; exit 1; }
fi
# Only these paths themselves: projects and volumes may hold an etc/caddy too.
without=(--anchored --exclude=etc/ai-workspace/caddy.env) caddy_paths=()
if [[ $own_caddy == true && $from != external ]]; then
    caddy_paths=(/etc/caddy /var/lib/caddy)
    cp "$settings/backup.env" "$settings/caddy.env"
else
    without+=(--exclude=etc/caddy --exclude=var/lib/caddy)
    lines() { grep "$@" || (( $? == 1 )); } # None is fine, a failure is not.
    lines -E '^(APP|PREVIEW)_HOST=' "$settings/backup.env" > "$settings/caddy.env"
    lines -vE '^(APP|PREVIEW)_HOST=' "$settings/host.env" >> "$settings/caddy.env"
fi
"$script_dir/checkpoint.sh"
by_owner "$installations" container ls --all
containers=("${mine[@]}" "${unlabelled[@]}")
by_owner "$installations" volume ls
# Only restore trusted backups created by backup.sh. Never extract arbitrary archives as root.
restore_stamp=$(date -u +%Y%m%dT%H%M%SZ)
# caddy.env is never moved: it says whose web server this is at every moment, also
# if this stops halfway, and an update or another try needs it. Nor is worker.env,
# which says the same of Docker's volumes, until the backup's replaces it.
aside=/etc/ai-workspace.before-restore-$restore_stamp
install -d -m 0700 "$aside"
install -m 0600 "$settings/host.env" "$aside/caddy.env"
install -m 0600 /etc/ai-workspace/worker.env "$aside/worker.env"
install -m 0600 "$settings/caddy.env" "$front_file.next"
mv -f "$front_file.next" "$front_file"
find /etc/ai-workspace -mindepth 1 -maxdepth 1 ! -name caddy.env ! -name worker.env -exec mv -t "$aside" -- {} +
for path in "${caddy_paths[@]}" /var/lib/ai-workspace /var/lib/workspace-executions /var/lib/workspace-worker /var/lib/workspace-runner /var/lib/workspace-repositories /opt/ai-workspace; do
    if there "$path"; then mv "$path" "$path.before-restore-$restore_stamp"; fi
done
# Restore the trusted manifest first and recreate its managed volume registrations.
tar --acls --xattrs --numeric-owner -C / -xzf "$backup_path" var/lib/ai-workspace/backing-volumes.json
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
    # Backups from before they went by labels may hold another workbench's as well.
    if [[ " ${others[*]} " == *" ${volume[0]} "* ]]; then
        echo "Not restored, as the volume of that name here is another workbench's, by its label: ${volume[0]}"
        without+=("--exclude=var/lib/docker/volumes/${volume[0]}")
        continue
    fi
    docker volume rm "${volume[0]}" 2>/dev/null || true
    docker volume create "${volume[@]:1}" "${volume[0]}" >/dev/null
done <<< "$volume_list"
tar --acls --xattrs --numeric-owner -C / "${without[@]}" -xzf "$backup_path"
chown -R workspace:workspace /var/lib/ai-workspace
chown -R workspace-worker:workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions /var/lib/workspace-repositories
(( ${#caddy_paths[@]} == 0 )) || chown -R caddy:caddy /var/lib/caddy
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
