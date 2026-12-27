# shellcheck shell=bash
# Shared by install.sh and update.sh; sourced, never run. Each step is
# idempotent: it changes nothing when the pinned version is already in place.
set -euo pipefail
host_arch() {
    case $(dpkg --print-architecture) in
        amd64) echo amd64 ;;
        arm64) echo arm64 ;;
        *) echo 'Only amd64 and arm64 hosts are supported.' >&2; return 1 ;;
    esac
}
# Where a checkout keeps the origin's main and release tags: refs of their own,
# so tags deleted or moved there follow. For `git fetch --prune --no-tags origin`.
# shellcheck disable=SC2034 # Used by the scripts that source this file.
release_refspecs=('+refs/heads/main:refs/remotes/origin/main' '+refs/tags/v*:refs/workbench/releases/v*')
# The newest release among them, as "TAG COMMIT", or nothing: the highest tag
# vMAJOR.MINOR.PATCH, without a suffix, whose commit is on main. install.sh has
# the same function, because it selects a version before it reads any of its files.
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
# Why a fork often has no release, for the messages that offer main instead.
# shellcheck disable=SC2034
fork_tags="In a fork this is normal: GitHub copies and syncs branches, not tags. To copy them, in a clone of the fork that has the original repository as the remote 'upstream': git fetch upstream --tags && git push origin --tags"
# The workbench's own Node.js and GitHub CLI. They lie apart from the host's:
# earlier versions used /opt/node, /usr/bin/node and /usr/local/bin/gh, which
# are left alone, also because a release from then still runs on them.
# tools_dir is also how install.sh recognises a version that keeps to this.
tools_dir=/opt/ai-workspace/tools
# Services and builds find them first on this PATH; the units have the same.
tools_path=/opt/ai-workspace/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# Points the commands at one of the releases below tools_dir.
use_node() { # directory
    local tool
    install -d -m 0755 /opt/ai-workspace /opt/ai-workspace/bin
    ln -sfn "$1" /opt/ai-workspace/node.next && mv -Tf /opt/ai-workspace/node.next /opt/ai-workspace/node
    for tool in node npm npx; do ln -sfn "/opt/ai-workspace/node/bin/$tool" "/opt/ai-workspace/bin/$tool"; done
}
# The updater of a version from before this ends by deleting every /opt/node-v*
# but its own. It reads this file first, so nothing that does may delete one.
rm() {
    local path
    for path in "$@"; do
        [[ $path != /opt/node-v* ]] || return 0
    done
    command rm "$@"
}
# Installs an exact Node.js release beside earlier ones and uses it. A rollback
# goes back with use_node; old releases stay until pruned.
install_node() {
    local version=$1 arch node_arch dir tmp tarball
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid Node.js version $version" >&2; return 1; }
    arch=$(host_arch); node_arch=$([[ $arch == amd64 ]] && echo x64 || echo arm64)
    dir="$tools_dir/node-v$version-linux-$node_arch"
    if [[ ! -x $dir/bin/node ]]; then
        install -d -m 0755 /opt/ai-workspace "$tools_dir"
        tmp=$(mktemp -d "$tools_dir/.download.XXXXXX") || return 1
        tarball="node-v$version-linux-$node_arch.tar.xz"
        curl -fsS "https://nodejs.org/dist/v$version/$tarball" -o "$tmp/$tarball"
        curl -fsS "https://nodejs.org/dist/v$version/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
        (cd "$tmp" && awk -v name="$tarball" '$2 == name' SHASUMS256.txt | sha256sum --check --status) \
            || { rm -rf "$tmp"; echo "Node.js $version failed its checksum" >&2; return 1; }
        # Moved into place whole, so an interruption leaves no half a release.
        { tar -xJf "$tmp/$tarball" --no-same-owner -C "$tmp" && rm -rf "$dir" && mv "$tmp/${dir##*/}" "$dir"; } \
            || { rm -rf "$tmp"; echo "Node.js $version could not be unpacked" >&2; return 1; }
        rm -rf "$tmp"
    fi
    use_node "$dir"
    # An update script from before this runs npm from its own PATH right after.
    export PATH="/opt/ai-workspace/bin:$PATH"
}
install_gh() {
    local version=$1 arch tmp tarball gh=/opt/ai-workspace/bin/gh
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid gh version $version" >&2; return 1; }
    if [[ -x $gh ]] && [[ $("$gh" --version) == "gh version $version "* ]]; then return 0; fi
    arch=$(host_arch); tmp=$(mktemp -d)
    tarball="gh_${version}_linux_$arch.tar.gz"
    curl -fsSL "https://github.com/cli/cli/releases/download/v$version/$tarball" -o "$tmp/$tarball"
    curl -fsSL "https://github.com/cli/cli/releases/download/v$version/gh_${version}_checksums.txt" -o "$tmp/checksums.txt"
    (cd "$tmp" && awk -v name="$tarball" '$2 == name' checksums.txt | sha256sum --check --status) \
        || { rm -rf "$tmp"; echo "gh $version failed its checksum" >&2; return 1; }
    tar -xzf "$tmp/$tarball" -C "$tmp"
    install -d -m 0755 /opt/ai-workspace /opt/ai-workspace/bin
    install -m 0755 "$tmp/gh_${version}_linux_$arch/bin/gh" "$gh.next"
    mv -f "$gh.next" "$gh"
    rm -rf "$tmp"
}
# Installs service units from a release. One from before the workbench had its
# own Node.js expects /usr/bin/node to be the link its installer made. Where it
# is not, as after restoring an old backup on a new host, the units are pointed
# at the workbench's own instead of replacing the host's.
install_units() { # unit file...
    local unit target
    for unit in "$@"; do
        target=/etc/systemd/system/${unit##*/}
        if grep -q '^ExecStart=/usr/bin/node ' "$unit" && [[ $(readlink /usr/bin/node 2>/dev/null) != /opt/node/bin/node ]]; then
            sed "s#^ExecStart=/usr/bin/node #Environment=PATH=$tools_path\nExecStart=/opt/ai-workspace/bin/node #" "$unit" > "$target.next"
            chmod 0644 "$target.next"
            mv -f "$target.next" "$target"
        else
            install -m 0644 "$unit" "$target"
        fi
    done
}
# The operations runner's user, directory and credential, for new and existing
# hosts. It has no Docker access, and only it can read its directory. A token
# already issued is never rotated, and the application's copy is the original.
# The runner also learns the workbench's address here, from the host's own
# configuration: passkey signatures must come from it, and the application
# can't tell the runner otherwise.
ensure_runner() {
    local config=${1:-/etc/ai-workspace} data=${2:-/var/lib/workspace-runner} token origin
    if ! id workspace-runner >/dev/null 2>&1; then
        # For uninstall.sh, as install.sh records what it adds.
        [[ ! -f /var/lib/ai-workspace-update/installed ]] || echo 'user workspace-runner' >> /var/lib/ai-workspace-update/installed
        useradd --system --home-dir "$data" --shell /usr/sbin/nologin workspace-runner
    elif [[ ! -d $data ]] && ! grep -qsxF 'user workspace-runner' /var/lib/ai-workspace-update/installed; then
        # The runner keeps production credentials, so no other account gets its name.
        echo "The user workspace-runner exists, but not from the workbench: it has no $data. The operations runner needs that name for a user of its own. [person] Your choice: rename it, or give it up if nothing uses it any more; then run the installer again. Look: getent passwd workspace-runner; ps -u workspace-runner" >&2
        return 1
    fi
    install -d -m 0700 -o workspace-runner -g workspace-runner "$data"
    token=$(sed -n 's/^RUNNER_TOKEN=\([a-f0-9]\{64\}\)$/\1/p' "$config/app.env" | head -1 || true)
    if [[ -z $token ]]; then
        token=$(sed -n 's/^RUNNER_TOKEN=\([a-f0-9]\{64\}\)$/\1/p' "$config/runner.env" 2>/dev/null | head -1 || true)
        [[ -n $token ]] || token=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
        printf 'RUNNER_TOKEN=%s\n' "$token" >> "$config/app.env"
    fi
    origin=$(sed -n 's/^APP_ORIGIN=\(https:\/\/[A-Za-z0-9.-]*\(:[0-9]*\)\{0,1\}\)$/\1/p' "$config/app.env" | head -1 || true)
    if ! grep -q "^RUNNER_TOKEN=$token\$" "$config/runner.env" 2>/dev/null \
        || ! grep -qx "RUNNER_APP_ORIGIN=$origin" "$config/runner.env" 2>/dev/null; then
        (
            umask 077
            cat > "$config/runner.env.next" <<EOF
NODE_ENV=production
WORKSPACE_URL=http://127.0.0.1:3000
RUNNER_TOKEN=$token
RUNNER_DIR=$data
RUNNER_APP_ORIGIN=$origin
EOF
            mv -f "$config/runner.env.next" "$config/runner.env"
        )
    fi
    chmod 0600 "$config/app.env" "$config/runner.env"
}
# This installation's ID in Docker's labels, as its worker computes it from the
# directory it works in (server/runtime.ts, server/worker.ts).
installation_id() { # worker.env
    local file=$1 directory
    # It holds a token, so nothing else of it is ever printed.
    if ! directory=$(sed -n 's/^EXECUTION_DIR=//p' "$file" | tail -n 1) || [[ $directory != /* ]]; then
        echo "$file could not be read or has no EXECUTION_DIR=/..., and only that says which of Docker's containers and volumes are this workbench's. [person] Put the line back; the installer writes EXECUTION_DIR=/var/lib/workspace-executions/workbench" >&2
        return 1
    fi
    directory=$(realpath -ms -- "$directory") || return 1
    printf %s "$directory" | sha256sum | cut -c1-16
}
# Sorts Docker's containers or volumes by whose they are, which only a label
# says: "mine" of these installations, "others" of another workbench on this
# Docker, and "unlabelled" for a workbench-* that does not say. That is no sign of
# somebody else's: containers got the label on 2026-10-15 and the volumes of
# caches, project data and the engine's client on 2026-12-16, and Docker cannot
# label what exists. Without an answer from Docker this fails.
by_owner() { # IDs, docker listing command
    local ids=$1 format='{{.Names}}' label listing line owner id fields
    shift
    [[ $1 != volume ]] || format='{{.Name}}'
    # The same labels as in uninstall.sh.
    for label in installation worker engine-template engine-spare engine-copy; do
        format+="|{{.Label \"workbench.$label\"}}"
    done
    mine=() others=() unlabelled=()
    listing=$(docker "$@" --format "$format") || { echo "No answer from: docker $*" >&2; return 1; }
    while IFS='|' read -r -a fields; do
        (( ${#fields[@]} )) || continue
        owner=''
        for label in "${fields[@]:1}"; do
            [[ -n $label ]] || continue
            owner=${owner:-others}
            for id in $ids; do
                # Containers of the worker itself have the whole ID, the rest its start.
                [[ $label != "$id" && $label != "${id:0:12}" ]] || owner=mine
            done
        done
        case $owner in
            mine) mine+=("${fields[0]}") ;;
            others) others+=("${fields[0]}") ;;
            *) [[ ${fields[0]} != workbench-* ]] || unlabelled+=("${fields[0]}") ;;
        esac
    done <<< "$listing"
}
# The functions from here to "end of the copies" are also in install.sh, and all
# but the last in uninstall.sh: both run before, or without, this file.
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
# end of the copies
lib_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# Whether the Caddy here is the workbench's to act on: "true", or "false" behind
# a web server of the owner's. Fails where the host is not what caddy.env says.
managed_caddy() { # what front_door says
    [[ $1 != external ]] || { echo false; return 0; }
    case $(whose_caddy) in
        ours) echo true; return 0 ;;
        none) echo "$front_file says that the workbench has its own Caddy, but $caddy_service is missing. To put it back, run the installer again: sudo bash /opt/ai-workspace/current/deploy/install.sh, with --app and --preview" >&2 ;;
        theirs) echo "$front_file says that the workbench has its own Caddy, but $caddy_service is not the workbench's, so it stays as it is. [person] If that Caddy is yours, the workbench can run behind it: run the installer again with --proxy external" >&2 ;;
    esac
    return 1
}
# Replaces a file in one step. It is prepared in the workbench's own directory:
# what else lies beside the target is not its to replace.
replace() { # file, target
    local next=/etc/ai-workspace/${2##*/}.next
    install -m 0644 "$1" "$next" && mv -f "$next" "$2"
}
# Comes before anything else of Caddy: puts the unit in place that makes the rest
# the workbench's, where there is no other Caddy.
claim_caddy() {
    local whose other
    whose=$(whose_caddy)
    [[ $whose != ours ]] || return 0
    [[ $whose != unreadable ]] || return 1
    other=$(other_caddy) || return 1
    if [[ -z $other ]]; then replace "$lib_dir/caddy.service" "$caddy_service"; return; fi
    echo "This server has a Caddy that is not the workbench's ($other), so it stays as it is." >&2
    return 1
}
# The configuration a release has for the workbench's own Caddy.
install_caddyfile() { # release, cloudflare or on-demand
    local file=$1/deploy/Caddyfile
    [[ $2 != on-demand ]] || file+=.on-demand
    install -d -m 0755 /etc/caddy && replace "$file" /etc/caddy/Caddyfile
}
# Which Caddy was built, in the directory that is about this host only. Earlier
# versions kept it at the second path, which is only ever read: nothing says who
# wrote the file there. The newer of the two counts, as after running such a
# version again.
caddy_built=/var/lib/ai-workspace-update/caddy-build
caddy_built_before=/usr/local/lib/caddy-build
# Caddy with the Cloudflare DNS module, built from source in a pinned Go
# container; Go verifies every module against its checksum database. A Go image
# this build demonstrably downloaded goes again afterwards, by its ID and
# unforced, if the tag is still all that refers to it. In doubt it stays. Docker
# has no atomic check-and-remove, so someone can still tag it in between; the
# worst case is pulling it again.
build_caddy() {
    local caddy=$1 dns=$2 xcaddy=$3 image=$4 arch out next built=$caddy_built found before pulled digest id='' status=0
    local want="caddy $caddy cloudflare $dns"
    claim_caddy || return 1
    [[ ! $caddy_built_before -nt $caddy_built ]] || built=$caddy_built_before
    if [[ -x /usr/local/bin/caddy && $(cat "$built" 2>/dev/null) == "$want" ]]; then return 0; fi
    arch=$(host_arch); out=$(mktemp -d)
    if ! found=$(docker image inspect --format '{{.Id}}' "$image" 2>&1) && [[ $found == *[Nn]'o such image'* ]]; then
        echo "Pulling $image to build Caddy…" >&2
        before=$(docker image ls --all --quiet --no-trunc) || before=unknown
        pulled=$(docker pull "$image") || status=$?
        # The ID of what this pull brought, unless Docker says that someone
        # else's was first or the image was there by another name.
        digest=$(sed -n 's/^Digest: //p' <<< "$pulled")
        if [[ $status == 0 && $before != unknown && -n $digest && $pulled == *'Downloaded newer image'* ]]; then
            id=$(docker image inspect --format '{{.Id}}' "${image%:*}@$digest" 2>/dev/null) || id=''
            [[ $before != *"$id"* ]] || id=''
        fi
    fi
    (( status )) || docker run --rm -v "$out:/out" -e CGO_ENABLED=0 -e GOARCH="$arch" -e GOFLAGS=-trimpath "$image" \
        sh -c "go install github.com/caddyserver/xcaddy/cmd/xcaddy@$xcaddy && /go/bin/xcaddy build $caddy --with github.com/caddy-dns/cloudflare@$dns --output /out/caddy" || status=$?
    if [[ -n $id && $(docker image inspect --format '{{json .RepoTags}} {{json .RepoDigests}}' "$id" 2>/dev/null) == "[\"$image\"] [\"${image%:*}@$digest\"]" ]] \
        && ! docker image rm "$id" >/dev/null 2>&1; then
        echo "The Go image $image, pulled to build Caddy, could not be removed; it can go with: docker image rm $id" >&2
    fi
    (( status == 0 )) || { rm -rf "$out"; echo 'The Caddy build failed' >&2; return 1; }
    "$out/caddy" list-modules | grep -x 'dns.providers.cloudflare' >/dev/null \
        || { rm -rf "$out"; echo 'The Caddy build lacks the Cloudflare DNS module' >&2; return 1; }
    next=$(mktemp /usr/local/bin/caddy.XXXXXX) || { rm -rf "$out"; return 1; }
    { install -m 0755 "$out/caddy" "$next" && mv -f "$next" /usr/local/bin/caddy \
        && install -d -m 0700 "${caddy_built%/*}" && echo "$want" > "$caddy_built"; } \
        || { rm -rf "$out" "$next"; echo 'The Caddy build could not be put in place' >&2; return 1; }
    rm -rf "$out"
}
