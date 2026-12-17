#!/usr/bin/env bash
# Keeps a hosted installation on its repository's releases, or on its main. The
# timer runs this every half hour, and the owner's Update now button starts it
# through ai-workspace-update.path: when there is a newer one, it builds and tests the new revision as
# the application user, updates the pinned host tools, lets running agent
# turns finish, switches releases and checks health. Anything that fails
# before the switch leaves the running release alone; a release that does
# not become healthy is rolled back with its data. The worker keeps the agent
# image and harness CLIs current itself.
#
#   bash update.sh                 follow it (what the timer and the button run)
#   bash update.sh --now           also install when updates are manual, and
#                                  retry a revision that failed before
#   bash update.sh --source DIR    deploy a reviewed checkout instead
#
# Data migrated by newer code refuses older code, so a revision that does not
# contain the running one is never installed, except with --source.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
source_repo=/opt/ai-workspace/source
releases=/opt/ai-workspace/releases
state=/var/lib/ai-workspace-update
data=/var/lib/ai-workspace/workbench
notice_file=/var/lib/ai-workspace/host-update.json
database=$data/workbench.sqlite
# Left by the application when the owner presses Update now. It counts as
# --now, and every press gets an answer in the notice. Only its existence
# matters: the application owns this directory, so nothing here reads it.
request=$data/update-requested
manual='' now=false
while (( $# )); do
    case $1 in
        --source) manual=$(cd "$2" && pwd); shift 2 ;;
        --now) now=true; shift ;;
        *) echo 'Usage: update.sh [--now] [--source /path/to/reviewed/checkout]' >&2; exit 1 ;;
    esac
done
install -d -m 0700 "$state"
exec 9> "$state/lock"
# A request waits its turn: leaving now would keep it on disk and start this
# service again at once. --now waits too, since its caller expects the result.
# The timer has another chance in half an hour.
if [[ $now == true || ( -z $manual && -e $request ) ]]; then
    flock -n 9 || { echo 'Another update is running; waiting for it to finish.'; flock 9; }
else
    flock -n 9 || { echo 'Another update is running.'; exit 0; }
fi
# Noted and removed before anything below can stop this run, the check of
# caddy.env above all: ai-workspace-update.path starts this service for as long as
# the file is there, so a run that stops and leaves it would be started again at
# once, over and over until systemd gives up.
requested=false
if [[ -z $manual && -e $request ]]; then
    requested=true now=true
    rm -f "$request"
fi
# The owner's choices in Settings, which work the same way: the application
# can choose between this repository's main and its release tags, nothing else.
# A host without these files follows main and installs updates by itself. They
# are read under the lock, which install.sh holds while it changes them and the
# repository.
channel=main automatic=true
[[ ! -e $data/follow-releases ]] || channel=release
[[ ! -e $data/manual-updates ]] || automatic=false

# shellcheck source=deploy/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
log() { echo "[update] $*"; }
# A failure names its step and keeps the tail of its output, so the workbench
# can start a session in the project of this origin that fixes it.
notice() { # status revision message [step] [output file]
    [[ $1 == running ]] && in_progress=true || in_progress=false
    python3 - "$notice_file" "$1" "$2" "$3" "${4:-}" "${5:-}" "$(git_source remote get-url origin 2>/dev/null || true)" <<'PY'
import json, os, re, shutil, sys, datetime
path, status, revision, message, step, output, remote = sys.argv[1:]
notice = {"status": status, "revision": revision, "message": message[:1000],
          "at": datetime.datetime.now(datetime.timezone.utc).isoformat()}
if step:
    notice["step"] = step
if remote:
    notice["remote"] = re.sub(r"^(\w+://)[^/@]+@", r"\1", remote)[:500]
if output and os.path.isfile(output):
    with open(output, errors="replace") as source:
        notice["log"] = source.read()[-8000:]
temporary = path + ".tmp"
with open(temporary, "w") as out:
    json.dump(notice, out)
# Update output stays with the application's user.
try:
    shutil.chown(temporary, group="workspace")
    os.chmod(temporary, 0o640)
except (LookupError, OSError):
    os.chmod(temporary, 0o644)
os.replace(temporary, path)
PY
}
# These notices describe how things stand rather than what a run did.
standing() { grep -qsE '"status": "(available|waiting)"' "$notice_file"; }
# How things stand, written once and not at every run of the timer, which would
# show a dismissed notice again. A press is always answered.
report() { # status revision message [step] [output file]
    log "$3"
    if [[ $requested != true ]] && python3 - "$notice_file" "${@:1:3}" <<'PY'
import json, sys
path, *expected = sys.argv[1:]
try:
    with open(path) as source:
        notice = json.load(source)
except (OSError, ValueError):
    sys.exit(1)
sys.exit([notice.get(key) for key in ("status", "revision", "message")] != expected)
PY
    then return 0; fi
    notice "$@"
}
data_version() { if [[ -f $database ]]; then sqlite3 -readonly "$database" 'PRAGMA user_version;'; else echo 0; fi; }
healthy() {
    for _ in $(seq 1 60); do
        curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1 && return 0
        sleep 1
    done
    return 1
}
git_source() {
    local key=/etc/ai-workspace/deploy-key
    if [[ -f $key ]]; then
        GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" git -C "$source_repo" "$@"
    else
        git -C "$source_repo" "$@"
    fi
}

