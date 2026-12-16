#!/usr/bin/env bash
# Stops the workbench on a server that stays, or removes it from there.
#
#   sudo bash /opt/ai-workspace/current/deploy/uninstall.sh            stop and disable the
#       services and session containers; data, configuration and the firewall
#       stay, and running the installer again resumes
#   sudo bash /opt/ai-workspace/current/deploy/uninstall.sh --purge [--yes]
#       also delete everything the installer added, data included
#
# --purge deletes only what install.sh recorded in /var/lib/ai-workspace-update/installed
# and the Docker resources labelled as this installation's; it names the rest.
# Installed packages stay, and so does everything that was there before. Make a
# backup first: deploy/backup.sh.
#
# Nothing counts as stopped, deleted or absent until a command that succeeded
# said so. Any failure ends this with an error and keeps the record and the
# configuration, so running it again goes on from there.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
purge=false yes=false
while (( $# )); do
    case $1 in
        --purge) purge=true; shift ;;
        --yes) yes=true; shift ;;
        *) echo 'Usage: uninstall.sh [--purge [--yes]]' >&2; exit 2 ;;
    esac
done
state=/var/lib/ai-workspace-update
record_file=$state/installed
units=/etc/systemd/system
recorded() { grep -qxF -- "$1" "$record_file" 2>/dev/null; }
if [[ ! -e /opt/ai-workspace && ! -e /etc/ai-workspace && ! -e $state ]]; then
    echo 'The workbench is not installed here; nothing to do.'
    exit 0
fi
if [[ $purge == true && $yes == false ]]; then
    echo "This deletes the workbench from $(hostname): its projects, sessions, sign-ins, configuration and Docker volumes."
    echo 'To keep a copy, stop here and run: sudo bash /opt/ai-workspace/current/deploy/backup.sh /root/ai-workspace-backup.tar.gz'
    if ! { : < /dev/tty; } 2>/dev/null; then echo 'There is no terminal to confirm on: add --yes. Nothing was changed.' >&2; exit 1; fi
    read -r -p 'Type "delete" to go on: ' answer < /dev/tty || answer=''
    [[ $answer == delete ]] || { echo 'Nothing was changed.'; exit 1; }
fi

# Only Docker knows which containers and volumes are left, and asking it while
# it is stopped could start it. An install that stopped early never used it.
engine=true
if ! command -v docker >/dev/null; then
    engine=false
    if [[ -e /opt/ai-workspace/current ]] || recorded 'image workspace-agent:local'; then
        echo "The docker command is missing, so the workbench's containers and volumes cannot be seen. Nothing was changed. Install Docker again (sudo apt-get install docker.io), then run this again." >&2
        exit 1
    fi
elif ! systemctl is-active --quiet docker; then
    echo "Docker is not running, so the workbench's containers and volumes cannot be seen. Nothing was changed. Start it (sudo systemctl start docker), then run this again." >&2
    exit 1
