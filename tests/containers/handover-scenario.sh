#!/usr/bin/env bash
# A host installed before the workbench had its own Node.js and GitHub CLI,
# through the update that brings them. The updater of the release it runs, which
# knows nothing of this, delivers it: first one that does not start and is
# rolled back, then a good one. Then updates by the new updater beside tools of
# the owner's, and restoring backups of both kinds, also on another host.
# /before holds the deploy directory from before, /deploy the code under test.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; [[ ! -e /state/out ]] || tail -30 /state/out >&2; exit 1; }
# shellcheck source=tests/containers/update-host.sh
source /update-host.sh
for user in workspace-worker workspace-runner caddy; do useradd --system "$user"; done
mkdir -p /var/lib/workspace-{worker,executions,repositories} /var/lib/caddy /etc/ai-workspace
printf 'WORKER_TOKEN=x\nAPP_ORIGIN=https://work.example.com\n' > /etc/ai-workspace/app.env
printf 'WORKER_TOKEN=x\nEXECUTION_DIR=/var/lib/workspace-executions/workbench\n' | tee /state/worker.env > /etc/ai-workspace/worker.env

# What the installer from before left. This image has its own Node.js, which a
# host does not.
rm -f /usr/local/bin/{node,npm,npx}
legacy=/opt/node-v$NODE_VERSION-linux-$arch new=/opt/ai-workspace/tools/node-v$NODE_VERSION-linux-$arch
node_release "$legacy"
ln -s "$legacy" /opt/node
for tool in node npm npx; do ln -sfn "/opt/node/bin/$tool" "/usr/bin/$tool"; done
cp /opt/ai-workspace/bin/gh /usr/local/bin/gh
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
runs_on() { # node path: every unit starts one that exists
    local name
    for name in ai-workspace ai-workspace-worker ai-workspace-runner; do
        [[ $(unit "$name") == "$1" ]] || fail "$name runs on $(unit "$name"), not $1"
    done
    [[ $("$1" --version) == v* ]] || fail "$1 does not run"
}
legacy_untouched() {
    [[ $(readlink /opt/node) == "$legacy" && -x $legacy/bin/node && $(readlink /usr/bin/node) == /opt/node/bin/node && -x /usr/local/bin/gh ]] \
        || fail "the tools of the release from before changed: $1"
    [[ -e /opt/node-v18.0.0-linux-x64/bin/node ]] || fail "the owner's Node.js in /opt is gone: $1"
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

cp -r /before /origin/deploy
a=$(commit 'before')
git clone -q /origin /opt/ai-workspace/source
bash /origin/deploy/update.sh --now > /state/out 2>&1 || fail 'the release from before'
# A Node.js of the owner, beside the one of the release from before.
mkdir -p /opt/node-v18.0.0-linux-x64/bin && touch /opt/node-v18.0.0-linux-x64/bin/node
runs_on /usr/bin/node
[[ ! -e /opt/ai-workspace/tools ]] || fail 'the fixture is not from before this change'
known || fail 'a finished installation from before is not recognised'
mv /etc/systemd/system/ai-workspace-worker.service /state/
! known || fail 'accounts count as ours without a worker that runs as one'
mv /state/ai-workspace-worker.service /etc/systemd/system/
bash /opt/ai-workspace/current/deploy/backup.sh /root/before.tar.gz > /state/out 2>&1 || fail 'a backup from before'
systemctl start ai-workspace ai-workspace-worker caddy

# The new updater started by hand from a checkout, while the old release runs.
rm -rf /origin/deploy && cp -r /deploy /origin/deploy
touch /origin/UNHEALTHY
b=$(commit 'brings its own tools, and does not start')
bash /origin/deploy/update.sh --source /origin > /state/out 2>&1 && fail 'an unhealthy checkout succeeded'
[[ $(current) == "$a" && -e /state/active-ai-workspace ]] || fail 'the checkout was not rolled back'
runs_on /usr/bin/node
legacy_untouched 'rolled back by the new updater'

# The old updater delivers it, and rolls it back.
rm -rf /opt/ai-workspace/{tools,bin,node} /state/built-with /state/downloads
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$a" && -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'the release from before does not run again'
[[ $(sort -u /state/built-with) == "$new/bin" ]] || fail "built with $(cat /state/built-with)"
runs_on /usr/bin/node
legacy_untouched 'rolled back by the old updater'
! peers || fail 'the unit of the release from before was not restored'
[[ $(cat /var/lib/ai-workspace-update/failed-revision) == "$b" ]] || fail 'the failure was not remembered'

rm /origin/UNHEALTHY
c=$(commit 'brings its own tools')
update || fail 'the hand-over'
[[ $(current) == "$c" ]] || fail 'the release with its own tools is not current'
runs_on /opt/ai-workspace/bin/node
[[ $(readlink /opt/ai-workspace/node) == "$new" && -x /opt/ai-workspace/bin/gh ]] || fail 'the workbench has not its own tools'
grep -q '^Environment=PATH=/opt/ai-workspace/bin:' /etc/systemd/system/ai-workspace-worker.service || fail 'the worker does not find its gh'
legacy_untouched 'after the hand-over'
# The gateway protects itself from here on, without a change to worker.env.
{ [[ $(peers) == Environment=WORKER_PEERS=172.16.0.0/12 ]] && cmp -s /state/worker.env /etc/ai-workspace/worker.env; } || fail 'the worker does not get its peers'
known || fail 'the installation is not recognised after the hand-over'

# From now on, whatever the owner puts where the tools used to be is theirs.
rm /usr/bin/node && printf '#!/bin/sh\necho v18.0.0\n' > /usr/bin/node && chmod +x /usr/bin/node
printf '#!/bin/sh\necho theirs\n' > /usr/local/bin/gh
theirs() {
    [[ -e /opt/node-v18.0.0-linux-x64/bin/node && -x $legacy/bin/node && $(/usr/bin/node) == v18.0.0 && $(/usr/local/bin/gh) == theirs ]] \
        || fail "the owner's tools changed: $1"
}
# A newer Node.js that fails goes back to the one before, then comes, and
# replaces the one before it only after the next update.
node_release "/fixture/tools/node-v99.0.0-linux-$arch"
sed -i 's/^NODE_VERSION=.*/NODE_VERSION=99.0.0/' /origin/deploy/versions.env
touch /origin/UNHEALTHY; commit 'a newer Node.js that fails' > /dev/null
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$c" && $(readlink /opt/ai-workspace/node) == "$new" ]] || fail "rolled back to $(readlink /opt/ai-workspace/node)"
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
runs_on /opt/ai-workspace/bin/node

# One from before, on a host whose /usr/bin/node is the owner's: the restored
# release runs on the version it pins, and the owner's stays.
rm -rf /opt/*.before-restore-* /etc/*.before-restore-* /var/lib/*.before-restore-*
bash /opt/ai-workspace/current/deploy/rollback.sh /root/before.tar.gz > /state/out 2>&1 || fail 'restoring a backup from before'
[[ $(current) == "$a" && -e /state/active-ai-workspace ]] || fail 'the release from before was not restored'
runs_on /opt/ai-workspace/bin/node
[[ $(readlink /opt/ai-workspace/node) == "$new" ]] || fail "restored with $(readlink /opt/ai-workspace/node)"
theirs 'restore'
# And it updates from there by itself.
update || fail 'updating a restored release'
[[ $(current) == "$d" ]] || fail 'the restored release did not update'
runs_on /opt/ai-workspace/bin/node

# On the host it was made on, whose links are still the installer's, nothing about it changes.
rm -rf /opt/*.before-restore-* /etc/*.before-restore-* /var/lib/*.before-restore-*
ln -sfn /opt/node/bin/node /usr/bin/node
bash /opt/ai-workspace/current/deploy/rollback.sh /root/before.tar.gz > /state/out 2>&1 || fail 'restoring in place'
runs_on /usr/bin/node
echo PASS