# The unit behind the Update now button. A rollback can return to a release
# that predates it, so a missing file is fine and it is not in switch's list.
# The running release's updater sets it up even if main has not moved since
# an older updater deployed that release.
request_unit() {
    local unit=$1/deploy/ai-workspace-update.path target=/etc/systemd/system/ai-workspace-update.path
    [[ -f $unit ]] && ! cmp -s "$unit" "$target" || return 0
    install -m 0644 "$unit" "$target" && systemctl daemon-reload \
        && systemctl enable --now --quiet ai-workspace-update.path
}

current=$(readlink -f /opt/ai-workspace/current 2>/dev/null || true)
running_revision=$(cat "$current/.revision" 2>/dev/null || true)
here=${running_revision:-0000000}
# A release is called by its tag, and main by its short revision.
running_name=${here:0:7}
[[ $channel == main ]] || running_name=$(cat "$current/.version" 2>/dev/null || echo "$running_name")
# A progress notice that ends without a result would stay on screen.
in_progress=false
finish() {
    local code=$?
    if [[ $in_progress == true ]]; then
        notice failed "${revision:-$here}" "The update stopped unexpectedly (exit code $code); see journalctl -u ai-workspace-update." host || true
    fi
}
trap finish EXIT
# Before everything else, also while updates are paused: every installation has
# caddy.env, and one without it is not touched until somebody looks at it. Read
# once, so one run never treats the same Caddy in two ways.
front_lost="$front_file is missing, cannot be read, or has a choice this version does not know"
if ! front=$(front_door 2> "$state/front.log"); then
    cat "$state/front.log" >&2
    report failed "$here" "$front_lost, so the workbench stays on $running_name. Nothing is updated until that file is back." host "$state/front.log"
    exit 1
fi
if grep -qsF "$front_lost" "$notice_file"; then
    notice current "$here" "$front_file is back, so updates go on as before."
fi
# This run holds the lock, so a notice still in progress outlived its run (a reboot, say).
if grep -qs '"status": "running"' "$notice_file"; then
    notice skipped "$here" "The last update was interrupted before it finished."
fi
[[ -z $current ]] || request_unit "$current" || log 'Could not set up the Update now button.'
# The owner can pause updates; a reviewed checkout is still deployed on request.
if [[ -z $manual && -e $data/updates-paused ]]; then
    echo 'Updates are paused.'
    [[ $requested != true ]] || notice skipped "$here" "Updates are paused, so the workbench stays on $running_name."
    exit 0
fi
# Where the proxy is the owner's, nothing named Caddy on this host is the
# workbench's, and no line below touches one.
caddy_lost='What is in front of the workbench could not be established'
if ! own_caddy=$(managed_caddy "$front" 2> "$state/front.log"); then
    cat "$state/front.log" >&2
    report failed "$here" "$caddy_lost, so it stays on $running_name." host "$state/front.log"
    exit 1
fi
if grep -qsF "$caddy_lost" "$notice_file"; then
    notice current "$here" 'What is in front of the workbench is known again, so updates go on as before.'