fi
finished=false
trap '[[ $finished == true ]] || echo "Not finished. What was recorded about the installation is kept. Once the problem above is solved, run this again; it goes on from here." >&2' EXIT
# Puts the lines a command prints into "found". Without an answer this ends:
# not being able to ask is never "none".
found=()
ask() { # command...
    local out
    out=$("$@") || { echo "No answer from: $*" >&2; exit 1; }
    mapfile -t found < <(grep . <<< "$out" | sort -u)
}
stop() { # unit...
    local unit
    for unit in "$@"; do
        [[ -e $units/$unit ]] || continue
        systemctl disable --now --quiet "$unit"
    done
}
# An update that is running finishes first, since it turns the timer and the
# services on at its end. One that waits for this lock is ended.
install -d -m 0700 "$state"
exec 9> "$state/lock"
flock -n 9 || { echo 'An update is running; waiting for it to finish.'; flock 9; }
stop ai-workspace-update.timer ai-workspace-update.path
[[ ! -e $units/ai-workspace-update.service ]] || systemctl stop ai-workspace-update.service
stop ai-workspace-worker.service ai-workspace-runner.service
# Labelled containers of this installation only (server/runtime.ts); another
# workbench may use the same Docker.
execution_dir=$(sed -n 's/^EXECUTION_DIR=//p' /etc/ai-workspace/worker.env 2>/dev/null | head -1 || true)
worker=$(printf %s "${execution_dir:-/var/lib/workspace-executions/workbench}" | sha256sum | cut -c1-16)
installation=${worker:0:12}
ours() { # docker listing command: what carries a label of this installation
    local label all=()
    for label in "installation=$installation" "worker=$worker" "engine-template=$installation" "engine-spare=$installation" "engine-copy=$installation"; do
        ask docker "$@" --filter "label=workbench.$label"
        all+=("${found[@]}")
    done
    mapfile -t found < <(printf '%s\n' "${all[@]}" | grep . | sort -u)
}
if [[ $engine == true ]]; then
    # A container may end by itself meanwhile, so what still runs decides.
    ours container ls --quiet
    if (( ${#found[@]} )); then
        docker container stop --time 45 "${found[@]}" >/dev/null || true
        ours container ls --quiet
    fi
    if (( ${#found[@]} )); then
        echo "These containers of the workbench still run: ${found[*]}" >&2
        exit 1
    fi
fi
stop ai-workspace.service
caddy=false
if recorded caddy || grep -qs "AI Workspace's TLS front end" "$units/caddy.service"; then caddy=true; fi
[[ $caddy == false ]] || stop caddy.service
if [[ $purge == false ]]; then
    finished=true
    echo 'The workbench is stopped and stays off after a reboot.'
    echo 'Kept: data in /var/lib/ai-workspace and /var/lib/workspace-*, configuration in /etc/ai-workspace, Docker volumes, firewall rules and the settings for security updates.'
    echo 'To resume: run the installer again with the same hostnames. To delete it all: uninstall.sh --purge'
    exit 0
fi

left=() failed=()
# Keeps the record and the workbench's own files.
check_failed() {
    (( ${#failed[@]} )) || return 0
    echo 'These could not be deleted, for the reason Docker or the system gave above:' >&2
    printf '  - %s\n' "${failed[@]}" >&2
    exit 1
}
if [[ $engine == true ]]; then
    remove() { # kind, then the docker options that delete it
        local listing=(ours "$1" ls --quiet)
        [[ $1 != container ]] || listing+=(--all)
        "${listing[@]}"
        (( ${#found[@]} )) || return 0
        docker "$@" "${found[@]}" >/dev/null || true
        "${listing[@]}"
        (( ${#found[@]} == 0 )) || failed+=("Docker $1: ${found[*]}")
    }
    remove container rm --force --volumes
    remove network rm
    remove volume rm
    remove image rm --force
    # Another workbench on this Docker, which shows by its label, uses the same agent image.
    ask docker container ls --all --format '{{.Label "workbench.installation"}}'
    others=("${found[@]}")
    ask docker volume ls --format '{{.Label "workbench.installation"}}'
    mapfile -t others < <(printf '%s\n' "${others[@]}" "${found[@]}" | grep -vxE "$installation|")
    agent_image=(docker image ls --quiet --filter reference=workspace-agent:local)
    ask "${agent_image[@]}"
    if (( ${#found[@]} )); then
        if (( ${#others[@]} == 0 )) && recorded 'image workspace-agent:local'; then
            docker image rm workspace-agent:local >/dev/null || true
            ask "${agent_image[@]}"
            (( ${#found[@]} == 0 )) || failed+=('Docker image: workspace-agent:local')
        else
            left+=('The Docker image workspace-agent:local, which was here before or which another workbench uses')
        fi
    fi
    # A name alone does not say whose a volume is.
    ask docker volume ls --quiet --filter 'name=^workbench-'
    (( ${#found[@]} == 0 )) || left+=("Docker volumes named workbench-* that are not labelled as this installation's: ${found[*]}")
    check_failed
fi

rm -f "$units"/ai-workspace{,-worker,-runner,-update}.service "$units"/ai-workspace-update.{timer,path}
[[ $caddy == false ]] || rm -f "$units/caddy.service"
systemctl daemon-reload
if [[ $caddy == true ]]; then
    rm -f /etc/caddy/Caddyfile /usr/local/bin/caddy /usr/local/lib/caddy-build
    rmdir /etc/caddy 2>/dev/null || true
fi

# The firewall. One this installer turned on goes off before its rules go, so
# SSH is never closed on the way. If the owner added rules since, it stays on.
mapfile -t rules < <(sed -n 's/^ufw allow //p' "$record_file" 2>/dev/null || true)
if ! command -v ufw >/dev/null; then
    (( ${#rules[@]} == 0 )) || left+=('The rules the installer added to ufw, whose command is gone; they apply again if you install ufw again')
else
    if recorded 'ufw enabled'; then
        ask ufw show added
        added=$(printf '%s\n' "${found[@]}" | grep '^ufw ' | grep -vxFf <(grep '^ufw allow ' "$record_file" || true) || true)
        if [[ -z $added ]]; then
            ufw --force disable >/dev/null
        else
            left+=("ufw, still on because it has rules the installer did not add, together with the rules that keep SSH and other programs reachable: sudo ufw show added")
            mapfile -t rules < <(printf '%s\n' "${rules[@]}" | grep -xE '(80|443)/tcp|from 172\.16\.0\.0/12 to any port 3081 proto tcp' || true)
        fi
    fi
    # Whether the rule is there goes by the list, before and after.
    has_rule() { ask ufw show added; printf '%s\n' "${found[@]}" | grep -xF "ufw allow $1" >/dev/null; }
    for rule in "${rules[@]}"; do
        has_rule "$rule" || continue
        # shellcheck disable=SC2086 # A rule is several words.
        ufw --force delete allow $rule >/dev/null || true
        ! has_rule "$rule" || failed+=("The ufw rule: allow $rule")
    done
fi
while IFS= read -r file; do rm -f "$file"; done < <(sed -n 's/^file //p' "$record_file" 2>/dev/null || true)

# Only directories the installer made. An installation from before it recorded
# them may be in one that was there already, so the owner decides about those.
delete() { # directory...
    local path
    for path in "$@"; do
        [[ -e $path ]] || continue
        if recorded "directory $path"; then rm -rf "$path"
        else left+=("$path, which is not recorded as made by the installer, so it may have been there before and hold something of yours. [person] Your choice: keep it, or give it up once nothing in it is needed any more"); fi
    done
}
ask getent passwd
accounts=("${found[@]%%:*}")
for name in workspace workspace-worker workspace-runner caddy; do
    [[ " ${accounts[*]} " == *" $name "* ]] || continue
    if recorded "user $name"; then userdel "$name" || failed+=("The user $name")
    elif [[ $name != caddy ]]; then left+=("The user $name, which is not recorded as made by the installer"); fi
done
check_failed
# Data and code go last but for the record, so an interrupted run can go on.
delete /var/lib/ai-workspace /var/lib/workspace-worker /var/lib/workspace-executions /var/lib/workspace-runner \
    /var/lib/workspace-repositories /etc/ai-workspace
[[ $caddy == false ]] || delete /var/lib/caddy
delete /opt/ai-workspace
rm -f /root/ai-workspace-install.sh
if recorded docker; then left+=('Docker (the package docker.io with its /etc/docker/daemon.json), which the installer added: other things may use it by now'); fi
# From versions before the workbench had its own directory for them.
legacy=''
if [[ $(readlink /opt/node 2>/dev/null) == /opt/node-v* ]]; then legacy='/opt/node*'; fi
if [[ $(readlink /usr/bin/node 2>/dev/null) == /opt/node/bin/node ]]; then legacy+=', /usr/bin/{node,npm,npx} and /usr/local/bin/gh'; fi
[[ -z $legacy ]] || left+=("Node.js from an earlier version of the workbench, unless you use it: $legacy")
for copy in /opt/ai-workspace.before-restore-* /etc/ai-workspace.before-restore-* /var/lib/{ai-workspace,workspace-*,caddy}.before-restore-*; do
    [[ ! -e $copy ]] || left+=("What restoring a backup set aside, with data and sign-ins: sudo rm -r $copy")
done
left+=('Installed packages, such as ufw, sqlite3 and unattended-upgrades')
delete "$state"
finished=true
echo 'The workbench is removed, except for what is still here:'
printf '  - %s\n' "${left[@]}"
