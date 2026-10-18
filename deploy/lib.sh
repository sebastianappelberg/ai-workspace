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