fi
caddy_unit=(caddy)
[[ $own_caddy == true ]] || caddy_unit=()
# The release that introduced the operations runner was delivered by the update
# script before it, which didn't know about it. This is the first run that does,
# whether or not main has moved since. The application restarts briefly to read
# the runner's token; agent turns ride that out, as they do any short restart.
if [[ -f $current/deploy/ai-workspace-runner.service && ! -f /etc/systemd/system/ai-workspace-runner.service ]]; then
    log 'Setting up the operations runner.'
    # shellcheck source=deploy/lib.sh
    source "$current/deploy/lib.sh"
    # A problem here costs monitoring only, and never stops the update below.
    if ensure_runner && install -m 0644 "$current/deploy/ai-workspace-runner.service" /etc/systemd/system/; then
        systemctl daemon-reload
        systemctl restart ai-workspace || log 'The application did not restart for the runner.'
        if healthy; then
            systemctl enable --quiet --now ai-workspace-runner || log 'The operations runner did not start.'
        fi
    else
        log 'The operations runner could not be set up; monitoring stays paused.'
    fi
fi
version=''
if [[ -n $manual ]]; then
    revision=$(git -C "$manual" rev-parse HEAD 2>/dev/null || echo 0000000)
else
    # Only a host without a release has no revision. On any other, an unknown one
    # could be newer than the target, so it must not pass for a first install.
    if [[ -z $running_revision && ( -L /opt/ai-workspace/current || -e /opt/ai-workspace/current ) ]]; then
        report waiting "$here" "The running revision could not be read from /opt/ai-workspace/current/.revision, and updates never go back, so nothing is installed. The workbench checks again at the next update. If this stays, restore that file with the commit the host runs, or deploy a reviewed checkout with update.sh --source."
        exit 1
    fi
    if [[ $channel == release ]]; then
        what='the releases' fetch=(--prune --no-tags origin "${release_refspecs[@]}")
    else
        what=main fetch=(origin main)
    fi
    [[ $requested != true ]] || notice running "$here" "Checking $what for updates…"
    if ! git_source fetch --quiet "${fetch[@]}" 2> "$state/fetch.log"; then
        cat "$state/fetch.log" >&2
        [[ $requested != true ]] || notice failed "$here" "Could not fetch $what, so the workbench stays on $running_name." fetch "$state/fetch.log"
        exit 1
    fi
    if [[ $channel == release ]]; then
        read -r version revision <<< "$(latest_release "$source_repo")"
        if [[ -z $version ]]; then
            report waiting "$here" "No release to install: the repository has no vMAJOR.MINOR.PATCH tag on its main, so the workbench stays on $running_name. To follow main instead, change Follow in Settings → System. $fork_tags"
            exit 0
        fi
        name=$version
    else
        revision=$(git_source rev-parse FETCH_HEAD)
        name=${revision:0:7}
    fi
    if [[ $revision == "$running_revision" ]]; then
        # The running commit may have been tagged after it was deployed.
        [[ -z $version || $version == "$(cat "$current/.version" 2>/dev/null)" ]] || echo "$version" > "$current/.version"
        if [[ $requested == true ]] || standing; then
            if [[ -n $version ]]; then
                notice current "$revision" "Already up to date: $version is the latest release."
            else
                notice current "$revision" "Already up to date: main is still at $name."
            fi
        fi
        exit 0
    fi
    if [[ -n $running_revision ]] && ! git_source merge-base --is-ancestor "$running_revision" "$revision" 2>/dev/null; then
        if [[ $channel == main ]]; then
            report waiting "$here" "main is at $name, which does not contain the running revision ${here:0:7}, and updates never go back. The workbench waits until main contains it. This follows a rewritten main, a move to another repository, or a deployment with --source."
        elif git_source merge-base --is-ancestor "$revision" "$running_revision" 2>/dev/null; then
            report waiting "$here" "The running revision ${here:0:7} is newer than the latest release, $name, and updates never go back. The workbench waits for a release that contains it. In a fork with its own commits, that is a release you tag there; or follow main in Settings → System."
        else
            report waiting "$here" "The latest release, $name, does not contain the running revision ${here:0:7}, and updates never go back. The workbench waits for a release that does. In a fork with its own commits, the original repository's releases never will: tag your own there, or follow main in Settings → System."
        fi
        exit 0
    fi
    if [[ $now != true && $revision == "$(cat "$state/failed-revision" 2>/dev/null)" ]]; then
        if [[ $channel == main ]]; then
            log "Main is still at $name, which failed before; waiting for a newer revision."
        else
            log "$name is still the latest release, which failed before; waiting for a newer one."
        fi
        # The failure keeps its own notice, with the log. Only what says how things
        # stood before it is out of date, as after a newer release was withdrawn.
        what=release
        [[ $channel == release ]] || what='revision of main'
        ! standing || report waiting "$here" "The latest $what, $name, failed to install before, so the workbench stays on $running_name and waits for a newer one. Update now in Settings → System tries it again."
        exit 0
    fi
    if [[ $now != true && $automatic != true ]]; then
        report available "$revision" "Workbench $name is available. Install it with Update now in Settings → System."
        exit 0
    fi
