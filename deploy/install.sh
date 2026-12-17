#!/usr/bin/env bash
# Installs the AI Workspace on a Debian or Ubuntu host (amd64 or arm64) with
# systemd: a new server, one that already runs other things, or a Raspberry Pi
# with ports 80 and 443 forwarded. It ends with the workspace running in setup
# mode and prints the address that finishes setup in the browser. Running it
# again keeps existing configuration and data.
#
#   sudo bash deploy/install.sh --check --app work.example.com --preview preview.example.com
#   sudo bash deploy/install.sh --app work.example.com --preview preview.example.com \
#       [--repo https://github.com/OWNER/REPO] [--channel release|main] [--manual-updates] \
#       [--tls cloudflare|on-demand] [--proxy caddy|external]
#   sudo bash deploy/install.sh deploy-key    # print the key to add as a read-only deploy key
#
# --check only reads. It prints one line per item, with the fix below it: OK,
# WARN (does not stop the install), WILL CHANGE (what the install would change)
# or NEEDS SETUP (stops it). It exits 0 when the install would go ahead, 1 when
# something needs setup and 2 for wrong usage. The install runs the same checks
# first. What the host already has stays as it is, and what the installer adds
# is recorded in /var/lib/ai-workspace-update/installed, for deploy/uninstall.sh.
#
#   --public-ip ADDRESS   this server's public address, when it has only private
#                         ones itself (NAT, home network); repeat for IPv6
#   --no-firewall         leave the firewall to you: never look at it or change it
#   --no-auto-reboot      install security updates without the nightly reboot
#   --skip-dns-check      don't look the hostnames up (launch.py sets the records)
#
#   --tls cloudflare      the default: the workbench's own Caddy obtains its
#                         certificates through Cloudflare DNS. The zone-scoped
#                         token (Zone.Zone read and Zone.DNS edit) is read from
#                         CLOUDFLARE_API_TOKEN or asked for; only Caddy receives it
#   --tls on-demand       with any DNS provider and without a token: that Caddy
#                         obtains a certificate per hostname, once DNS leads here
#   --proxy external      no Caddy at all: a web server of yours on this server
#                         terminates TLS and forwards to 127.0.0.1:3000
#                         (docs/deployment.md, "Behind your own web server")
#   --proxy caddy         back to the workbench's own Caddy
#
# The choice is kept in /etc/ai-workspace/caddy.env, also across updates. On an
# existing host these options switch it, and leaving them out keeps it.
#
# A new host installs the latest release (a tag vMAJOR.MINOR.PATCH on main) and
# then updates itself. --channel main follows main instead, and --manual-updates
# waits for Update now in Settings. On an existing host either option changes
# that setting, leaving it out keeps it, and a different --repo moves the host
# to that repository.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
# What this installer added to the host, one entry per line, written before
# each change so an interrupted install resumes knowing what is its own. It is
# about this host, so it lies outside what deploy/backup.sh copies to another.
state_dir=/var/lib/ai-workspace-update
record_file=$state_dir/installed
# The same as in lib.sh, which comes with the version that is chosen below.
# Whether something is at a path: 0 it is, 1 it is not, 2 could not look. A shell
# test answers "no" to the last as well.
look() {
    local said
    said=$(LC_ALL=C stat -- "$1" 2>&1) && return 0
    [[ $said != *'No such file or directory'* ]] || return 1
    echo "Could not look whether $1 is there: $said" >&2
    return 2
}
# For where "no" leads to replacing or deleting something, or to reporting
# success: without an answer the run ends here. Not for subshells.
there() {
    local status=0
    look "$1" || status=$?
    (( status != 2 )) || exit 1
    return "$status"
}
# What is in front of the application, as caddy.env says: "cloudflare" or
# "on-demand" for the workbench's own Caddy, by how it obtains certificates, or
# "external" for a web server of the owner's. A host from before there was a
# choice has neither key, and uses Cloudflare. Every installation has the file,
# so one that is missing is no answer.
front_file=/etc/ai-workspace/caddy.env
front_door() { # [caddy.env]
    local file=${1:-$front_file} text line proxy='' tls=''
    # It holds a token, so nothing that was read is ever printed. Why it could not
    # be read is said by cat itself.
    if ! text=$(cat "$file"); then
        echo "$file could not be read, and only it says what is in front of the workbench. [person] Put it back, from a backup or by hand: APP_HOST= and PREVIEW_HOST= with the hostnames, and then PROXY=external for a web server of yours, TLS=on-demand, or CLOUDFLARE_API_TOKEN= with the token" >&2
        return 1
    fi
    while IFS= read -r line; do
        case $line in PROXY=*) proxy=${line#*=} ;; TLS=*) tls=${line#*=} ;; esac
    done <<< "$text" || return 1
    case ${proxy:-caddy}/${tls:-cloudflare} in
        caddy/cloudflare|caddy/on-demand) echo "${tls:-cloudflare}" ;;
        external/cloudflare) echo external ;;
        *) echo "$file has a PROXY or TLS which this version does not know" >&2; return 1 ;;
    esac
}
# Whose Caddy is on this host: ours, none, theirs or unreadable. Only its unit
# says so, which has had this line in every version. Whatever stops, replaces or
# deletes the unit, the Caddyfile, the binary or /var/lib/caddy asks this first
# and goes on only with "ours". That stays true when something is interrupted,
# because the unit is the first of them to come and the last to go.
caddy_service=/etc/systemd/system/caddy.service
whose_caddy() {
    local status=0 text
    look "$caddy_service" || status=$?
    if (( status == 1 )); then echo none
    elif (( status == 2 )) || ! text=$(cat "$caddy_service"); then echo unreadable
    elif [[ $'\n'$text$'\n' == *$'\n'"Description=Caddy, the AI Workspace's TLS front end"$'\n'* ]]; then echo ours
    else echo theirs
    fi
}
# The first sign of a Caddy that is not the workbench's, or nothing.
other_caddy() {
    local path status
    for path in "$caddy_service" /etc/caddy/Caddyfile /usr/local/bin/caddy /usr/bin/caddy /lib/systemd/system/caddy.service; do
        status=0
        look "$path" || status=$?
        (( status != 2 )) || return 1
        if (( status == 0 )); then echo "$path"; return 0; fi
    done
}
# One that cannot be read ends the run: "not recorded" would make what is the
# workbench's somebody else's, or leave a line for what is gone. It says nothing
# about whose Caddy is here. Not for subshells.
recorded() {
    local status=0
    there "$record_file" || return 1
    grep -qxF -- "$1" "$record_file" || status=$?
    (( status > 1 )) || return "$status"
    echo "$record_file could not be read, so the installer stops here. Once that is solved, run it again." >&2
    exit 1
}
record() {
    ! recorded "$1" || return 0
    install -d -m 0700 "$state_dir"
    echo "$1" >> "$record_file"
}
forget() {
    local status=0
    recorded "$1" || return 0
    rm -f "$record_file.next"
    grep -vxF -- "$1" "$record_file" > "$record_file.next" || status=$?
    # 1 means that no other line is left. Anything else is half a record.
    if (( status > 1 )); then
        echo "$record_file could not be rewritten, so it stays as it is. Once that is solved, run the installer again." >&2
        return 1
    fi
    mv -f "$record_file.next" "$record_file"
}
# Every directory that is the workbench's alone. Recorded before it is made, so
# uninstall.sh never deletes one that was there already.
directories=(/opt/ai-workspace /etc/ai-workspace /var/lib/ai-workspace /var/lib/workspace-worker
    /var/lib/workspace-executions /var/lib/workspace-repositories /var/lib/workspace-runner "$state_dir")
own() { # directory...
    local path
    for path in "$@"; do
        there "$path" || record "directory $path"
    done
}
# The workbench's own accounts, and whether its own unit runs as one of them.
accounts=(workspace workspace-worker workspace-runner caddy)
runs_as() { # account
    local unit=/etc/systemd/system/${1/#workspace/ai-workspace}.service
    grep -qs '^Description=.*AI Workspace' "$unit" && grep -qsx "User=$1" "$unit"
}
# recorded: an install got past its checks here, finished or not, and recorded
# what it added. legacy: a finished one from before the record, known only by
# all that it leaves: its configuration, its release and its worker. none:
# anything less, such as a checkout or what an old install left unfinished.
installation=none
if recorded install; then
    installation=recorded
elif grep -qs '^WORKER_TOKEN=' /etc/ai-workspace/app.env && grep -qs '^WORKER_TOKEN=' /etc/ai-workspace/worker.env \
    && [[ -f /opt/ai-workspace/current/deploy/ai-workspace-worker.service ]] && runs_as workspace-worker; then
    installation=legacy
fi
deploy_key=/etc/ai-workspace/deploy-key
if [[ ${1:-} == deploy-key ]]; then
    own "$state_dir" /etc/ai-workspace
    install -d -m 0700 /etc/ai-workspace
    [[ -f $deploy_key ]] || ssh-keygen -q -t ed25519 -N '' -C "ai-workspace@$(hostname)" -f "$deploy_key"
    cat "$deploy_key.pub"
    exit 0
fi
app_host='' preview_host='' repo='' channel='' manual_updates=false tls='' proxy=''
check_only=false public_ips=() no_firewall=false no_auto_reboot=false skip_dns=false
while (( $# )); do
    case $1 in
        --app|--preview|--repo|--channel|--public-ip|--tls|--proxy)
            [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 2; } ;;&
        --app) app_host=$2; shift 2 ;;
        --preview) preview_host=$2; shift 2 ;;
        --repo) repo=$2; shift 2 ;;
        --channel) channel=$2; shift 2 ;;
        --tls) tls=$2; shift 2 ;;
        --proxy) proxy=$2; shift 2 ;;
        --public-ip) public_ips+=("${2,,}"); shift 2 ;;
        --manual-updates) manual_updates=true; shift ;;
        --check) check_only=true; shift ;;
        --no-firewall) no_firewall=true; shift ;;
        --no-auto-reboot) no_auto_reboot=true; shift ;;
        --skip-dns-check) skip_dns=true; shift ;;
        *) echo "Unknown option $1" >&2; exit 2 ;;
    esac
done
host_name='^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$'
[[ $app_host =~ $host_name && $preview_host =~ $host_name && ${app_host,,} != "${preview_host,,}" ]] \
    || { echo 'Give distinct --app and --preview hostnames, e.g. work.example.com and preview.example.com.' >&2; exit 2; }
[[ $channel =~ ^(release|main)?$ ]] || { echo 'Give --channel release or --channel main.' >&2; exit 2; }
[[ $tls =~ ^(cloudflare|on-demand)?$ ]] || { echo 'Give --tls cloudflare or --tls on-demand.' >&2; exit 2; }
[[ $proxy =~ ^(caddy|external)?$ ]] || { echo 'Give --proxy caddy or --proxy external.' >&2; exit 2; }
for address in "${public_ips[@]}"; do
    [[ $address =~ ^[0-9]+(\.[0-9]+){3}$ || $address =~ ^[0-9a-f]*:[0-9a-f:]+$ ]] \
        || { echo "--public-ip $address is not an IP address." >&2; exit 2; }
done
app_host=${app_host,,} preview_host=${preview_host,,}

# The choice of an earlier run still counts when the option is left out.
! recorded no-firewall || no_firewall=true
# front_now is what this server has in front of the application, or nothing yet,
# and front what this run is to leave. An installed server has the file.
front_now=''
if there /opt/ai-workspace/current || there "$front_file"; then front_now=$(front_door 2>/dev/null) || front_now=unknown; fi
if [[ $proxy == external || ( -z $proxy && $front_now == external ) ]]; then
    front=external
    if [[ -n $tls ]]; then
        echo "--tls is about the workbench's own Caddy. With --proxy external your web server has the certificates: leave --tls out, or use --proxy caddy." >&2
        exit 2
    fi
