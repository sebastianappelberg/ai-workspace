#!/usr/bin/env bash
# The workbench's own Node.js and GitHub CLI beside the owner's: downloaded by
# the first update, a newer Node.js that is rolled back and then installed, the
# older one pruned, and a backup that restores without downloads. Also what the
# installer's checks make of this host, which has no record of an installation.
# /deploy holds the code under test.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; [[ ! -e /state/out ]] || tail -30 /state/out >&2; exit 1; }
# shellcheck source=tests/containers/update-host.sh
source /update-host.sh
for user in workspace-worker workspace-runner caddy; do useradd --system "$user"; done
mkdir -p /var/lib/workspace-{worker,executions,repositories} /var/lib/caddy /etc/ai-workspace
printf 'WORKER_TOKEN=x\nAPP_ORIGIN=https://work.example.com\n' > /etc/ai-workspace/app.env
printf 'WORKER_TOKEN=x\nEXECUTION_DIR=/var/lib/workspace-executions/workbench\n' | tee /state/worker.env > /etc/ai-workspace/worker.env

# The owner's tools, where earlier versions of the workbench had theirs. This
# image has its own Node.js, which a host does not.
rm -f /usr/local/bin/{node,npm,npx}
owners=/opt/node-v18.0.0-linux-$arch new=/opt/ai-workspace/tools/node-v$NODE_VERSION-linux-$arch
mkdir -p "$owners/bin"
printf '#!/bin/sh\necho v18.0.0\n' > "$owners/bin/node"
printf '#!/bin/sh\necho theirs\n' > /usr/local/bin/gh
chmod +x "$owners/bin/node" /usr/local/bin/gh
ln -s "$owners" /opt/node
ln -sfn /opt/node/bin/node /usr/bin/node
theirs() {
    [[ $(readlink /opt/node) == "$owners" && $(readlink /usr/bin/node) == /opt/node/bin/node && $(/usr/bin/node) == v18.0.0 && $(/usr/local/bin/gh) == theirs ]] \
        || fail "the owner's tools changed: $1"
}
mkdir /fixture && mv /opt/ai-workspace/tools /opt/ai-workspace/bin /fixture/
rm -rf /opt/ai-workspace
# Downloads come from the fixture, packed as published.
cat > /stub/curl <<'CURL'
#!/usr/bin/env bash
url='' out=''
while (( $# )); do case $1 in -o) out=$2; shift 2 ;; --max-time) shift 2 ;; http*) url=$1; shift ;; *) shift ;; esac; done
name=${url##*/}
case $url in
    http://127.0.0.1*)
        release=$(readlink -f /opt/ai-workspace/current)
        [[ -e /state/active-ai-workspace && ! -e $release/UNHEALTHY ]]; exit ;;
    *.tar.xz) echo "$url" >> /state/downloads; tar -cJf "$out" -C /fixture/tools "${name%.tar.xz}" ;;
    *.tar.gz)
        echo "$url" >> /state/downloads
        mkdir -p "/tmp/gh/${name%.tar.gz}/bin" && cp /fixture/bin/gh "/tmp/gh/${name%.tar.gz}/bin/gh"
        tar -czf "$out" -C /tmp/gh "${name%.tar.gz}" ;;
    *SHASUMS256.txt|*checksums.txt) cd "${out%/*}" && sha256sum *.tar.* > "$out" ;;
    *) exit 22 ;;
esac
CURL
# The agent image has no xz, which the installer puts on every host.
printf '#!/bin/sh\nexec gzip "$@"\n' > /stub/xz
printf '#!/bin/sh\necho "$*" >> /state/docker.log\n' > /stub/docker
printf '#!/bin/sh\ncase "$*" in *integrity_check*) echo ok ;; *) cat /db.version ;; esac\n' > /stub/sqlite3
chmod +x /stub/*

git init -q /origin
commit() { git -C /origin add -A && git -C /origin commit -qm "$1" && git -C /origin rev-parse HEAD; }
current() { cat /opt/ai-workspace/current/.revision; }
# As ai-workspace-update.service does: always the running release's updater.
update() { bash /opt/ai-workspace/current/deploy/update.sh > /state/out 2>&1; }
unit() { sed -n 's/^ExecStart=\([^ ]*\).*/\1/p' "/etc/systemd/system/$1.service"; }
own_tools() { # every unit runs on the workbench's own Node.js
    local name
    for name in ai-workspace ai-workspace-worker ai-workspace-runner; do
        [[ $(unit "$name") == /opt/ai-workspace/bin/node ]] || fail "$name runs on $(unit "$name"): $1"
    done
    [[ $(/opt/ai-workspace/bin/node --version) == v* ]] || fail "the workbench's Node.js does not run: $1"
}

