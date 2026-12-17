# shellcheck shell=bash
# The disposable host the update scenarios run on, sourced as root in a
# container: systemd, npm, health checks and SQLite are stubs that keep their
# state in /state, and /deploy holds the code under test.
mkdir -p /stub /state
export PATH="/stub:$PATH"
useradd --system workspace
cat > /stub/systemctl <<'EOF'
#!/usr/bin/env bash
echo "$*" >> /state/systemctl.log
case $1 in
    is-active) shift; [[ $1 == --quiet ]] && shift; [[ -e /state/active-$1 ]] ;;
    start)
        for unit in "${@:2}"; do
            touch "/state/active-$unit"
            release=$(readlink -f /opt/ai-workspace/current)
            # Starting a release that migrates data does what the application does.
            if [[ $unit == ai-workspace && -e $release/MIGRATES && $(cat /db.version) == 1 ]]; then
                cp /var/lib/ai-workspace/workbench/workbench.sqlite /var/lib/ai-workspace/workbench/workbench.sqlite.pre-v1
                echo migrated > /var/lib/ai-workspace/workbench/workbench.sqlite
                echo 2 > /db.version
            fi
        done ;;
    stop) for unit in "${@:2}"; do rm -f "/state/active-$unit"; done ;;
    kill)
        cp /var/lib/ai-workspace/host-update.json /state/notice-while-draining
        rm -f /state/active-ai-workspace-worker ;;
    *) ;;
esac
EOF
cat > /stub/curl <<'EOF'
#!/usr/bin/env bash
release=$(readlink -f /opt/ai-workspace/current)
[[ -e /state/active-ai-workspace && ! -e $release/UNHEALTHY ]]
EOF
cat > /state/npm <<'EOF'
#!/usr/bin/env bash
dirname "$(readlink -f "${BASH_SOURCE[0]}")" >> /state/built-with
cp /var/lib/ai-workspace/host-update.json /state/notice-while-building
[[ ! -e FAILS_BUILD ]] || { echo 'not ok 1 - the build fixture fails'; exit 1; }
EOF
cat > /stub/runuser <<'EOF'
#!/usr/bin/env bash
shift 3; exec "$@"
EOF
cat > /stub/sqlite3 <<'EOF'
#!/usr/bin/env bash
cat /db.version
EOF
printf '#!/bin/sh\necho "the release did not start (fixture)"\n' > /stub/journalctl
printf '#!/bin/sh\n' > /stub/sleep
chmod +x /stub/* /state/npm
# Pinned tools, as an earlier update left them: the workbench's own.
# shellcheck source=/dev/null
source /deploy/versions.env
arch=$([[ $(dpkg --print-architecture) == amd64 ]] && echo x64 || echo arm64)
cp "$(readlink -f "$(command -v node)")" /state/node
node_release() { # directory: a Node.js release whose npm is the stub
    mkdir -p "$1/bin"
    cp /state/node "$1/bin/node"
    cp /state/npm "$1/bin/npm"
    cp /state/npm "$1/bin/npx"
    chmod 0755 "$1"/bin/*
}
node_release "/opt/ai-workspace/tools/node-v$NODE_VERSION-linux-$arch"
mkdir -p /opt/ai-workspace/bin /usr/local/lib
printf '#!/bin/sh\necho "gh version %s (fixture)"\n' "$GH_VERSION" > /opt/ai-workspace/bin/gh && chmod +x /opt/ai-workspace/bin/gh
echo "caddy $CADDY_VERSION cloudflare $CADDY_CLOUDFLARE_VERSION" > /usr/local/lib/caddy-build
touch /usr/local/bin/caddy && chmod +x /usr/local/bin/caddy
mkdir -p /etc/systemd/system /etc/caddy /etc/ai-workspace /var/lib/ai-workspace/workbench
# As its installer left it: what is in front, and the unit that says whose Caddy this is.
printf 'APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\nCLOUDFLARE_API_TOKEN=fixture\n' > /etc/ai-workspace/caddy.env
cp /deploy/caddy.service /etc/systemd/system/caddy.service
echo original > /var/lib/ai-workspace/workbench/workbench.sqlite
echo 1 > /db.version
git config --global user.email test@example.com
git config --global user.name test
git config --global init.defaultBranch main