else
    front=${tls:-$front_now}
    [[ $front == on-demand ]] || front=cloudflare
fi
# Whether the workbench has a Caddy of its own here, finished or not.
whose=$(whose_caddy 2>/dev/null)
own_caddy=false
[[ $whose != ours ]] || own_caddy=true
# The first sign of another Caddy where the workbench is to have its own. It stops
# the install, and then its user and data are no separate matter.
their_caddy=''
if [[ $front != external && $own_caddy == false ]]; then their_caddy=$(other_caddy 2>/dev/null) || whose=unreadable; fi
# Also to finish, or to take back, what an interrupted run began to switch.
switching=false
wants_caddy=true
[[ $front != external ]] || wants_caddy=false
if [[ $front != "$front_now" || $wants_caddy != "$own_caddy" ]] || recorded 'front door pending'; then switching=true; fi
# What a running installation already lives with only warns: running the
# installer again must not stop on it.
blocker='NEEDS SETUP'
[[ $installation == none || ! -d /opt/ai-workspace/current/deploy ]] || blocker=WARN

# The checks. They change nothing, and some also decide what the install does.
blockers=0
say() { # label item detail [line below it...]
    printf '%-11s  %s: %s\n' "$1" "$2" "$3"
    [[ $1 != 'NEEDS SETUP' ]] || blockers=$((blockers + 1))
    shift 3
    local line
    for line in "$@"; do printf '%13s%s\n' '' "$line"; done
}
# What is not the workbench's is its owner's to decide about: a message says what
# is in the way and which choices there are, marked [person], and prints no
# command that deletes, removes, stops or disables it.
docker_restart="A restart stops this server's other containers for a moment, and those without a restart policy stay stopped (unless Docker has live-restore on)."
has() { command -v "$1" >/dev/null 2>&1; }
# The only way these checks ask this server anything: puts what a command says
# into "answer". One that fails has not answered, which is never "none" and
# always stops the install. "none" is the exit status that does mean none, and
# "hint" a common reason to fail. Not for subshells, which would lose both the
# answer and the count.
answer=''
ask() { # item command...
    local item=$1 status=0
    shift
    answer=$("$@" 2>/dev/null) || status=$?
    (( status == 0 || status == ${none:-0} )) && return 0
    answer=''
    say 'NEEDS SETUP' "$item" "couldn't check, because this failed: ${*/#engine/docker}" \
        "fix: find out why it fails, then run this again${hint:+. $hint}" "verify: sudo ${*/#engine/docker}"
    return 1
}
packages_here=''
package() { grep -qx "installed $1" <<< "$packages_here"; }

# Without what this asks, the other checks have nothing to go by.
check_system() {
    local id='' like='' arch memory cpus
    if [[ -r /etc/os-release ]]; then
        # shellcheck source=/dev/null
        { read -r id; read -r like; } < <(. /etc/os-release; echo "${ID:-}"; echo "${ID_LIKE:-}")
    fi
    if [[ $id == ubuntu || $id == debian || $id == raspbian || $like == *debian* ]]; then
        say OK 'Operating system' "$id"
    else
        say 'NEEDS SETUP' 'Operating system' "${id:-unknown} is not supported" 'fix: use a server with Debian, Ubuntu or Raspberry Pi OS'
    fi
    if [[ -d /run/systemd/system ]]; then
        say OK systemd running
    else
        say 'NEEDS SETUP' systemd 'not running, and the services need it' 'fix: use a server or virtual machine that boots with systemd, not a container'
    fi
    (( blockers == 0 )) || return 1
    # shellcheck disable=SC2016 # dpkg's own fields.
    ask Packages dpkg-query -W -f '${db:Status-Status} ${Package}\n' || return 1
    packages_here=$answer
    ask Architecture dpkg --print-architecture || return 1
    arch=$answer
    if [[ $arch == amd64 || $arch == arm64 ]]; then
        say OK Architecture "$arch"
    else
        say 'NEEDS SETUP' Architecture "$arch is not supported" 'fix: use an amd64 or arm64 server'
    fi
    ask 'CPU and memory' nproc || return 1
    cpus=$answer memory=$(( $(awk '$1 == "MemTotal:" {print $2}' /proc/meminfo) / 1024 ))
    if (( cpus < 2 || memory < 7000 )); then
        say WARN 'CPU and memory' "$cpus CPUs, $memory MB; 4 CPUs and 8 GB are recommended for agents and previews"
    else
        say OK 'CPU and memory' "$cpus CPUs, $memory MB"
    fi
}