fi
short=${revision:0:7}
name=${version:-$short}
release_id=$(date -u +%Y%m%dT%H%M%S%NZ)-$short
release="$releases/$release_id"
log "Preparing $name as $release_id."
notice running "$revision" "Preparing $name…"
install -d -m 0755 "$releases"
mkdir "$release"
if [[ -n $manual ]]; then
    tar -C "$manual" --exclude=.git --exclude=node_modules --exclude=.env --exclude='.env.*' --exclude=.local \
        --exclude=data --exclude=executions --exclude=repositories --exclude=dist -cf - . | tar -C "$release" -xf -
else
    git_source archive "$revision" | tar -C "$release" -xf -
fi
echo "$revision" > "$release/.revision"
[[ -z $version ]] || echo "$version" > "$release/.version"
failed() { # message step [output file]: nothing switched yet, so the running release stays
    log "$1"
    rm -rf "$release"
    [[ -n $manual ]] || echo "$revision" > "$state/failed-revision"
    notice failed "$revision" "Update to $name did not start: $1 The workbench keeps running $running_name." "$2" "${3:-}"
    exit 1
}

# One from before this choice would put its own Caddy, set up for Cloudflare, in
# place of what is there. Only --source can select one.
if [[ $front != cloudflare ]] && ! grep -qs '^front_door()' "$release/deploy/lib.sh"; then
    failed "It is from before --tls on-demand and --proxy external, and this host uses $front." host
fi
# Host tools the new revision pins. Node is installed beside the running one.
# shellcheck source=deploy/versions.env
source "$release/deploy/versions.env"
# shellcheck source=deploy/lib.sh
source "$release/deploy/lib.sh"
previous_node=$(readlink /opt/ai-workspace/node 2>/dev/null || true)
install_node "$NODE_VERSION" || failed "Node.js $NODE_VERSION could not be installed." host
chown -R workspace:workspace "$release"
notice running "$revision" "Building and testing $name…"
# shellcheck disable=SC2016 # $1 expands in the inner shell.
if ! runuser -u workspace -- env "PATH=$tools_path" sh -c 'cd "$1" && npm ci --no-audit --no-fund && npm run build && npm test' sh "$release" > "$state/build.log" 2>&1; then
    tail -40 "$state/build.log" >&2
    [[ -z $previous_node ]] || use_node "$previous_node"
    failed "Its build or tests failed (see $state/build.log)." test "$state/build.log"
fi
chown -R root:root "$release"
install_gh "$GH_VERSION" || log "gh $GH_VERSION could not be installed; keeping the current gh."
# Another file there means another Caddy, which only a restart puts to use.
caddy_binary() { stat -c '%i %Y' /usr/local/bin/caddy 2>/dev/null || true; }
caddy_before=$(caddy_binary)
[[ $own_caddy == false ]] || build_caddy "$CADDY_VERSION" "$CADDY_CLOUDFLARE_VERSION" "$XCADDY_VERSION" "$GO_IMAGE" \
    || log "Caddy $CADDY_VERSION could not be built; keeping the current Caddy."

# Agent turns finish first: the worker claims nothing new and exits when idle.
if systemctl is-active --quiet ai-workspace-worker; then
    log 'Waiting for running agent turns to finish…'
    notice running "$revision" "$name passed its tests. Waiting for running agent turns to finish before restarting…"
    systemctl kill --kill-whom=main --signal=SIGUSR2 ai-workspace-worker
    while systemctl is-active --quiet ai-workspace-worker; do sleep 5; done
fi
# Asked again, since the build and running turns can take hours.
if [[ $(managed_caddy "$front" 2> "$state/front.log") != "$own_caddy" ]]; then
    systemctl start ai-workspace-worker || true
    failed "Its Caddy would replace one that is no longer known as the workbench's." host "$state/front.log"
