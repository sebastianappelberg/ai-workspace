#!/usr/bin/env bash
# A host that runs ad67f30, whose backups took every workbench-* volume: its
# updater delivers this change, first one that does not start, then a good one.
# Then the new updater goes on by itself, and backups of both kinds restore.
# /before holds the deploy directory from before, /deploy the code under test.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; [[ ! -e /state/out ]] || tail -30 /state/out >&2; exit 1; }
# shellcheck source=tests/containers/update-host.sh
source /update-host.sh
for user in workspace-worker workspace-runner caddy; do useradd --system "$user"; done
mkdir -p /var/lib/workspace-{worker,executions,repositories} /var/lib/caddy /etc/ai-workspace
printf 'WORKER_TOKEN=x\nAPP_ORIGIN=https://work.example.com\n' > /etc/ai-workspace/app.env
printf 'WORKER_TOKEN=x\nEXECUTION_DIR=/var/lib/workspace-executions/workbench\n' > /etc/ai-workspace/worker.env
printf '#!/bin/sh\necho "$*" >> /state/docker.log\n' > /stub/docker
printf '#!/bin/sh\ncase "$*" in *integrity_check*) echo ok ;; *) cat /db.version ;; esac\n' > /stub/sqlite3
chmod +x /stub/*

git init -q /origin
commit() { date +%N > /origin/change; git -C /origin add -A && git -C /origin commit -qm "$1" && git -C /origin rev-parse HEAD; }
current() { cat /opt/ai-workspace/current/.revision; }
# As ai-workspace-update.service does: always the running release's updater.
update() { bash /opt/ai-workspace/current/deploy/update.sh > /state/out 2>&1; }

cp -R /before /origin/deploy
a=$(commit 'ad67f30')
git clone -q /origin /opt/ai-workspace/source
bash /origin/deploy/update.sh --now > /state/out 2>&1 || fail 'the release from before'
systemctl start caddy
! grep -q installation_id /opt/ai-workspace/current/deploy/lib.sh || fail 'the fixture is not from before this change'
bash /opt/ai-workspace/current/deploy/backup.sh /root/before.tar.gz > /state/out 2>&1 || fail 'a backup from before'
systemctl start ai-workspace ai-workspace-worker caddy

# Its updater delivers this change.
rm -rf /origin/deploy && cp -R /deploy /origin/deploy
touch /origin/UNHEALTHY; commit 'this change, which does not start' > /dev/null
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$a" && -e /state/active-ai-workspace-worker ]] || fail 'the release that did not start was not rolled back'
rm /origin/UNHEALTHY; b=$(commit 'this change')
update || fail 'the hand-over'
[[ $(current) == "$b" ]] || fail 'this change is not current'
[[ -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'not running after the hand-over'
# From here on by its own updater.
c=$(commit 'the next one')
update || fail 'the next update'
[[ $(current) == "$c" ]] || fail 'the next update is not current'
# Its backup asks Docker by labels, and a backup from before restores.
: > /state/docker.log
bash /opt/ai-workspace/current/deploy/backup.sh /root/after.tar.gz > /state/out 2>&1 || fail 'a backup'
grep -q 'workbench.installation' /state/docker.log || fail 'the backup did not go by labels'
rm -rf /opt/*.before-restore-* /etc/*.before-restore-* /var/lib/*.before-restore-*
bash /opt/ai-workspace/current/deploy/rollback.sh /root/before.tar.gz > /state/out 2>&1 || fail 'restoring a backup from before'
[[ $(current) == "$a" ]] || fail 'the release from before was not restored'
systemctl start caddy ai-workspace-worker
update || fail 'updating the restored release'
[[ $(current) == "$c" ]] || fail 'the restored release did not update'
rm -rf /opt/*.before-restore-* /etc/*.before-restore-* /var/lib/*.before-restore-*
bash /opt/ai-workspace/current/deploy/rollback.sh /root/after.tar.gz > /state/out 2>&1 || fail 'restoring a backup of this change'
[[ $(current) == "$c" ]] || fail 'the backup of this change was not restored'
echo PASS