# Docker's state is asked once, first, and everything after goes by it: absent,
# stopped, running or unknown. A Docker that does not run is never asked
# anything, since docker.socket would start it, with every container that
# restarts by itself; so docker runs only through "engine" here.
docker_state=unknown
engine() { [[ $docker_state == running ]] && docker "$@"; }
# docker: none (docker.io will be installed), ours (this installer installed
# it), theirs (used exactly as it is) or unusable.
docker=unusable
check_docker() {
    local path unit group members
    ask Docker systemctl show --property LoadState --property ActiveState docker.service || return 0
    unit=$answer
    if ! has dockerd; then docker_state=absent
    elif ! grep -qx 'LoadState=loaded' <<< "$unit"; then docker_state=unknown
    elif grep -qx 'ActiveState=active' <<< "$unit"; then docker_state=running
    else docker_state=stopped
    fi
    none=2 ask Docker getent group docker || return 0
    group=$answer
    path=$(command -v docker || true)
    if [[ ( -z $path || $path == /snap/* ) && -e /snap/bin/docker ]]; then
        say 'NEEDS SETUP' Docker 'installed as a snap, which cannot mount the directories the workbench uses' \
            "fix: [person] your choice: replace the snap with Docker Engine (https://docs.docker.com/engine/install/), after moving its containers, volumes and images, which do not come along by themselves; or use another server" \
            'look: snap list docker; sudo /snap/bin/docker ps --all' 'verify: command -v docker prints a path outside /snap'
        return 0
    elif package podman-docker; then
        say 'NEEDS SETUP' Docker 'the docker command is Podman (the package podman-docker), which the workbench does not support and which is in the way of the real one' \
            'fix: [person] your choice: give up that package, after which scripts here that call docker no longer reach Podman (Podman and its containers can stay); or use another server' \
            'look: dpkg-query -L podman-docker; sudo podman ps --all' 'verify: docker --version does not say podman'
        return 0
    fi
    case $docker_state in
    absent)
        if [[ -n $path ]]; then
            say 'NEEDS SETUP' Docker 'the docker command is installed without an engine' \
                'fix: install Docker Engine from https://docs.docker.com/engine/install/' 'verify: sudo docker version'
        elif ! recorded docker && { has containerd || package containerd.io; }; then
            say 'NEEDS SETUP' Docker 'containerd runs here without Docker, and installing docker.io could replace or restart it' \
                'fix: [person] install Docker Engine from https://docs.docker.com/engine/install/, which uses that containerd, at a moment when its containers may restart; or use another server' \
                'look: systemctl status containerd' 'verify: sudo docker version'
        elif ! recorded docker && [[ -n $group ]]; then
            members=${group##*:}
            say 'NEEDS SETUP' Docker "none here, but there is a docker group, whose members would control this server once Docker is installed; it lists ${members:-nobody}" \
                'fix: [person] your choice: if its members may control this server, install Docker yourself (https://docs.docker.com/engine/install/); if not, or if nothing uses the group any more, give it up and the installer installs Docker' \
                'look: getent group docker' 'verify: sudo docker version, or getent group docker prints nothing'
        else
            docker=none
            say 'WILL CHANGE' Docker 'none here; installs docker.io from this system'
        fi ;;
    unknown)
        say 'NEEDS SETUP' Docker 'the engine is not the systemd service docker.service, which the workbench starts after' \
            'fix: install Docker Engine as a package, see https://docs.docker.com/engine/install/' 'verify: systemctl status docker' ;;
    stopped)
        say 'NEEDS SETUP' Docker 'installed but not running (a rootless engine does not count)' 'fix: sudo systemctl start docker' \
            'That also starts the containers here that restart by themselves.' 'verify: sudo docker version' ;;
    running)
        ask Docker engine version --format '{{.Server.Version}}' || return 0
        if ! [[ $answer =~ ^([0-9]+)\.([0-9]+) ]] || (( BASH_REMATCH[1] < 20 || ( BASH_REMATCH[1] == 20 && BASH_REMATCH[2] < 10 ) )); then
            say 'NEEDS SETUP' Docker "version ${answer:-unknown} is too old; the workbench needs 20.10 or newer" \
                'fix: [person] upgrade Docker when its containers may restart; or use another server' "$docker_restart" 'verify: sudo docker version'
        elif [[ -z $group ]]; then
            say 'NEEDS SETUP' Docker 'the docker group is missing, through which the worker reaches the engine' \
                'fix: sudo groupadd --system docker, then [person] restart Docker when its containers may restart' "$docker_restart" 'verify: stat -c %G /var/run/docker.sock prints docker'
        elif recorded docker && package docker.io; then
            docker=ours
            say OK Docker 'docker.io, installed by this installer'
        else
            docker=theirs
            say OK Docker "version $answer is used as it is: not upgraded, reconfigured or restarted"
        fi ;;
    esac
}
# Session networks must come from 172.16.0.0/12, which alone may reach the
# worker's tool gateway. Docker's own defaults run on into 192.168.0.0/16.
within_range() { # base/size...
    local pool seen=false
    for pool in "$@"; do
        [[ $pool != *:* ]] || continue
        [[ $pool =~ ^172\.([0-9]+)\.[0-9]+\.[0-9]+/([0-9]+)$ ]] \
            && (( BASH_REMATCH[1] >= 16 && BASH_REMATCH[1] <= 31 && BASH_REMATCH[2] >= 12 )) || return 1
        seen=true
    done
    [[ $seen == true ]]
}
check_pools() {
    local file=/etc/docker/daemon.json configured=() running=() lasting=() words add
    [[ $docker != unusable ]] || return 0
    if [[ ! -e $file && $docker != theirs ]] && ! recorded daemon.json; then
        say 'WILL CHANGE' 'Docker networks' "writes $file: networks from 172.20.0.0/14, and capped container logs"
        return 0
    fi
    if [[ -e $file ]]; then
        mapfile -t configured < <(tr -d '\n' < "$file" | { grep -o '"default-address-pools"[^]]*' || true; } \
            | { grep -oE '"base"[[:space:]]*:[[:space:]]*"[^"]*"' || true; } | sed -E 's/.*"([^"]*)"$/\1/')
    fi
    if [[ $docker == ours ]] && within_range "${configured[@]}" && recorded 'daemon.json pending' && ! recorded daemon.json; then
        say 'WILL CHANGE' 'Docker networks' "restarts Docker, which an interrupted install left without its settings from $file"
        return 0
    fi
    # Both count: what the engine runs with, and what it will after its next
    # restart, which is its file or else its command line.
    running=("${configured[@]}") lasting=("${configured[@]}")
    if [[ $docker != none ]]; then
        ask 'Docker networks' engine info --format '{{range .DefaultAddressPools}}{{.Base}} {{end}}' || return 0
        read -r -a running <<< "$answer"
        if (( ${#configured[@]} == 0 )); then
            none=1 ask 'Docker networks' pgrep -a -x dockerd || return 0
            if grep -q -- --default-address-pool <<< "$answer"; then lasting=("${running[@]}"); fi
        fi
    fi
    if within_range "${running[@]}" && within_range "${lasting[@]}"; then
        say OK 'Docker networks' "new ones come from ${running[*]}, within 172.16.0.0/12"
        return 0
    fi
    if within_range "${lasting[@]}"; then
        say "$blocker" 'Docker networks' "$file is right, but Docker has not been restarted since" \
            'fix: [person] restart Docker when the containers on this server may restart: sudo systemctl restart docker' "$docker_restart" \
            "verify: docker info --format '{{json .DefaultAddressPools}}'"
        return 0
    fi
    words='not set, so Docker also hands out 192.168.x.x'
    (( ${#lasting[@]} == 0 )) || words="set to ${lasting[*]}"
    ! within_range "${running[@]}" || words+=" from its next restart on"
    if [[ ! -e $file ]]; then
        add=("fix: create $file with:" '    { "default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }] }')
    else
        add=("fix: add this line to the JSON object in $file:" '    "default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }]')
        (( ${#configured[@]} == 0 )) || add[0]="fix: [person] replace default-address-pools in $file with:"
    fi
    say "$blocker" 'Docker networks' "address pools are $words; sessions need networks within 172.16.0.0/12" "${add[@]}" \
        'Networks that exist stay as they are; new ones of every program on this Docker come from there.' \
        'then [person] restart Docker when the containers on this server may restart: sudo systemctl restart docker' "$docker_restart" \
        "verify: docker info --format '{{json .DefaultAddressPools}}'"
}
# /var/lib holds the projects, and Docker's own directory the images and volumes.
check_disk() {
    local path free mount seen='' paths=(/var/lib)
    if [[ $docker == theirs || $docker == ours ]] && ask 'Docker data' engine info --format '{{.DockerRootDir}}'; then
        paths+=("$answer")
        [[ $answer == /var/lib/docker ]] \
            || say WARN 'Docker data' "in $answer; deploy/backup.sh only copies volumes below /var/lib/docker, so back up the workbench's volumes yourself"
    fi
    for path in "${paths[@]}"; do
        ask 'Free disk' df -Pk "$path" || continue
        read -r free mount < <(awk 'NR == 2 {print int($4 / 1048576), $6}' <<< "$answer") || true
        if [[ $mount == "$seen" ]]; then :
        elif (( free < 10 )); then
            say "$blocker" 'Free disk' "$free GB on $path; the images and the first build need 10 GB" 'fix: [person] free up or add disk space' "verify: df -h $path"
        elif (( free < 30 )); then
            say WARN 'Free disk' "$free GB on $path; projects and their images usually need 30 GB or more"
        else
            say OK 'Free disk' "$free GB on $path"
        fi
        seen=$mount
    done
}

check_names() {
    local installed previews name kind path content found taken=() new
    installed=$(sed -n 's#^APP_ORIGIN=https://##p' /etc/ai-workspace/app.env 2>/dev/null | head -1 || true)
    previews=$(sed -n 's#^PREVIEW_ORIGIN=https://##p' /etc/ai-workspace/app.env 2>/dev/null | head -1 || true)
    # Caddy's copy; the two differ after an interrupted move to other hostnames.
    for name in "${installed:-$app_host}=$app_host" "${previews:-$preview_host}=$preview_host" \
        "$(sed -n 's/^APP_HOST=//p' /etc/ai-workspace/caddy.env 2>/dev/null | grep . || echo "$app_host")=$app_host" \
        "$(sed -n 's/^PREVIEW_HOST=//p' /etc/ai-workspace/caddy.env 2>/dev/null | grep . || echo "$preview_host")=$preview_host"; do
        path=${name%=*}
        [[ ${path,,} == "${name##*=}" || " ${taken[*]} " == *" $path "* ]] || taken+=("$path")
    done
    if (( ${#taken[@]} )); then
        say 'NEEDS SETUP' Hostnames "this server already has the workbench with ${taken[*]}, and the installer does not rename it" \
            "fix: use the --app and --preview it was installed with${installed:+ (--app $installed${previews:+ --preview $previews})}, or follow 'Moving to another hostname' in docs/deployment.md"
    elif [[ -z $installed && $app_host == *".$preview_host" ]]; then
        say 'NEEDS SETUP' Hostnames "$app_host lies under $preview_host, where every name belongs to a preview" \
            'fix: choose an --app outside it, e.g. ai.example.com with --preview preview.ai.example.com'
    else
        say OK Hostnames "$app_host, and *.$preview_host for previews"
    fi
    # Who already has one of these names would get the workbench's access: to
    # its files and, for workspace-worker, through Docker to the whole server.
    for name in "${accounts[@]}"; do
        if recorded "user $name" || { [[ $installation == legacy ]] && runs_as "$name"; }; then continue; fi
        # With a web server of the owner's, a user caddy is none of the workbench's.
        # One the workbench used before such a switch, and left, it uses again.
        if [[ $name == caddy ]] && { [[ $front == external || -n $their_caddy ]] || recorded 'left user caddy'; }; then continue; fi
        for kind in passwd:user group:group; do
            none=2 ask Accounts getent "${kind%:*}" "$name" || continue
            [[ -n $answer ]] || continue
            kind=${kind#*:}
            # passwd: name:x:uid:gid:comment:home:shell, group: name:x:gid:members
            if [[ $kind == user ]]; then found=$(awk -F: '{ print "id " $3 ", home " $6 ", shell " $7; exit }' <<< "$answer")
            else found=$(awk -F: '{ print "id " $3 ", members: " ($4 == "" ? "none" : $4); exit }' <<< "$answer"); fi
            say 'NEEDS SETUP' Accounts "the $kind $name exists ($found), and this installer did not make it; the workbench needs that name for a user of its own, who gets its access" \
                "fix: [person] your choice: rename it; give it up if nothing uses it any more, as when an install that never finished left it; or use another server" \
                "look: sudo find / -xdev -$kind $name; ps -${kind:0:1} $name" \
                "verify: getent ${kind/user/passwd} $name prints nothing"
            break
        done
    done
    taken=() new=()
    [[ $installation != none ]] || new=("${directories[@]}")
    [[ $front == external || $own_caddy == true || -n $their_caddy ]] || recorded 'left directory /var/lib/caddy' || new+=(/var/lib/caddy)
    for path in "${new[@]}"; do
        there "$path" || continue
        # Without the workbench's unit, a line about Caddy's directory is an old one.
        if [[ $path != /var/lib/caddy ]] && recorded "directory $path"; then continue; fi
        # One that cannot be read counts as somebody's.
        if content=$(find "$path" -mindepth 1 ! -name 'deploy-key*' ! -name installed ! -name lock -print -quit 2>/dev/null) && [[ -z $content ]]; then continue; fi
        taken+=("$path")
    done
    if [[ $installation == none ]]; then
        for path in /etc/systemd/system/ai-workspace{,-worker,-runner,-update}.service /etc/systemd/system/ai-workspace-update.{timer,path}; do
            ! there "$path" || taken+=("$path")
        done
    fi
    if (( ${#taken[@]} )); then
        say 'NEEDS SETUP' 'Files and directories' "already here, and not made by this installer: ${taken[*]}" \
            "The workbench would take them over, with what is in them, their owner and permissions." \
            "fix: [person] your choice: move them elsewhere; give them up if you no longer need them, as when an install that never finished left them; or use another server" \
            "look: sudo ls -lA ${taken[*]}" "verify: ls -d ${taken[*]} finds nothing"
    fi
}

# sockets: "protocol address port process pid" of every listening socket.
# published: "container ports", because one may have no listener of its own.
sockets='' published=''
read_ports() {
    if ! has ss; then
        say 'NEEDS SETUP' Ports 'the ss command is missing, so ports in use cannot be seen' 'fix: sudo apt-get install iproute2' 'verify: ss -ltn'
        return 1
    fi
    ask Ports ss -Hlntup || return 1
    sockets=$(awk '{
        port = $5; sub(/.*:/, "", port)
        address = substr($5, 1, length($5) - length(port) - 1); sub(/%.*/, "", address); gsub(/[][]/, "", address)
        name = "-"; pid = "-"
        if (match($0, /\(\("[^"]*",pid=[0-9]+/)) {
            owner = substr($0, RSTART + 3, RLENGTH - 3)
            name = owner; sub(/",pid=.*/, "", name); gsub(/ /, "_", name)
            pid = owner; sub(/.*pid=/, "", pid)
        }
        print $1, address, port, name, pid
    }' <<< "$answer")
    # While Docker does not run, no container publishes anything.
    case $docker_state in
        running) ask Ports engine ps --format '{{.Names}} {{.Ports}}' && published=$answer ;;
        unknown) return 1 ;; # check_docker said why
    esac
}
# Sets "holder" to who holds a TCP port, unless it is the given service of this
# installation.
holder=''
port_holder() { # port [unit]
    local protocol address number name pid proxy=''
    holder=''
    while read -r protocol address number name pid <&3; do
        [[ $protocol == tcp && $number == "$1" ]] || continue
        # 3000 and 3002 are used on loopback only.
        [[ $1 != 300[02] || $address == 127.0.0.1 || $address == 0.0.0.0 || $address == '*' || $address == :: ]] || continue
        if [[ $name == docker-proxy ]]; then proxy="a container's published port"; continue; fi
        if [[ $installation != none && $pid != - && -n ${2:-} ]]; then
            ask "Port $1" systemctl show --property MainPID --value "$2" || return 1
            [[ $answer != "$pid" ]] || continue
        fi
        holder="$name (pid $pid)"
        return 0
    done 3<<< "$sockets"
    holder=$(awk -v port="$1" '{
        for (i = 2; i <= NF; i++) if (match($i, /:[0-9]+(-[0-9]+)?->/)) {
            split(substr($i, RSTART + 1, RLENGTH - 3), range, "-")
            if (port + 0 >= range[1] + 0 && port + 0 <= (range[2] == "" ? range[1] : range[2]) + 0) { print "the container " $1; exit }
        }
    }' <<< "$published")
    holder=${holder:-$proxy}
}
check_ports() {
    local port unit
    for port in 3000 3002 3081; do
        unit=ai-workspace; [[ $port != 3081 ]] || unit=ai-workspace-worker
        port_holder "$port" "$unit" || continue
        if [[ -z $holder ]]; then
            say OK "Port $port" "free, or the workbench's own"
        else
            say 'NEEDS SETUP' "Port $port" "used by $holder; the workbench needs exactly this port" \
                'fix: [person] your choice: move that program to another port; give it up if nobody needs it any more; or use another server' "verify: sudo ss -ltnp 'sport = :$port' prints no listener"
        fi
    done
}
# Everything about what answers on ports 80 and 443.
behind='docs/deployment.md, "Behind your own web server"'
check_front_door() {
    local port unit=''
    [[ $own_caddy == false ]] || unit=caddy
    if [[ $front_now == unknown ]]; then
        say 'NEEDS SETUP' 'Web server' "$(front_door 2>&1 >/dev/null | tr '\n' ' ' || true)" \
            "fix: correct that file. This version knows PROXY=caddy with TLS=cloudflare or TLS=on-demand, and PROXY=external without TLS" "verify: sudo grep -E '^(PROXY|TLS)=' $front_file"
        return 0
    elif [[ $whose == unreadable ]]; then
        say 'NEEDS SETUP' 'Web server' "couldn't check whose Caddy is on this server. $({ whose_caddy && other_caddy; } 2>&1 >/dev/null || true)" \
            'fix: find out why that fails, then run this again' "verify: sudo cat $caddy_service"
        return 0
    fi
    # The switch uses the files of the version that runs.
    if [[ $switching == true && -d /opt/ai-workspace/current/deploy ]] && ! grep -qs '^front_door()' /opt/ai-workspace/current/deploy/lib.sh; then
        say 'NEEDS SETUP' 'Web server' 'the version this server runs is from before --tls on-demand and --proxy external' \
            'fix: update it first: sudo bash /opt/ai-workspace/current/deploy/update.sh --now' \
            'verify: grep "^front_door()" /opt/ai-workspace/current/deploy/lib.sh prints a line'
        return 0
    fi
    if [[ $front == external && $front_now == external && $own_caddy == true ]]; then
        say 'WILL CHANGE' 'Web server' "yours stays as it is (--proxy external); what an unfinished switch left of the workbench's own Caddy goes"
        return 0
    elif [[ $front == external && $own_caddy == true ]]; then
        say 'WILL CHANGE' 'Web server' "the workbench's own Caddy goes, with its certificates, to make room for a web server of yours (--proxy external)" \
            'From then on nobody can reach the workbench until yours answers for it on port 443, so have its configuration ready:' "    $behind" \
            'Your sessions and data stay, and --proxy caddy switches back.'
        return 0
    elif [[ $front == external ]]; then
        port_holder 443 || return 0
        if [[ -n $holder ]]; then
            say OK 'Web server' "yours stays as it is (--proxy external): $holder has port 443. The end of the install tests that it leads to the workbench"
        else
            say WARN 'Web server' 'yours is to lead to the workbench (--proxy external), and nothing listens on port 443 yet. The end of the install tests it, and fails until it does' \
                "fix: [person] set up your web server for both hostnames: $behind" "verify: sudo ss -ltnp 'sport = :443' prints a listener"
        fi
        return 0
    fi
    if [[ -n $their_caddy ]]; then
        say 'NEEDS SETUP' 'Web server' "this server has its own Caddy ($their_caddy), which the workbench's would replace" \
            'The workbench can also run behind it, which leaves that Caddy as it is.' \
            "fix: add --proxy external, and [person] give that Caddy two more sites: $behind" \
            '     otherwise [person] your choice: give up that Caddy, with the sites in its configuration; or use another server' \
            'look: systemctl status caddy; cat /etc/caddy/Caddyfile' "verify: run these checks again with --proxy external; or, without that Caddy, ls $their_caddy finds nothing"
        return 0
    fi
    for port in 80 443; do
        port_holder "$port" "$unit" || continue
        if [[ -z $holder ]]; then
            say OK "Port $port" "free, or the workbench's own"
        else
            say 'NEEDS SETUP' "Port $port" "used by $holder, and the workbench's own web server needs ports 80 and 443" \
                'If that is a web server, the workbench can also run behind it, which leaves it as it is.' \
                "fix: add --proxy external, and [person] give it two more sites: $behind" \
                '     otherwise [person] your choice: give up that program for good, with what it serves; or use another server' \
                "verify: sudo ss -ltnp 'sport = :$port' shows your web server; or, without it, no listener"
        fi
    done
}

# The ports SSH answers on: its configuration, its systemd socket (Ubuntu's
# default, which sshd -T does not know about), its sockets and open connections.
ssh_ports=()
read_ssh_ports() {
    local found=''
    if has sshd; then
        hint='It needs /run/sshd, which Ubuntu makes once SSH was used: sudo systemctl start ssh' ask Firewall sshd -T || return 1
        found=$(awk '$1 == "port" { print $2 } $1 == "listenaddress" { sub(/.*:/, "", $2); print $2 }' <<< "$answer")$'\n'
    fi
    ask Firewall systemctl show --property ActiveState --property Listen ssh.socket || return 1
    if grep -qx 'ActiveState=active' <<< "$answer"; then found+=$({ grep -oE '[0-9]+ \(Stream\)' <<< "$answer" || true; } | cut -d' ' -f1)$'\n'; fi
    ask Firewall ss -Hntp state established || return 1
    found+=$(awk '/\(\("sshd/ { sub(/.*:/, "", $3); print $3 }' <<< "$answer")$'\n'
    found+=$(awk '$1 == "tcp" && $4 == "sshd" { print $3 }' <<< "$sockets")
    mapfile -t ssh_ports < <({ grep -xE '[0-9]+' <<< "$found" || true; } | sort -nu)
}
# Other programs that accept connections from outside, as "port/protocol
# program". Turning a firewall on must not cut them off. Docker's published
# ports pass ufw by themselves; DHCP and mDNS are allowed by its defaults. The
# workbench's own ports 3000 and 3002 are on loopback, but another program may
# have them on another address.
other_listeners() { # ssh port...
    awk -v skip=" 80 443 3081 $* " '
        $2 ~ /^127\./ || $2 == "::1" || $4 == "docker-proxy" || $4 ~ /^avahi/ { next }
        $1 == "tcp" && index(skip, " " $3 " ") { next }
        $1 == "udp" && ($3 == 68 || $3 == 546 || $3 == 5353) { next }
        ($1 == "tcp" || $1 == "udp") && !seen[$3 "/" $1]++ { print $3 "/" $1, ($4 == "-" ? "a system service" : $4) }' <<< "$sockets"
}
# Sets "filter" to what filters packets here besides ufw: firewalld, or one that
# no tool here manages, which is a service that loads rules or an input chain
# that drops. Lists that only block single addresses (fail2ban, CrowdSec) are
# not a firewall.
filter=''
read_filter() {
    ask Firewall systemctl show --property Id --property ActiveState firewalld.service nftables.service netfilter-persistent.service shorewall.service csf.service || return 1
    filter=$(awk -F= '$1 == "Id" { id = $2 } $0 == "ActiveState=active" && !found { found = 1; sub(/\.service$/, "", id); print id == "firewalld" ? id : "the " id " service" }' <<< "$answer")
    if [[ -z $filter ]] && has nft; then
        ask Firewall nft list ruleset || return 1
        filter=$(awk '
            $1 == "table" { table = $2 " " $3; skip = $3 ~ /^(f2b|crowdsec)/ }
            $1 == "chain" { chain = $2; input = 0 }
            /hook input/ { input = 1; if (/policy drop/ && !skip && !found) { print "the nftables chain " table " " chain; found = 1 } }
            $1 == "}" { input = 0 }
            input && !skip && !found && !/saddr @/ && / (drop|reject)( |$)/ { print "the nftables chain " table " " chain; found = 1 }' <<< "$answer")
    fi
    if [[ -z $filter ]] && has iptables-save; then
        # Rules of the legacy backend, or all of them without the nft command.
        ask Firewall iptables-save -t filter || return 1
        if grep -E '^:INPUT DROP|^-A INPUT .*-j (DROP|REJECT)' <<< "$answer" | grep -v -- --match-set >/dev/null; then filter='an iptables rule for incoming connections'; fi
    fi
}
# Whether ufw's list has a rule of this text, whatever it does with it: ufw keeps
# one, so adding "allow" to it would replace the owner's verb, log or comment.
ufw_has() { # list rule
    sed -E "s/ comment '.*'\$//; s/^ufw (allow|deny|reject|limit) (log |log-all )?//" <<< "$1" | grep -xF -- "$2" >/dev/null
}
# Sets "zones" to the firewalld zones visitors arrive in: those of the interface
# with the default route and of every one with a public address. An interface in
# no zone is in the default one.
zones=()
private_v4='^(10|127|169[.]254|192[.]168|172[.](1[6-9]|2[0-9]|3[01])|100[.](6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))[.]'
read_zones() { # default zone, active zones
    local interfaces
    ask Firewall ip -o route show default || return 1
    interfaces=$(awk '{ for (i = 1; i < NF; i++) if ($i == "dev") print $(i + 1) }' <<< "$answer")
    ask Firewall ip -o addr show scope global || return 1
    interfaces+=$'\n'$(awk -v private="$private_v4" '($3 == "inet" && $4 !~ private) || ($3 == "inet6" && $4 !~ /^f[cd]/) { print $2 }' <<< "$answer")
    mapfile -t zones < <(awk -v standard="$1" '
        NR == FNR { if (/^[^ ]/) zone = $1; else if ($1 == "interfaces:") for (i = 2; i <= NF; i++) of[$i] = zone; next }
        NF { seen = 1; print ($1 in of) ? of[$1] : standard }
        END { if (!seen) print standard }' <(echo "$2") <(echo "$interfaces") | sort -u)
}
# The worker refuses everyone but this host and 172.16.0.0/12 itself
# (WORKER_PEERS), so port 3081 needs no firewall. What one must do here: never
# lock SSH out, and let in 80, 443 and, from session containers, 3081.
# firewall: enable (turn ufw on), rules (add to the active ufw) or keep.
# denials: the owner's rules that deny something, word for word. What they block
# is not worked out; the connections are tested once everything runs.
firewall=keep ufw_rules=() denials=()
outside_test="nc -zvw5 $app_host 80; nc -zvw5 $app_host 443"
say_denials() { # what they are [what that means here...]
    (( ${#denials[@]} )) || return 0
    say WARN 'Firewall rules' "$1" "${denials[@]/#/    }" "${@:2}" \
        "These checks cannot tell whether they block the workbench's ports: 80 and 443 from outside, 3081 from session containers." \
        'The end of the install tests 3081 from a container. Test 80 and 443 from another machine, once the workbench runs:' "    $outside_test"
}
gateway_rule='from 172.16.0.0/12 to any port 3081 proto tcp'
check_firewall() {
    local status='' added='' missing=() kept=() rule other=() wanted lines zone standard active
    if [[ $no_firewall == true ]]; then
        say WARN Firewall 'left to you (--no-firewall). If one filters this server, it must let in TCP 80 and 443, and TCP 3081 from session containers (172.16.0.0/12)' \
            'The end of the install tests 3081 from a container. Test 80 and 443 from another machine, once the workbench runs:' "    $outside_test"
        return 0
    fi
    if has ufw; then
        ask Firewall ufw status || return 0
        status=$answer
        ask Firewall ufw show added || return 0
        added=$answer
        mapfile -t denials < <(grep -E '^ufw (route )?(deny|reject) ' <<< "$added" || true)
    fi
    if grep -qx 'Status: active' <<< "$status"; then
        for rule in 80/tcp 443/tcp "$gateway_rule"; do
            ufw_has "$added" "$rule" || missing+=("$rule")
            mapfile -t -O "${#kept[@]}" kept < <(grep -E "^ufw (deny|reject|limit) (log |log-all )?$rule( comment |\$)" <<< "$added" || true)
        done
        if (( ${#missing[@]} == 0 )); then
            say OK Firewall 'ufw is active, and there is no rule to add'
        else
            firewall=rules ufw_rules=("${missing[@]}")
            say 'WILL CHANGE' Firewall 'ufw is active and stays as it is, with these rules added:' "${missing[@]/#/    ufw allow }"
        fi
        (( ${#kept[@]} == 0 )) || say WARN Firewall 'ufw has your own rule for a port the workbench needs. ufw keeps one per port and source, so the installer adds none there, as it would replace yours:' "${kept[@]/#/    }" \
            'For this server that means: unless an earlier rule lets them in, "deny" and "reject" keep visitors from 80 and 443, and session containers from 3081, without which the install ends with an error. "limit" refuses an address that connects often.' \
            '[person] Whether the rule stays is your decision.'
        say_denials 'this server has rules that deny connections, which the installer leaves as they are:'
        return 0
    fi
    read_filter || return 0
    if [[ $filter == firewalld ]]; then
        wanted='rule family="ipv4" source address="172.16.0.0/12" port port="3081" protocol="tcp" accept'
        ask Firewall firewall-cmd --get-default-zone || return 0
        standard=$answer
        ask Firewall firewall-cmd --get-active-zones || return 0
        active=$answer
        read_zones "$standard" "$active" || return 0
        mapfile -t lines < <({ echo "$standard"; awk '/^[^ ]/ { print $1 }' <<< "$active"; } | sort -u)
        for zone in "${lines[@]}"; do
            ask Firewall firewall-cmd "--zone=$zone" --list-all || return 0
            while read -r rule; do denials+=("zone $zone: $rule"); done \
                < <(grep -E '^[[:space:]]*rule .*(reject|drop)' <<< "$answer" || true)
            if [[ " ${zones[*]} " == *" $zone "* ]]; then
                for rule in http:80 https:443; do
                    grep -qE "^ *(target: ACCEPT|services:.* ${rule%:*}|ports:.* ${rule#*:}/tcp)( |$)" <<< "$answer" \
                        || missing+=("fix: sudo firewall-cmd --permanent --zone=$zone --add-service=${rule%:*}")
                done
            fi
            # Docker puts its networks into the zone "docker", which accepts everything.
            if [[ $zone == "$standard" ]] && ! grep -qE '^docker( |$)' <<< "$active" && ! grep -qF "$wanted" <<< "$answer"; then
                missing+=("fix: sudo firewall-cmd --permanent --zone=$zone --add-rich-rule='$wanted'")
            fi
        done
        if (( ${#missing[@]} == 0 )); then
            say OK Firewall 'firewalld is active, and there is no rule to add'
        else
            say "$blocker" Firewall 'firewalld is active, and the installer does not change it' "${missing[@]}" 'then: sudo firewall-cmd --reload' \
                'A reload drops rules that were set without --permanent, whoever set them.' \
                'If it lets these in by other rules, add --no-firewall.' 'verify: sudo firewall-cmd --list-all-zones'
        fi
        say_denials 'this server has rules that deny connections, which the installer leaves as they are:'
        return 0
    elif [[ -n $filter ]]; then
        say "$blocker" Firewall "$filter filters this server, which the installer neither changes nor can judge" \
            'fix: let in ports 80 and 443, and 3081 from session containers, in nftables for example with:' \
            '    tcp dport { 80, 443 } accept' '    ip saddr 172.16.0.0/12 tcp dport 3081 accept' \
            "Make that permanent in the firewall's own configuration, then add --no-firewall, which leaves the firewall to you." 'verify: sudo nft list ruleset'
        return 0
    fi
    if (( ${#denials[@]} )); then
        # Turning ufw on would apply them, and one of them may be about SSH.
        say_denials 'ufw is off, and has saved rules that deny connections. Turning it on would apply them, and one may be about SSH, so the installer leaves it off:' \
            'For this server that means: it stays without a firewall, as it is now. Every port a program listens on can be reached from outside, unless something in front of the server filters. Port 3081 is safe even so: the worker itself refuses everyone but this server and addresses in 172.16.0.0/12, where session containers are.' \
            '[person] If you want ufw on, look through the rules, allow your SSH port and turn it on yourself. Then run this again, which adds what the workbench needs.'
        return 0
    fi
    read_ssh_ports || return 0
    if (( ${#ssh_ports[@]} == 0 )) && has sshd; then
        say 'NEEDS SETUP' Firewall 'no firewall is active, and the SSH port could not be determined, so turning one on could lock you out' \
            'fix: sudo sshd -t shows what is wrong with its configuration; or [person] allow your SSH port in ufw and turn it on yourself, which closes every port without a rule' 'verify: sudo sshd -T | grep ^port'
        return 0
    fi
    mapfile -t other < <(other_listeners "${ssh_ports[@]}")
    firewall=enable ufw_rules=("${ssh_ports[@]/%//tcp}" "${other[@]%% *}" 80/tcp 443/tcp "$gateway_rule")
    lines=("allows SSH on ${ssh_ports[*]:-no port (there is no SSH server here)}, 80 and 443, and 3081 from session containers only")
    if (( ${#other[@]} )); then
        lines+=('keeps open what other programs listen on now:' "${other[@]/#/    }" 'A port opened later needs its own rule: sudo ufw allow PORT/tcp')
    fi
    ! grep -q '^ufw ' <<< "$added" || lines+=('and the rules already saved in ufw start to apply: sudo ufw show added')
    if [[ $docker == none && $(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null) == 1 ]]; then
        lines+=('This server forwards traffic for others (a VPN or virtual machines?). Docker and ufw drop forwarded traffic that no rule allows, so check that afterwards.')
    fi
    say 'WILL CHANGE' Firewall 'none is active; turns ufw on, which closes every other port' "${lines[@]}" \
        'To leave this server without one, or to a firewall of your own: --no-firewall'
}

# upgrades: reboot (updates and the nightly reboot), updates (without) or keep.
upgrades=keep
upgrades_file=/etc/apt/apt.conf.d/52ai-workspace-upgrades
apt_setting() { # name: the value this host sets itself
    { grep -rhsE "^[^/#]*$1[[:space:]]+\"" /etc/apt/apt.conf /etc/apt/apt.conf.d --exclude="${upgrades_file##*/}" || true; } | tail -1 | sed -E 's/^[^"]*"([^"]*)".*/\1/'
}
check_reboots() {
    local reboot update
    reboot=$(apt_setting Automatic-Reboot) update=$(apt_setting APT::Periodic::Unattended-Upgrade)
    if [[ $update == 0 ]]; then
        say WARN 'Security updates' "switched off by this server's own apt settings, which stay as they are; install updates yourself"
    elif [[ -n $reboot ]]; then
        [[ -e $upgrades_file ]] || upgrades=updates
        if [[ $reboot == true && $no_auto_reboot == true ]]; then
            say WARN 'Security updates' 'this server already reboots for them by its own apt settings, which --no-auto-reboot does not change' \
                '[person] If it should not, set Unattended-Upgrade::Automatic-Reboot to "false" where this finds it: grep -r Automatic-Reboot /etc/apt/apt.conf.d' \
                'Updates that need a reboot, such as a new kernel, then wait until you do it.'
        else
            say OK 'Security updates' "installed automatically; rebooting for them stays as this server sets it ($reboot)"
        fi
    elif [[ $no_auto_reboot == true ]]; then
        if grep -qs 'Automatic-Reboot "false"' "$upgrades_file"; then
            say OK 'Security updates' 'installed automatically, without reboots'
        else
            upgrades=updates
            say 'WILL CHANGE' 'Security updates' 'install themselves, without reboots: reboot yourself when /var/run/reboot-required exists'
        fi
    elif [[ -e $upgrades_file ]]; then
        say OK 'Security updates' "as an earlier install set them in $upgrades_file"
    else
        upgrades=reboot
        say 'WILL CHANGE' 'Security updates' 'install themselves, and this server reboots at 04:30 when one needs it' \
            'That restarts everything on this server. To avoid it where other things run: --no-auto-reboot'
    fi
}

# Cloudflare's published proxy ranges (https://www.cloudflare.com/ips/).
cloudflare_v4='173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22'
cloudflare_v6='^(2400:cb00|2606:4700|2803:f800|2405:b500|2405:8100|2a06:98c[0-7]|2c0f:f248):'
proxied() { # address
    local range number base a b c d
    if [[ $1 == *:* ]]; then [[ $1 =~ $cloudflare_v6 ]]; return; fi
    IFS=. read -r a b c d <<< "$1"; number=$(( (a << 24) + (b << 16) + (c << 8) + d ))
    for range in $cloudflare_v4; do
        IFS=. read -r a b c d <<< "${range%/*}"; base=$(( (a << 24) + (b << 16) + (c << 8) + d ))
        (( number >> (32 - ${range#*/}) != base >> (32 - ${range#*/}) )) || return 0
    done
    return 1
}
# Adds the addresses of a name to "addresses", or an address in the spelling the
# resolver uses.
addresses=''
resolve() {
    local database
    for database in ahostsv4 ahostsv6; do
        none=2 ask DNS getent "$database" "$1" || return 1
        addresses+=$'\n'$(awk '$1 !~ /^::ffff:/ { print $1 }' <<< "$answer")
    done
    addresses=$(grep . <<< "$addresses" | sort -u || true)
}
check_dns() {
    local own name record label address wrong proxy here public blocker=$blocker waits where='where its DNS is managed (at Cloudflare with the proxy off: DNS only)'
    # A web server of the owner's may be reached in ways this cannot see, such as
    # a tunnel or a load balancer. The end of the install tests whether it is.
    [[ $front != external ]] || blocker=WARN
    case $front in
        cloudflare)
            where='at Cloudflare, with the proxy off (DNS only)'
            waits='Certificates do not wait for it (Caddy proves the domain through the Cloudflare API), but nobody can reach the workbench until it does' ;;
        on-demand) waits='Certificates wait for it: without the record Caddy gets none, and nobody can reach the workbench' ;;
        external) waits='Nobody can reach the workbench until it does, and your web server may need it for its certificate' ;;
    esac
    if [[ $skip_dns == true ]]; then
        say OK DNS 'not looked up (--skip-dns-check)'
        return 0
    fi
    ask DNS ip -o addr show scope global || return 0
    addresses=$(awk '{ sub(/\/.*/, "", $4); print $4 }' <<< "$answer")
    for address in "${public_ips[@]}"; do resolve "$address" || return 0; done
    own=$(grep . <<< "$addresses" | sort -u || true)
    public=$(grep -vE "$private_v4|:" <<< "$own" | grep . | head -1 || true)
    # Every name below the preview host must work, so this asks for one nobody has asked for.
    for record in "$app_host" "*.$preview_host"; do
        name=${record/#\*/check-$RANDOM$RANDOM} label="DNS of $record"
        addresses='' wrong='' proxy='' here=''
        resolve "$name" || continue
        for address in $addresses; do
            if [[ $address == 127.* || $address == ::1 ]]; then here=$address
            elif grep -qxF -- "$address" <<< "$own"; then :
            elif proxied "$address"; then proxy=$address
            else wrong+="${wrong:+, }$address"
            fi
        done
        if [[ -z $addresses ]]; then
            say WARN "$label" "does not resolve yet. $waits" \
                "fix: [person] add $where: $record A ${public_ips[0]:-${public:-PUBLIC_ADDRESS_OF_THIS_SERVER}}" "verify: getent ahosts $name"
        elif [[ -n $proxy ]]; then
            say "$blocker" "$label" "goes through Cloudflare's proxy ($proxy), whose certificates do not cover the previews' names" \
                'fix: [person] in the Cloudflare dashboard, under DNS → Records, switch that record from Proxied (orange cloud) to DNS only; or choose other hostnames' \
                "For that name, Cloudflare's cache, firewall and attack protection then no longer apply, and everyone can see this server's address." "verify: getent ahosts $name"
        elif [[ -n $wrong ]]; then
            say "$blocker" "$label" "points to $wrong, which is not an address of this server (${own//$'\n'/, })" \
                "fix: if that is this server's public address (cloud, NAT or home network), add --public-ip ${wrong%%,*}" \
                "     otherwise [person] your choice: point the record here where the domain's DNS is managed, and what the name leads to now can no longer be reached by it; or choose other hostnames" "verify: getent ahosts $name"
        elif [[ -n $here ]]; then
            say WARN "$label" "is answered by this server's own /etc/hosts ($here), so the public record was not checked" "verify from another machine: nslookup $name"
        else
            say OK "$label" "points to this server (${addresses//$'\n'/, })"
        fi
    done
}
check_certificates() {
    local label=WARN detail='the install will ask for a Cloudflare API token, which Caddy needs to obtain certificates'
    if [[ $front == external ]]; then
        say OK Certificates "your web server's own: it needs one for $app_host and one for *.$preview_host, or certificates on demand"
        return 0
    elif [[ $front == on-demand ]]; then
        say OK Certificates "Caddy obtains one for each hostname by itself, without a token. DNS must lead here first, and ports 80 and 443 be reachable from the internet"
        [[ $front_now != cloudflare ]] || say 'WILL CHANGE' Certificates 'Caddy stops using the Cloudflare token, which is deleted from this server (--tls on-demand)'
        return 0
    elif [[ $front_now == cloudflare ]]; then
        say OK Certificates 'the Cloudflare token is already on this server'
        return 0
    elif [[ -n ${CLOUDFLARE_API_TOKEN:-} ]]; then
        say OK Certificates 'a Cloudflare API token was given'
        return 0
    fi
    if ! { : < /dev/tty; } 2>/dev/null; then
        label='NEEDS SETUP' detail='a Cloudflare API token is missing, which Caddy needs to obtain certificates, and there is no terminal to ask for it'
    fi
    # shellcheck disable=SC2016 # For the reader's shell.
    say "$label" Certificates "$detail" \
        'fix: [person] with the DNS of the domain at Cloudflare, create a token at https://dash.cloudflare.com/profile/api-tokens with Zone → Zone → Read and Zone → DNS → Edit, for that zone only' \
        'With DNS elsewhere, no token is needed: --tls on-demand.' \
        'then: export CLOUDFLARE_API_TOKEN, and run the installer with sudo --preserve-env=CLOUDFLARE_API_TOKEN' \
        'verify: curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify'
}
packages=()
check_packages() {
    local name
    for name in ca-certificates curl git openssh-client python3 sqlite3 xz-utils unattended-upgrades; do
        package "$name" || packages+=("$name")
    done
    [[ $firewall != enable ]] || package ufw || packages+=(ufw)
    if (( ${#packages[@]} )); then
        say 'WILL CHANGE' Packages "installs ${packages[*]}; removes none"
    else
        say OK Packages 'all there'
    fi
    say OK 'Node.js and GitHub CLI' "the workbench brings its own under /opt/ai-workspace; this server's stay as they are"
}
preflight() {
    check_system || return 0
    check_docker
    check_pools
    check_disk
    check_names
    if read_ports; then
        check_front_door
        check_ports
        check_firewall
    fi
    check_reboots
    check_dns
    check_certificates
    check_packages
}
# A fresh cloud server is often still finishing its first boot and upgrades.
if [[ $check_only == false ]] && has cloud-init; then cloud-init status --wait >/dev/null || true; fi
# In English, because some answers are words.
LC_ALL=C preflight < /dev/null
if (( blockers )); then
    printf '\nNot ready: %s line(s) above say NEEDS SETUP. Nothing was changed. Fix them, then run this again.\n' "$blockers"
    exit 1
fi
if [[ $check_only == true ]]; then
    printf '\nReady: nothing stops the install. Nothing was changed.\n'
    exit 0
fi
echo

# The repository is --repo, the origin of the checkout this runs from, or the one
# an installed host already follows.
source_repo=/opt/ai-workspace/source checkout=false
here=$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd || true)
[[ -z $here || ! -d $here/../.git ]] || checkout=true
if [[ -z $repo && $checkout == false && ! -d $source_repo/.git ]]; then
    echo 'Give --repo with the repository the host follows. Nothing was changed.' >&2
    exit 2
fi

# From here on the host changes. The record's own directory comes first, since
# writing the record makes it. Choices are kept for a rerun that leaves them out.
own "$state_dir" "${directories[@]}"
[[ $installation == legacy ]] || record install
forget purging # One that was not finished.
[[ $no_firewall == false ]] || record no-firewall
if [[ $docker == none ]]; then
    record docker
    docker=ours
    packages+=(docker.io)
fi
export DEBIAN_FRONTEND=noninteractive
# Other things may run here: never remove a package to make room for one, and
# don't let needrestart restart the services it finds.
export NEEDRESTART_SUSPEND=1
apt=(apt-get -q -o DPkg::Lock::Timeout=900)
if (( ${#packages[@]} )); then
    "${apt[@]}" update
    "${apt[@]}" install -y --no-remove "${packages[@]}"
fi

# Run from a checkout, or fetched alone (curl … | sudo bash -s -- …).
# Obtain the repository for its pinned tools and application release, but keep
# executing this installer: an interrupted host may have an older checkout.
repo_given=$repo
if [[ -z $repo && $checkout == true ]]; then repo=$(git -C "$here/.." remote get-url origin); fi
[[ -n $repo ]] || repo=$(git -C "$source_repo" remote get-url origin)
if [[ $repo == git@* || $repo == ssh://* ]]; then
    if [[ ! -f $deploy_key ]]; then
        install -d -m 0700 /etc/ai-workspace
        ssh-keygen -q -t ed25519 -N '' -C "ai-workspace@$(hostname)" -f "$deploy_key"
    fi
fi
export GIT_TERMINAL_PROMPT=0
git_ssh=()
[[ ! -f $deploy_key ]] || git_ssh=(env "GIT_SSH_COMMAND=ssh -i $deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new")
no_access() {
    echo "Could not read main of $repo." >&2
    if [[ $repo == git@* || $repo == ssh://* ]]; then
        echo "Add this read-only deploy key to it, then run the installer again. GitHub accepts a key on one repository only. If it is at another one, [person] take it away there first, which ends this server's access to that one:" >&2
        cat "$deploy_key.pub" >&2
    else
        echo 'If it is private, give its SSH address instead: --repo git@github.com:OWNER/REPO.git' >&2
    fi
    exit 1
}
# The updater's own lock, so no update runs while this changes what it reads:
# the repository it follows, its settings and the host's tools.
install -d -m 0700 /var/lib/ai-workspace-update
exec 9> /var/lib/ai-workspace-update/lock
flock -n 9 || { echo 'An update is running; waiting for it to finish.'; flock 9; }
if [[ ! -d $source_repo/.git ]]; then
    install -d -m 0755 /opt/ai-workspace
    "${git_ssh[@]}" git clone --quiet --branch main "$repo" "$source_repo" || no_access
fi
# An installed host uses its running release's tools and updater: the clone's
# files stay where the first installation left them.
installed=false deploy_dir=$source_repo/deploy
if there /opt/ai-workspace/current/deploy; then
    installed=true deploy_dir=$(readlink -f /opt/ai-workspace/current)/deploy
fi
# Only a new host gets the defaults; an existing one keeps its settings.
if [[ $installed == false && ! -e /etc/ai-workspace/app.env ]]; then channel=${channel:-release}; fi

remote_id() { # the same for every https and ssh address of one repository
    local remote=${1,,}
    if [[ $remote == *://* ]]; then
        sed -E 's#^[^:]+://##; s#^[^/@]*@##; s#^([^/:]+):[0-9]+/#\1/#; s#/+$##; s#\.git$##' <<< "$remote"
    else
        sed -E 's#^[^/@:]+@([^/:]+):/*#\1/#; s#/+$##; s#\.git$##' <<< "$remote"
    fi
}
origin=$(git -C "$source_repo" remote get-url origin)
moving=false
if [[ $(remote_id "$repo") != "$(remote_id "$origin")" ]]; then
    if [[ -n $repo_given ]]; then
        moving=true
    else
        echo "This host follows $origin, not this checkout's origin. To move it, run the installer again with --repo $repo"
    fi
fi
# An older updater knows none of this: it would install main, even an older one.
supported() {
    if ! grep -qs follow-releases "$deploy_dir/update.sh"; then
        echo "$1" >&2
        exit 1
    fi
}
own_tools() {
    if ! grep -qs '^tools_dir=' "$deploy_dir/lib.sh"; then
        echo "$1" >&2
        exit 1
    fi
}
knows_front() {
    if [[ $front != cloudflare || $own_caddy == false ]] && ! grep -qs '^front_door()' "$deploy_dir/lib.sh"; then
        echo "$1" >&2
        exit 1
    fi
}
move() {
    git -C "$source_repo" remote set-url origin "$repo"
    echo "This host now follows $repo instead of $origin."
}
# The same as in lib.sh, which is not read before its version is chosen: on
# Releases nothing from an unreleased main may run here.
latest_release() { # checkout
    local tag commit tags
    mapfile -t tags < <(git -C "$1" for-each-ref --format='%(refname:lstrip=3)' refs/workbench/releases \
        | { grep -E '^v(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$' || true; } | sort -Vr)
    for tag in "${tags[@]}"; do
        commit=$(git -C "$1" rev-parse --quiet --verify "refs/workbench/releases/$tag^{commit}") || continue
        git -C "$1" merge-base --is-ancestor "$commit" refs/remotes/origin/main || continue
        echo "$tag $commit"
        return 0
    done
}
if [[ $installed == true && ( $moving == true || -n $channel || $manual_updates == true ) ]]; then
    supported 'This host runs a version from before update settings and moving to another repository. Nothing was changed. Update it first (sudo bash /opt/ai-workspace/current/deploy/update.sh --now), then run the installer again.'
fi
if [[ $moving == true ]]; then
    "${git_ssh[@]}" git ls-remote --exit-code "$repo" refs/heads/main >/dev/null || no_access
    # An installed host moves together with its settings, below.
    [[ $installed == true ]] || move
fi
# Nothing runs yet, so the clone's files become those of the version to install.
if [[ $installed == false ]]; then
    target=$channel
    if [[ -z $target ]]; then
        target=main
        [[ ! -e /var/lib/ai-workspace/workbench/follow-releases ]] || target=release
    fi
    "${git_ssh[@]}" git -C "$source_repo" fetch --quiet --prune --no-tags origin \
        '+refs/heads/main:refs/remotes/origin/main' '+refs/tags/v*:refs/workbench/releases/v*' || no_access
    if [[ $target == main ]]; then
        git -C "$source_repo" checkout --quiet --detach refs/remotes/origin/main
        own_tools "main of $repo is from before this installer and would replace this server's Node.js and GitHub CLI. Bring main up to date (in a fork: Sync fork on GitHub), then run the installer again."
        knows_front "main of $repo is from before --tls on-demand and --proxy external. Bring main up to date (in a fork: Sync fork on GitHub), then run the installer again."
    else
        read -r tag commit <<< "$(latest_release "$source_repo")"
        if [[ -z $tag ]]; then
            echo "$repo has no release to install: no vMAJOR.MINOR.PATCH tag on its main. Nothing is installed yet. Either run the installer again with --channel main, which is the better choice for a fork (its main moves only when you sync or merge), or tag main with a version such as v1.0.0. In a fork this is normal: GitHub copies and syncs branches, not tags. To copy them, in a clone of the fork that has the original repository as the remote 'upstream': git fetch upstream --tags && git push origin --tags" >&2
            exit 1
        fi
        git -C "$source_repo" checkout --quiet --detach "$commit"
        supported "Release $tag of $repo is from before this installer. Install main instead with --channel main, or bring main up to date (in a fork: Sync fork on GitHub) and tag a new release."
        own_tools "Release $tag of $repo is from before this installer and would replace this server's Node.js and GitHub CLI. Install main instead with --channel main, or bring main up to date (in a fork: Sync fork on GitHub) and tag a new release."
        knows_front "Release $tag of $repo is from before --tls on-demand and --proxy external. Install main instead with --channel main, or bring main up to date (in a fork: Sync fork on GitHub) and tag a new release."
    fi
fi
# shellcheck source=deploy/versions.env
source "$deploy_dir/versions.env"
# shellcheck source=deploy/lib.sh
source "$deploy_dir/lib.sh"
host_arch >/dev/null
install_node "$NODE_VERSION"
install_gh "$GH_VERSION"

account() { # name home
    ! id "$1" >/dev/null 2>&1 || return 0
    record "user $1"
    useradd --system --home-dir "$2" --shell /usr/sbin/nologin "$1"
}
account workspace /var/lib/ai-workspace
account workspace-worker /var/lib/workspace-worker
usermod -aG docker workspace-worker
install -d -m 0700 -o workspace -g workspace /var/lib/ai-workspace /var/lib/ai-workspace/workbench
install -d -m 0700 -o workspace-worker -g workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions
install -d -m 0750 -o workspace-worker -g workspace-worker /var/lib/workspace-repositories
install -d -m 0700 /etc/ai-workspace
if [[ $front != external ]]; then
    # Its unit first, which says whose all the rest is.
    [[ $own_caddy == true ]] || claim_caddy
    there /var/lib/caddy || record 'directory /var/lib/caddy'
    account caddy /var/lib/caddy
    install -d -m 0700 -o caddy -g caddy /var/lib/caddy
    install -d -m 0755 /etc/caddy
fi
install -d -m 0755 /opt/ai-workspace/releases

# Session networks come from one known range, which alone may reach the
# worker's tool gateway; container logs are capped so they cannot fill the disk.
# Only a Docker this installer brought is configured and restarted, and once.
if [[ $docker == ours && ! -e /etc/docker/daemon.json ]] && ! recorded daemon.json; then
    record 'daemon.json pending'
    install -d /etc/docker
    cat > /etc/docker/daemon.json.next <<'EOF'
{
  "default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }],
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
EOF
    mv -f /etc/docker/daemon.json.next /etc/docker/daemon.json
fi
# Also after an interruption between writing that file and this restart.
if [[ $docker == ours ]] && recorded 'daemon.json pending' && ! recorded daemon.json; then
    systemctl restart docker
    record daemon.json
fi
[[ $docker != ours ]] || systemctl enable --now docker

# The updater reads only whether these files exist (deploy/update.sh). They come
# before app.env, so an interrupted first install resumes with them, and are
# made by the application's user, whose directory this is.
setting() { # file on|off
    local change=(rm -f)
    [[ $2 == off ]] || change=(touch)
    runuser -u workspace -- "${change[@]}" "/var/lib/ai-workspace/workbench/$1"
}
# An interruption here leaves the narrower choice: releases, installed on request.
[[ $manual_updates == false ]] || setting manual-updates on
[[ $channel != release ]] || setting follow-releases on
[[ $installed == false || $moving == false ]] || move
[[ $channel != main ]] || setting follow-releases off

umask 077
# Recover an interrupted first install from either side of the credential pair.
# Never rotate an existing token or overwrite owner-customized configuration.
worker_token=$(python3 - <<'PYTOKEN'
from pathlib import Path
import re, secrets
values = set()
for name in ("app", "worker"):
    path = Path("/etc/ai-workspace") / (name + ".env")
    if path.exists():
        match = re.search(r"^WORKER_TOKEN=([a-f0-9]{64})$", path.read_text(), re.M)
        if not match:
            raise SystemExit(f"{path} is incomplete: restore its WORKER_TOKEN before retrying")
        values.add(match[1])
if len(values) > 1:
    raise SystemExit("Application and worker credentials disagree; restore the matching configuration before retrying")
print(next(iter(values)) if values else secrets.token_hex(32))
PYTOKEN
)
if [[ ! -e /etc/ai-workspace/app.env ]]; then
    # No GitHub settings: the owner creates the sign-in app in the browser.
    cat > /etc/ai-workspace/app.env.next <<EOF
NODE_ENV=production
PORT=3000
APP_ORIGIN=https://$app_host
PREVIEW_ORIGIN=https://$preview_host
DATA_DIR=/var/lib/ai-workspace/workbench
WORKER_URL=http://127.0.0.1:3081
WORKER_TOKEN=$worker_token
HOST_NOTICE_FILE=/var/lib/ai-workspace/host-update.json
CODEX_MODEL=
CLAUDE_MODEL=
EOF
    mv -f /etc/ai-workspace/app.env.next /etc/ai-workspace/app.env
fi
if [[ ! -e /etc/ai-workspace/worker.env ]]; then
    cat > /etc/ai-workspace/worker.env.next <<EOF
NODE_ENV=production
WORKSPACE_URL=http://127.0.0.1:3000
WORKER_TOKEN=$worker_token
WORKER_PORT=3081
EXECUTION_DIR=/var/lib/workspace-executions/workbench
REPOSITORY_ROOT=/var/lib/workspace-repositories
CODEX_AUTH_FILE=/var/lib/workspace-worker/login/codex-auth.json
CLAUDE_CREDENTIALS_FILE=/var/lib/workspace-worker/login/claude-credentials.json
AGY_CREDENTIALS_FILE=/var/lib/workspace-worker/login/agy-credentials.json
AGENT_IMAGE=workspace-agent:local
EOF
    # The build cache of a Docker that was here before belongs to its owner too,
    # and Docker cannot limit pruning to one program's share of it.
    [[ $docker == ours ]] || echo 'BUILD_CACHE_LIMIT=off' >> /etc/ai-workspace/worker.env.next
    mv -f /etc/ai-workspace/worker.env.next /etc/ai-workspace/worker.env
fi
unfinished() { # what happened [likely cause line...]
    {
        printf '\nThe services run, but the install is not finished: %s\n' "$1"
        shift
        (( $# == 0 )) || printf '%s\n' "$@"
        echo 'Everything installed stays. Once this is solved, run the installer again with the same options: it goes on from here and tests again.'
    } >&2
    exit 1
}
caddy_log='Its log says why: sudo journalctl -u caddy -n 50'
token=''
if [[ $front == cloudflare && $front_now != cloudflare ]]; then
    token=${CLOUDFLARE_API_TOKEN:-}
    while [[ -z $token ]]; do
        read -r -s -p 'Cloudflare API token (Zone → Zone → Read and Zone → DNS → Edit, for this zone only): ' token < /dev/tty; echo
    done
fi
# Writes the choice, in one step, and keeps the file's other lines. With "keep",
# also a token that is there, for a Caddy that still needs it.
write_front() { # [keep]
    local rest='' status=0 ours='PROXY|TLS|CLOUDFLARE_API_TOKEN'
    [[ ${1:-} != keep || -n $token ]] || ours='PROXY|TLS'
    if there "$front_file"; then rest=$(grep -vE "^($ours)=" "$front_file") || status=$?; fi
    (( status < 2 )) || unfinished "$front_file could not be read, so it stays as it is."
    (
        umask 077
        {
            echo "${rest:-APP_HOST=$app_host
PREVIEW_HOST=$preview_host}"
            if [[ $front == external ]]; then echo PROXY=external; else printf 'PROXY=caddy\nTLS=%s\n' "$front"; fi
            [[ -z $token ]] || echo "CLOUDFLARE_API_TOKEN=$token"
        } > "$front_file.next"
        mv -f "$front_file.next" "$front_file"
    )
}
# Takes the workbench's own Caddy from the server, for one the owner may install
# next. Its unit goes last: until then the rest is known as the workbench's, and
# from then on nothing with one of these names is.
remove_caddy() {
    local status=0
    case $(whose_caddy) in
        ours) ;;
        unreadable) unfinished "whose Caddy is on this server could not be read, so it stays as it is." "See why: sudo cat $caddy_service" ;;
        *) return 0 ;;
    esac
    systemctl disable --now caddy.service || unfinished "the workbench's own Caddy could not be stopped, so it still runs." "$caddy_log"
    # A user or directory this installer did not record may be older than the
    # workbench, so it stays, and is used again after switching back. Each has a
    # line of its own for that: one that went says nothing about the other.
    getent passwd caddy >/dev/null || status=$?
    (( status == 0 || status == 2 )) || unfinished "this server's accounts could not be read." 'See why: getent passwd caddy'
    if (( status == 0 )) && ! recorded 'user caddy'; then
        record 'left user caddy'
    else
        (( status == 2 )) || userdel caddy
        forget 'user caddy'
        forget 'left user caddy'
    fi
    if there /var/lib/caddy && ! recorded 'directory /var/lib/caddy'; then
        record 'left directory /var/lib/caddy'
    else
        rm -rf /var/lib/caddy
        forget 'directory /var/lib/caddy'
        forget 'left directory /var/lib/caddy'
    fi
    rm -f /etc/caddy/Caddyfile /usr/local/bin/caddy "$state_dir/caddy-build"
    rmdir /etc/caddy 2>/dev/null || true
    rm -f "$caddy_service"
}
# Nothing runs yet on a new host, so the choice counts at once. On any other it
# is switched at the end, in one go, and until then the server works as before.
if [[ $installed == false && $switching == true ]]; then
    write_front
    [[ $front != external ]] || remove_caddy
    switching=false
fi
chmod 0600 /etc/ai-workspace/*.env
umask 022

[[ $front == external ]] || build_caddy "$CADDY_VERSION" "$CADDY_CLOUDFLARE_VERSION" "$XCADDY_VERSION" "$GO_IMAGE"

# Only SSH, HTTPS and what was open before are public. Session containers reach
# the worker's capability-authenticated tools at host.docker.internal:3081.
if [[ $firewall != keep ]]; then
    ufw_added=$(ufw show added)
    for rule in "${ufw_rules[@]}"; do
        # Rules the owner already had are not recorded as this installer's.
        if ufw_has "$ufw_added" "$rule"; then continue; fi
        record "ufw allow $rule"
        # shellcheck disable=SC2086 # A rule is several words.
        ufw allow $rule >/dev/null
    done
    if [[ $firewall == enable ]]; then
        record 'ufw enabled'
        ufw --force enable >/dev/null
    fi
fi

# Security updates install themselves; at night the host reboots when one
# needs it, unless the owner or the host decides otherwise.
if [[ $upgrades != keep ]]; then
    record "file $upgrades_file"
    {
        printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n'
        if [[ $upgrades == reboot ]]; then
            printf 'Unattended-Upgrade::Automatic-Reboot "true";\nUnattended-Upgrade::Automatic-Reboot-Time "04:30";\n'
        elif [[ $no_auto_reboot == true && -z $(apt_setting Automatic-Reboot) ]]; then
            echo 'Unattended-Upgrade::Automatic-Reboot "false";'
        fi
    } > "$upgrades_file"
fi

# The worker keeps the agent image current; the first one is built now.
agent_image=$(docker image ls --quiet --filter reference=workspace-agent:local)
if [[ -z $agent_image ]]; then
    versions=$(python3 - "$(uname -m)" <<'PY'
import json, sys, urllib.request
for name in ("@openai/codex", "@anthropic-ai/claude-code"):
    url = "https://registry.npmjs.org/" + name.replace("/", "%2f") + "/latest"
    print(json.load(urllib.request.urlopen(url, timeout=30))["version"])
# The Antigravity CLI's release, from Google's update manifest; see server/harness/antigravity.ts.
platform = {"x86_64": "linux_amd64", "aarch64": "linux_arm64"}.get(sys.argv[1])
# Without it the image has no agy yet; the worker adds it on its next update.
try:
    manifest = json.load(urllib.request.urlopen("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/%s.json" % platform, timeout=30))
except Exception:
    manifest = {}
for key in ("version", "url", "sha512"):
    print(manifest.get(key, ""))
PY
)
    codex_version=$(sed -n 1p <<< "$versions")
    claude_version=$(sed -n 2p <<< "$versions")
    record 'image workspace-agent:local'
    docker build --pull -f "$deploy_dir/agent.Dockerfile" \
        --build-arg "CODEX_VERSION=$codex_version" --build-arg "CLAUDE_VERSION=$claude_version" \
        --build-arg "AGY_VERSION=$(sed -n 3p <<< "$versions")" --build-arg "AGY_URL=$(sed -n 4p <<< "$versions")" \
        --build-arg "AGY_SHA512=$(sed -n 5p <<< "$versions")" \
        --build-arg "AGENT_REVISION=$(sha256sum "$deploy_dir/agent.Dockerfile" | cut -c1-12)" \
        -t workspace-agent:local "$deploy_dir"
fi

# An older checkout has no runner yet; its own update brings one.
if declare -F ensure_runner >/dev/null; then ensure_runner || echo 'The operations runner could not be set up; monitoring stays paused.'; fi
# The running release's updater, which knows the settings; on a first install the target's.
# Where updates are manual it only reports what is available, as the timer does.
flock -u 9
exec 9>&-
updated=true
if [[ $installed == true && -e /var/lib/ai-workspace/workbench/manual-updates ]]; then
    echo 'Updates are manual on this host. To install a newer version: Update now in Settings → System, or sudo bash /opt/ai-workspace/current/deploy/update.sh --now'
    bash "$deploy_dir/update.sh" || updated=false
else
    bash "$deploy_dir/update.sh" --now || updated=false
fi
if [[ $updated == false ]]; then
    # It starts Caddy last, after everything else runs.
    if [[ ${front_now:-$front} != external ]] && systemctl is-active --quiet ai-workspace-worker && ! systemctl is-active --quiet caddy; then
        unfinished 'Caddy, the web server in front of the workbench, does not run, so nobody can reach it.' "$caddy_log"
    fi
    exit 1
fi
# update.sh can return early for an already selected revision. Finish a launch
# interrupted between switching that revision and starting its services.
# Starting an active systemd service leaves its existing process alone.
systemctl enable --now ai-workspace
for _ in $(seq 1 60); do
    curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1 && break
    sleep 1
done
curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null
systemctl enable --now ai-workspace-worker ai-workspace-update.timer
# Stopped by uninstall.sh, the updater would not turn the button's unit on again.
if [[ -f /etc/systemd/system/ai-workspace-update.path ]]; then systemctl enable --now ai-workspace-update.path; fi
if [[ -f /etc/systemd/system/ai-workspace-runner.service ]]; then systemctl enable --now ai-workspace-runner || echo 'The operations runner did not start; monitoring stays paused.'; fi

# On a host that runs. Each way to stop in between can be finished by running
# the installer again, with or without the options. Until then what is there
# works, also after a restart of the server: Cloudflare's token goes last, once
# nothing needs it any more.
caddy_at_boot=true
switch_front() {
    local release before=''
    release=$(readlink -f /opt/ai-workspace/current)
    record 'front door pending'
    ! there "$front_file" || before=$(cat "$front_file")
    [[ $front == "$front_now" ]] || write_front keep
    if [[ $front == external ]]; then
        remove_caddy
        systemctl daemon-reload
        write_front
        forget 'front door pending'
        echo "The workbench's own Caddy is gone. Your web server now has to answer for $app_host and *.$preview_host."
        return 0
    fi
    [[ $(whose_caddy) == ours ]] || unfinished "the Caddy on this server is not known as the workbench's, so it stays as it is." "See why: sudo cat $caddy_service"
    replace "$release/deploy/caddy.service" "$caddy_service"
    install_caddyfile "$release" "$front"
    systemctl daemon-reload
    if systemctl restart caddy; then
        systemctl enable caddy || caddy_at_boot=false
        [[ $front == cloudflare ]] || write_front
        forget 'front door pending'
        echo "Caddy now runs with --tls $front."
        return 0
    fi
    # The one before served until a moment ago, so it goes on.
    if [[ $front != "$front_now" && $front_now != external ]]; then
        install_caddyfile "$release" "$front_now"
        ( umask 077; echo "$before" > "$front_file.next"; mv -f "$front_file.next" "$front_file" )
        if systemctl restart caddy; then
            forget 'front door pending'
            unfinished "Caddy does not start with --tls $front, so it runs with --tls $front_now again." "$caddy_log"
        fi
    fi
    unfinished "Caddy does not start with --tls $front, so nobody can reach the workbench." "$caddy_log"
}
if [[ $switching == true ]]; then
    exec 9> /var/lib/ai-workspace-update/lock
    flock 9
    switch_front
    flock -u 9
    exec 9>&-
elif [[ $front != external ]]; then
    systemctl enable --now caddy || caddy_at_boot=false
fi
if [[ $front != external ]]; then
    systemctl is-active --quiet caddy \
        || unfinished 'Caddy, the web server in front of the workbench, does not run, so nobody can reach it.' "$caddy_log"
    [[ $caddy_at_boot == true ]] \
        || unfinished 'Caddy runs, but could not be set to start with this server, so after a restart nobody could reach the workbench.' 'See why: sudo systemctl enable caddy'
fi

# Whether session containers reach the worker's gateway is tested, from a
# container on a network made as theirs are (server/runtime/prepare.ts).
execution_dir=$(sed -n 's/^EXECUTION_DIR=//p' /etc/ai-workspace/worker.env | head -1)
installation_id=$(printf %s "${execution_dir:-/var/lib/workspace-executions/workbench}" | sha256sum | cut -c1-12)
# With its label, so uninstall.sh finds what a killed installer left.
test_name=workbench-gateway-test-$installation_id test_label=workbench.installation=$installation_id
# Succeeds only once Docker says that neither is there any more.
end_gateway_test() { # again while Docker still attaches the container, as after an interruption
    local ours=(--quiet --filter "name=$test_name" --filter "label=$test_label") containers networks
    for _ in $(seq 1 10); do
        if containers=$(docker ps --all "${ours[@]}" 2>/dev/null) && networks=$(docker network ls "${ours[@]}" 2>/dev/null); then
            [[ -n $containers$networks ]] || return 0
            # shellcheck disable=SC2086 # One ID per line.
            { [[ -z $containers ]] || docker rm --force $containers; [[ -z $networks ]] || docker network rm $networks; } >/dev/null 2>&1 || true
        fi
        sleep 1
    done
    echo "The test's container or network may still be in Docker, as $test_name. The next run of the installer removes what carries this installation's label." >&2
    return 1
}
test_gateway() {
    local reply status=0 causes=() ended=true
    # No other run or update meanwhile: one would remove this test's container,
    # or restart the worker.
    exec 9> /var/lib/ai-workspace-update/lock
    flock 9
    for _ in $(seq 1 30); do
        status=0
        curl -sS -o /dev/null --noproxy '*' --max-time 2 http://127.0.0.1:3081 2>/dev/null || status=$?
        (( status != 0 )) || break
        sleep 1
    done
    (( status == 0 )) || unfinished "the worker does not answer on this server itself (port 3081). Not tested: whether session containers reach it." \
        'Its log: sudo journalctl -u ai-workspace-worker -n 50'
    end_gateway_test || unfinished "what an earlier test left in Docker could not be removed. Not tested: whether session containers reach the worker's gateway (port 3081)." \
        "See what uses it: sudo docker network inspect $test_name"
    # Docker may still make what an interrupted command asked it for.
    trap 'sleep 2; end_gateway_test' EXIT
    reply=$(docker network create --label "$test_label" "$test_name" 2>&1) \
        || unfinished "Docker could not make a network for the test. Not tested: whether session containers reach the worker's gateway (port 3081)." "Docker says: $reply"
    # Docker can be set to give every container a proxy, whose answer is not the worker's.
    reply=$(docker run --rm --name "$test_name" --label "$test_label" --network "$test_name" --add-host host.docker.internal:host-gateway \
        workspace-agent:local curl -sS -o /dev/null --noproxy '*' --max-time 5 --retry 3 --retry-delay 2 --retry-connrefused http://host.docker.internal:3081 2>&1) || status=$?
    end_gateway_test || ended=false
    trap - EXIT
    exec 9>&-
    reply=$(tail -1 <<< "$reply")
    reply=${reply:-it ended with exit status $status and said nothing}
    case $status in
        0)
            echo "Tested: a container reaches the worker's gateway (port 3081)."
            [[ $ended == true ]] || unfinished 'what the test made in Docker could not be removed.' "See what uses it: sudo docker network inspect $test_name"
            return 0 ;;
        12[567]) unfinished "Docker could not run the test's container. Not tested: whether session containers reach the worker's gateway (port 3081)." "Docker says: $reply" ;;
        7|28) causes=("Likely cause: this server's firewall. It must let in TCP 3081 from 172.16.0.0/12, where session containers are.") ;;
        52|56) causes=('Likely cause: the worker refuses them. WORKER_PEERS must be 172.16.0.0/12, as its service sets it: systemctl cat ai-workspace-worker; sudo grep WORKER_PEERS /etc/ai-workspace/worker.env') ;;
    esac
    (( ${#denials[@]} == 0 )) || causes+=('Rules of this server that deny connections, any of which may be why:' "${denials[@]/#/    }")
    unfinished "a container cannot reach the worker's gateway (port 3081), which agents need: $reply" "${causes[@]}"
}
test_gateway

# What a web server of the owner's does is tested too, not read from its
# configuration: through the public hostnames, or if those lead nowhere from
# here, as behind a router that does not lead back, on this server itself.
proxy_note=''
test_proxy() {
    local instance said status=0 tester
    tester=$(readlink -f /opt/ai-workspace/current)/deploy/check-proxy.py
    instance=$(curl -fsS --noproxy '*' --max-time 5 http://127.0.0.1:3000/api/front-door | sed -n 's/.*"instance":"\([0-9a-f-]*\)".*/\1/p') || true
    [[ -n $instance ]] || unfinished 'the application does not answer the question that tells it from another one (http://127.0.0.1:3000/api/front-door). Not tested: whether your web server leads to it.' \
        'Its log: sudo journalctl -u ai-workspace -n 50'
    said=$(python3 "$tester" --app "$app_host" --preview "$preview_host" --instance "$instance") || status=$?
    if (( status == 3 )); then
        proxy_note='Not tested: whether the hostnames lead to your web server, since this server could not connect to them.'
        status=0
        echo "$said"
        said=$(python3 "$tester" --app "$app_host" --preview "$preview_host" --instance "$instance" --connect 127.0.0.1) || status=$?
        echo "On this server itself (127.0.0.1):"
    fi
    echo "$said"
    case $status in
        0) ;;
        4) proxy_note+=${proxy_note:+$'\n'}"Not tested: the certificate for previews (see above). Once there is a session with a preview, open it." ;;
        3) unfinished "nothing answers on port 443 for the workbench's hostnames, so nobody can reach it." "[person] Set up your web server for both: $behind" ;;
        *) unfinished 'your web server does not lead to the workbench as it must (the lines marked FAILED above).' \
            "[person] Compare its configuration with $behind" "Test it again without the installer: sudo python3 $tester --app $app_host --preview $preview_host" ;;
    esac
}
[[ $front != external ]] || test_proxy

code_file=/var/lib/ai-workspace/workbench/setup-code
for _ in $(seq 1 30); do [[ -f $code_file ]] && break; sleep 1; done
echo
if [[ -f $code_file ]]; then
    echo "Finish setup in your browser: https://$app_host/setup#code=$(tr -d '\n' < "$code_file")"
    [[ $front != cloudflare ]] || echo 'The first certificate can take a minute after DNS points here.'
else
    echo "The services run. The workspace's address is https://$app_host."
fi
if [[ $front == on-demand ]]; then
    echo '[person] Certificates wait for DNS: both names must lead to this server first. Where the DNS of the domain is managed, add an A record (and AAAA for IPv6) for:'
    echo "    $app_host"
    echo "    *.$preview_host"
    echo "Verify: getent ahosts $app_host; getent ahosts test.$preview_host"
    echo "Then:   curl -fsS https://$app_host/api/health    # within a minute or so"
    echo "If DNS was not there yet when Caddy started, it tries again at longer and longer intervals. To try at once: sudo systemctl restart caddy"
fi
if [[ $front == external ]]; then
    [[ -z $proxy_note ]] || echo "$proxy_note"
    echo 'Not tested: whether your web server can be reached from outside, which this server cannot see itself. From another machine, with a checkout of the repository:'
    echo "    python3 deploy/check-proxy.py --app $app_host --preview $preview_host"
else
    echo 'Not tested: whether ports 80 and 443 can be reached from outside, which this server cannot see itself. From another machine:'
    echo "    $outside_test"
fi
if (( ${#denials[@]} )); then
    echo 'If they cannot, one of these rules of this server may be why:'
    printf '    %s\n' "${denials[@]}"
fi
echo 'It updates as Settings → System says: follow releases or main, automatically or with Update now.'