fi
notice running "$revision" "Restarting on $name…"
# A worker that crashed while draining may be restarting; its turns resume later.
# The runner kept monitoring meanwhile, and stops just before the application.
systemctl stop ai-workspace-runner 2>/dev/null || true
systemctl stop ai-workspace-worker ai-workspace 2>/dev/null || true
version_before=$(data_version)
previous=$current
switch() {
    ln -sfn "$1" /opt/ai-workspace/current.next
    mv -Tf /opt/ai-workspace/current.next /opt/ai-workspace/current
    install_units "$1/deploy/ai-workspace.service" "$1/deploy/ai-workspace-worker.service" \
        "$1/deploy/ai-workspace-update.service" "$1/deploy/ai-workspace-update.timer"
    # A release from before the operations runner has no unit, and no routes for it.
    if [[ -f $1/deploy/ai-workspace-runner.service ]]; then
        install_units "$1/deploy/ai-workspace-runner.service"
    else
        systemctl disable --quiet ai-workspace-runner 2>/dev/null || true
        rm -f /etc/systemd/system/ai-workspace-runner.service
    fi
    if [[ $own_caddy == true ]]; then
        replace "$1/deploy/caddy.service" "$caddy_service"
        install_caddyfile "$1" "$front"
    fi
    systemctl daemon-reload
    request_unit "$1" || log 'Could not set up the Update now button.'
}
# Monitoring is never a reason for an update to fail.
start_runner() {
    if [[ -f /etc/systemd/system/ai-workspace-runner.service ]]; then
        { systemctl enable --quiet ai-workspace-runner && systemctl start ai-workspace-runner; } \
            || log 'The operations runner did not start; monitoring stays paused.'
    fi
}
switch "$release"
# Before the application starts, so it reads the runner's credential.
ensure_runner || log 'The operations runner could not be set up; monitoring stays paused.'
# The application shows the latest notice from the moment it starts.
notice updated "$revision" "Workbench updated to $name."
systemctl start ai-workspace
if ! healthy; then
    log "Release $release_id did not become healthy; rolling back."
    systemctl stop ai-workspace
    journalctl -u ai-workspace -n 40 --no-pager > "$state/start.log" 2>&1 || true
    cat "$state/start.log" >&2
    if [[ -n $previous ]]; then
        switch "$previous"
        [[ -z $previous_node ]] || use_node "$previous_node"
        # The new code never became ready, so nothing wrote to the migrated data since its copy.
        if (( $(data_version) > version_before )) && [[ -f $database.pre-v$version_before ]]; then
            rm -f "$database-wal" "$database-shm"
            cp "$database.pre-v$version_before" "$database"
            chown workspace:workspace "$database"
        fi
        [[ -n $manual ]] || echo "$revision" > "$state/failed-revision"
        notice failed "$revision" "Update to $name did not start and was rolled back to $running_name." health "$state/start.log"
        systemctl start ai-workspace
        if healthy; then
            systemctl start ai-workspace-worker
            start_runner
        fi
    fi
    exit 1
fi
rm -f "$state/failed-revision"
systemctl enable --quiet ai-workspace ai-workspace-worker "${caddy_unit[@]}" ai-workspace-update.timer
systemctl start ai-workspace-worker
start_runner
if [[ $own_caddy == false ]]; then :
elif [[ $(caddy_binary) != "$caddy_before" ]]; then
    systemctl restart caddy
else
    systemctl reload-or-restart caddy
fi
# The running and previous releases and Node.js versions stay; older ones go.
mapfile -t old < <(find "$releases" -mindepth 1 -maxdepth 1 -type d | sort | head -n -3)
for dir in "${old[@]}"; do
    [[ $dir == "$release" || $dir == "$previous" ]] || rm -rf "$dir"
done
# Earlier installers tagged an agent image per release; services use only
# workspace-agent:local, and the worker prunes images no container uses.
{ docker image ls --format '{{.Tag}}' workspace-agent 2>/dev/null || true; } | { grep -E '^[0-9]{8}T[0-9]{6}Z$' || true; } | while read -r tag; do
    docker image rm "workspace-agent:$tag" >/dev/null || true
done
# Only the workbench's own directory: any Node.js elsewhere is the host's.
for dir in "$tools_dir"/node-v* "$tools_dir"/.download.*; do
    [[ $dir == "$(readlink /opt/ai-workspace/node)" || $dir == "$previous_node" ]] || rm -rf "$dir"
done
log "Running $name ($release_id)."