# The installer's checks know this host's accounts and directories without any
# record: as an installation, or else as somebody's.
mkdir -p /run/systemd/system
known() {
    bash /deploy/install.sh --check --app work.example.com --preview preview.example.com > /state/out 2>&1 || true
    grep -q '^OK  *Hostnames' /state/out || fail 'the checks did not run'
    ! grep -E '^NEEDS SETUP  (Accounts|Files and directories)' /state/out >/dev/null
}
peers() { grep -x 'Environment=WORKER_PEERS=.*' /etc/systemd/system/ai-workspace-worker.service; }

cp -r /deploy /origin/deploy
a=$(commit 'first')
git clone -q /origin /opt/ai-workspace/source
bash /origin/deploy/update.sh --now > /state/out 2>&1 || fail 'the first release'
[[ $(current) == "$a" ]] || fail 'the first release is not current'
[[ $(sort -u /state/built-with) == "$new/bin" ]] || fail "built with $(cat /state/built-with)"
own_tools 'first release'
[[ $(readlink /opt/ai-workspace/node) == "$new" && $(/opt/ai-workspace/bin/gh --version) == "gh version $GH_VERSION "* ]] || fail 'the workbench has not its own tools'
grep -q '^Environment=PATH=/opt/ai-workspace/bin:' /etc/systemd/system/ai-workspace-worker.service || fail 'the worker does not find its gh'
theirs 'first release'
# The gateway protects itself without a change to worker.env.
{ [[ $(peers) == Environment=WORKER_PEERS=172.16.0.0/12 ]] && cmp -s /state/worker.env /etc/ai-workspace/worker.env; } || fail 'the worker does not get its peers'
known || fail 'a finished installation without a record is not recognised'
mv /etc/systemd/system/ai-workspace-worker.service /state/
! known || fail 'accounts count as ours without a worker that runs as one'
mv /state/ai-workspace-worker.service /etc/systemd/system/

# A newer Node.js that fails goes back to the one before, then comes, and
# replaces the one before it only after the next update.
node_release "/fixture/tools/node-v99.0.0-linux-$arch"
sed -i 's/^NODE_VERSION=.*/NODE_VERSION=99.0.0/' /origin/deploy/versions.env
touch /origin/UNHEALTHY; commit 'a newer Node.js that fails' > /dev/null
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$a" && $(readlink /opt/ai-workspace/node) == "$new" ]] || fail "rolled back to $(readlink /opt/ai-workspace/node)"
theirs 'rollback'
rm /origin/UNHEALTHY; commit 'a newer Node.js' > /dev/null
update || fail 'a newer Node.js'
[[ $(readlink /opt/ai-workspace/node) == /opt/ai-workspace/tools/node-v99.0.0-linux-$arch && -x $new/bin/node ]] || fail 'the newer Node.js is not used, or the previous one is gone'
echo again > /origin/change; d=$(commit 'again')
update || fail 'the update after'
[[ ! -e $new ]] || fail 'the older Node.js of the workbench was not pruned'
theirs 'updates'

# A backup with its own tools needs no download to be restored.
bash /opt/ai-workspace/current/deploy/backup.sh /root/after.tar.gz > /state/out 2>&1 || fail 'a backup'
: > /state/downloads
bash /opt/ai-workspace/current/deploy/restore.sh /root/after.tar.gz --replace-data > /state/out 2>&1 || fail 'restoring it'
[[ $(current) == "$d" && ! -s /state/downloads ]] || fail "restored $(current) with $(cat /state/downloads)"
own_tools 'restore'
theirs 'restore'
echo PASS
