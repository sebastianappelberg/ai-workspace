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
# Installs an exact Node.js release beside earlier ones and points /opt/node at
# it. A rollback points the link back; old releases stay until pruned.
install_node() {
    local version=$1 arch node_arch dir tmp tarball
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid Node.js version $version" >&2; return 1; }
    arch=$(host_arch); node_arch=$([[ $arch == amd64 ]] && echo x64 || echo arm64)
    dir="/opt/node-v$version-linux-$node_arch"
    if [[ ! -x $dir/bin/node ]]; then
        tmp=$(mktemp -d)
        tarball="node-v$version-linux-$node_arch.tar.xz"
        curl -fsS "https://nodejs.org/dist/v$version/$tarball" -o "$tmp/$tarball"
        curl -fsS "https://nodejs.org/dist/v$version/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
        (cd "$tmp" && awk -v name="$tarball" '$2 == name' SHASUMS256.txt | sha256sum --check --status) \
            || { rm -rf "$tmp"; echo "Node.js $version failed its checksum" >&2; return 1; }
        tar -xJf "$tmp/$tarball" -C /opt
        rm -rf "$tmp"
    fi
    ln -sfn "$dir" /opt/node.next && mv -Tf /opt/node.next /opt/node
    for tool in node npm npx; do ln -sfn "/opt/node/bin/$tool" "/usr/bin/$tool"; done
}
install_gh() {
    local version=$1 arch tmp tarball
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid gh version $version" >&2; return 1; }
    if [[ -x /usr/local/bin/gh ]] && /usr/local/bin/gh --version | grep -q "gh version $version "; then return 0; fi
    arch=$(host_arch); tmp=$(mktemp -d)
    tarball="gh_${version}_linux_$arch.tar.gz"
    curl -fsSL "https://github.com/cli/cli/releases/download/v$version/$tarball" -o "$tmp/$tarball"
    curl -fsSL "https://github.com/cli/cli/releases/download/v$version/gh_${version}_checksums.txt" -o "$tmp/checksums.txt"
    (cd "$tmp" && awk -v name="$tarball" '$2 == name' checksums.txt | sha256sum --check --status) \
        || { rm -rf "$tmp"; echo "gh $version failed its checksum" >&2; return 1; }
    tar -xzf "$tmp/$tarball" -C "$tmp"
    install -m 0755 "$tmp/gh_${version}_linux_$arch/bin/gh" /usr/local/bin/gh.next
    mv -f /usr/local/bin/gh.next /usr/local/bin/gh
    rm -rf "$tmp"
}
# The operations runner's user, directory and credential, for new and existing
# hosts. It has no Docker access, and only it can read its directory. A token
# already issued is never rotated, and the application's copy is the original.
# The runner also learns the workbench's address here, from the host's own
# configuration: passkey signatures must come from it, and the application
# can't tell the runner otherwise.
ensure_runner() {
    local config=${1:-/etc/ai-workspace} data=${2:-/var/lib/workspace-runner} token origin
    id workspace-runner >/dev/null 2>&1 || useradd --system --home-dir "$data" --shell /usr/sbin/nologin workspace-runner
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
# Caddy with the Cloudflare DNS module, built from source in a pinned Go
# container; Go verifies every module against its checksum database.
build_caddy() {
    local caddy=$1 dns=$2 xcaddy=$3 image=$4 arch out
    local want="caddy $caddy cloudflare $dns"
    if [[ -x /usr/local/bin/caddy && $(cat /usr/local/lib/caddy-build 2>/dev/null) == "$want" ]]; then return 0; fi
    arch=$(host_arch); out=$(mktemp -d)
    docker run --rm -v "$out:/out" -e CGO_ENABLED=0 -e GOARCH="$arch" -e GOFLAGS=-trimpath "$image" \
        sh -c "go install github.com/caddyserver/xcaddy/cmd/xcaddy@$xcaddy && /go/bin/xcaddy build $caddy --with github.com/caddy-dns/cloudflare@$dns --output /out/caddy"
    "$out/caddy" list-modules | grep -qx 'dns.providers.cloudflare' \
        || { rm -rf "$out"; echo 'The Caddy build lacks the Cloudflare DNS module' >&2; return 1; }
    install -m 0755 "$out/caddy" /usr/local/bin/caddy.next
    mv -f /usr/local/bin/caddy.next /usr/local/bin/caddy
    install -d /usr/local/lib
    echo "$want" > /usr/local/lib/caddy-build
    rm -rf "$out"
}
