#!/usr/bin/env bash
# What is in front of the workbench, through updates, roll backs, backups and
# restores. First a host from before there was a choice, which has no PROXY and
# no TLS in caddy.env: the updater it runs delivers this one and nothing about
# its Caddy changes. Then one that obtains certificates on demand, and one
# behind the owner's web server, where the Caddy on the host is the owner's.
# /before holds the deploy directory from before, /deploy the code under test.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; [[ ! -e /state/out ]] || tail -30 /state/out >&2; exit 1; }
# shellcheck source=tests/containers/update-host.sh
source /update-host.sh
for user in workspace-worker workspace-runner caddy; do useradd --system "$user"; done
mkdir -p /var/lib/workspace-{worker,executions,repositories} /var/lib/caddy /etc/ai-workspace
printf 'WORKER_TOKEN=x\nAPP_ORIGIN=https://work.example.com\n' > /etc/ai-workspace/app.env
printf 'WORKER_TOKEN=x\nEXECUTION_DIR=/var/lib/workspace-executions/workbench\n' > /etc/ai-workspace/worker.env
front=/etc/ai-workspace/caddy.env
cat > "$front" <<'ENV'
APP_HOST=work.example.com
PREVIEW_HOST=preview.example.com
CLOUDFLARE_API_TOKEN=fixture
ENV
cp "$front" /state/caddy.env
printf '#!/bin/sh\necho "$*" >> /state/docker.log\n' > /stub/docker
printf '#!/bin/sh\ncase "$*" in *integrity_check*) echo ok ;; *) cat /db.version ;; esac\n' > /stub/sqlite3
chmod +x /stub/*

git init -q /origin
commit() { date +%N > /origin/change; git -C /origin add -A && git -C /origin commit -qm "$1" && git -C /origin rev-parse HEAD; }
current() { cat /opt/ai-workspace/current/.revision; }
notice() { python3 -c 'import json; n=json.load(open("/var/lib/ai-workspace/host-update.json")); print(n["status"], n.get("step"), n["message"])'; }
# As ai-workspace-update.service does: always the running release's updater.
update() { : > /state/systemctl.log; bash /opt/ai-workspace/current/deploy/update.sh "$@" > /state/out 2>&1; }
calls() { grep -v '^is-active' /state/systemctl.log || true; }
caddy_is() { # Caddyfile name, reason
    cmp -s "/deploy/$1" /etc/caddy/Caddyfile || fail "$2: the Caddyfile is not $1"
    cmp -s /deploy/caddy.service /etc/systemd/system/caddy.service || fail "$2: the unit changed"
}

# A project may hold directories of the same names.
project=/var/lib/workspace-repositories/shop
mkdir -p "$project/etc/caddy" "$project/var/lib/caddy" "$project/etc/ai-workspace"
echo project | tee "$project/etc/caddy/Caddyfile" "$project/var/lib/caddy/data" > "$project/etc/ai-workspace/caddy.env"
cp -R /before /origin/deploy
a=$(commit 'before')
git clone -q /origin /opt/ai-workspace/source
bash /origin/deploy/update.sh --now > /state/out 2>&1 || fail 'the release from before'
systemctl start caddy
! grep -q front_door /opt/ai-workspace/current/deploy/lib.sh || fail 'the fixture is not from before this change'
cp /etc/caddy/Caddyfile /state/Caddyfile
# Something of the owner's beside it, which no update replaces.
echo staged > /etc/caddy/Caddyfile.next
cp /etc/systemd/system/caddy.service /state/caddy.service
unchanged() {
    cmp -s /state/Caddyfile /etc/caddy/Caddyfile || fail "the Caddyfile changed: $1"
    cmp -s /state/caddy.service /etc/systemd/system/caddy.service || fail "the unit of Caddy changed: $1"
    [[ $(cat /etc/caddy/Caddyfile.next) == staged ]] || fail "the owner's file beside the Caddyfile changed: $1"
    cmp -s /state/caddy.env "$front" || fail "caddy.env changed: $1"
    [[ -e /state/active-caddy ]] || fail "Caddy does not run: $1"
}
bash /opt/ai-workspace/current/deploy/backup.sh /root/before.tar.gz > /state/out 2>&1 || fail 'a backup from before'
systemctl start ai-workspace ai-workspace-worker caddy

# What its updater does to the services when nothing about them changes, healthy or not.
commit 'only a change' > /dev/null
update || fail 'an update from before to one from before'
calls > /state/calls-updated
touch /origin/UNHEALTHY; commit 'does not start' > /dev/null
update && fail 'an unhealthy release succeeded'
calls > /state/calls-rolled-back
grep -q 'caddy' /state/calls-updated || fail 'the fixture sees no call for Caddy'

# It delivers this change, first one that does not start.
rm -rf /origin/deploy && cp -R /deploy /origin/deploy
before=$(current)
commit 'brings the choice, and does not start' > /dev/null
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$before" ]] || fail 'the release that did not start was not rolled back'
diff /state/calls-rolled-back <(calls) || fail 'rolled back with other calls'
unchanged 'rolled back by the updater from before'
rm /origin/UNHEALTHY; b=$(commit 'brings the choice')
update || fail 'the hand-over'
[[ $(current) == "$b" ]] || fail 'this change is not current'
diff /state/calls-updated <(calls) || fail 'handed over with other calls'
unchanged 'after the hand-over'
# From here on by its own updater, as before.
touch /origin/UNHEALTHY; commit 'does not start' > /dev/null
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$b" ]] || fail 'this change is not current after a roll back'
diff /state/calls-rolled-back <(calls) || fail 'the new updater rolls back with other calls'
unchanged 'rolled back by the new updater'
rm /origin/UNHEALTHY; c=$(commit 'the next one')
update || fail 'the next update'
[[ $(current) == "$c" ]] || fail 'the next update is not current'
diff /state/calls-updated <(calls) || fail 'the new updater makes other calls'
unchanged 'after the next update'
# Back to the release from before and its data, and forward again by itself.
rm -rf /opt/*.before-restore-* /etc/*.before-restore-* /var/lib/*.before-restore-*
bash /opt/ai-workspace/current/deploy/backup.sh /root/cloudflare.tar.gz > /state/out 2>&1 || fail 'a backup'
bash /opt/ai-workspace/current/deploy/rollback.sh /root/before.tar.gz > /state/out 2>&1 || fail 'restoring a backup from before'
[[ $(current) == "$a" ]] || fail 'the release from before was not restored'
systemctl start caddy ai-workspace-worker
unchanged 'after restoring the backup from before'
update || fail 'updating the restored release'
[[ $(current) == "$c" ]] || fail 'the restored release did not update'
unchanged 'after updating the restored release'

# caddy.env that cannot be understood changes nothing, and says so.
echo 'TLS=other' >> "$front"
commit 'not now' > /dev/null
update && fail 'an unknown choice was accepted'
[[ $(current) == "$c" && $(notice) == "failed host $front is missing, cannot be read, or has a choice this version does not know"* ]] || fail "unknown choice: $(notice)"
[[ -z $(calls) ]] || fail "an unknown choice touched services: $(calls)"
for script in checkpoint.sh 'backup.sh /root/unknown.tar.gz' 'restore.sh /root/cloudflare.tar.gz --replace-data'; do
    # shellcheck disable=SC2086 # A script with its options.
    bash /opt/ai-workspace/current/deploy/$script > /state/out 2>&1 && fail "$script accepted an unknown choice"
    [[ -z $(calls) ]] || fail "$script touched services: $(calls)"
done
cp /state/caddy.env "$front"

# Certificates on demand: the other Caddyfile, kept through every update.
printf 'APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\nPROXY=caddy\nTLS=on-demand\n' > "$front"
d=$(commit 'on demand')
update || fail 'an update with --tls on-demand'
[[ $(current) == "$d" ]] || fail 'the update with --tls on-demand is not current'
caddy_is Caddyfile.on-demand 'updated'
diff /state/calls-updated <(calls) || fail 'on demand, the updater makes other calls'
touch /origin/UNHEALTHY; commit 'does not start' > /dev/null
update && fail 'an unhealthy release succeeded'
caddy_is Caddyfile.on-demand 'rolled back'
rm /origin/UNHEALTHY
bash /opt/ai-workspace/current/deploy/backup.sh /root/on-demand.tar.gz > /state/out 2>&1 || fail 'a backup on demand'
systemctl start ai-workspace ai-workspace-worker caddy
# A release from before would bring back the Caddyfile for Cloudflare, without its token.
git clone -q /origin /old && git -C /old checkout -q "$a"
update --source /old && fail 'a release from before was accepted'
[[ $(current) == "$d" && $(notice) == "failed host "*"It is from before --tls on-demand and --proxy external, and this host uses on-demand."* ]] || fail "from before: $(notice)"
caddy_is Caddyfile.on-demand 'refused'

# Behind the owner's web server. Here that is a Caddy, in the same places.
printf 'APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\nPROXY=external\n' > "$front"
echo 'shop.example.com' > /etc/caddy/Caddyfile
echo '# a unit of the owner' > /etc/systemd/system/caddy.service
echo '#!/bin/sh' > /usr/local/bin/caddy
echo theirs > /usr/local/lib/caddy-build
echo certificate > /var/lib/caddy/theirs
theirs() {
    [[ $(cat /etc/caddy/Caddyfile) == shop.example.com && $(cat /etc/systemd/system/caddy.service) == '# a unit of the owner' \
        && $(cat /usr/local/bin/caddy) == '#!/bin/sh' && $(cat /usr/local/lib/caddy-build) == theirs && $(cat /var/lib/caddy/theirs) == certificate \
        && -e /state/active-caddy ]] || fail "the owner's Caddy changed: $1"
    ! grep -i caddy /state/systemctl.log || fail "the owner's Caddy was touched: $1"
    [[ $(sed -n 's/^PROXY=//p' "$front") == external ]] || fail "the choice was lost: $1"
}
echo "GO_IMAGE=must-not-be-used" >> /origin/deploy/versions.env
sed -i 's/^CADDY_VERSION=.*/CADDY_VERSION=v99.0.0/' /origin/deploy/versions.env
: > /state/docker.log
e=$(commit 'external, with a newer Caddy')
update || fail 'an update with --proxy external'
[[ $(current) == "$e" && -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'the update with --proxy external is not current'
theirs 'updated'
! grep -i caddy /state/docker.log || fail 'a Caddy was built for an owner with a web server'
touch /origin/UNHEALTHY; commit 'does not start' > /dev/null
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$e" && -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'not rolled back behind the owner web server'
theirs 'rolled back'
rm /origin/UNHEALTHY
update --source /old && fail 'a release from before was accepted behind the owner web server'
[[ $(current) == "$e" ]] || fail 'a release from before runs behind the owner web server'
theirs 'refused'

# caddy.env that is missing, or cannot even be looked for, is no answer either.
for way in missing unreachable; do
    if [[ $way == missing ]]; then mv "$front" /state/front; else mv /etc/ai-workspace /etc/aside; ln -s ai-workspace /etc/ai-workspace; fi
    commit "caddy.env is $way" > /dev/null
    update && fail "an update with a caddy.env that is $way"
    [[ $(current) == "$e" && $(notice) == "failed host $front is missing, cannot be read"* && -z $(calls) ]] || fail "caddy.env $way: $(notice) $(calls)"
    if [[ $way == missing ]]; then mv /state/front "$front"; else rm /etc/ai-workspace; mv /etc/aside /etc/ai-workspace; fi
    theirs "caddy.env $way"
done
# Nor does caddy.env alone make their Caddy the workbench's.
cp "$front" /state/front; cp /state/caddy.env "$front"
commit 'a Caddy that is not the workbench' > /dev/null
update && fail 'an update took over a Caddy that is not the workbench'"'"'s'
[[ $(current) == "$e" && -z $(calls) ]] || fail 'it changed something'
# It is said once, so a dismissed notice does not come back, and goes with its cause.
[[ $(notice) == "failed host What is in front of the workbench could not be established"* ]] || fail "somebody else's Caddy: $(notice)"
said=/var/lib/ai-workspace/host-update.json
cp "$said" /state/said
update && fail 'the next run took over a Caddy that is not the workbench'"'"'s'
cmp -s "$said" /state/said || fail 'the timer repeated the notice'
touch /var/lib/ai-workspace/workbench/update-requested
update && fail 'a press took over a Caddy that is not the workbench'"'"'s'
! cmp -s "$said" /state/said || fail 'a press was not answered'
mv /state/front "$front"
theirs 'with the caddy.env of a host with its own'
touch /origin/UNHEALTHY; commit 'does not start' > /dev/null
git -C /origin rev-parse HEAD > /var/lib/ai-workspace-update/failed-revision
update || fail 'a run after the cause is gone'
[[ $(notice) == "current None What is in front of the workbench is known again"* ]] || fail "the cause is gone: $(notice)"
rm /origin/UNHEALTHY

restore() { : > /state/systemctl.log; rm -rf /opt/*.before-restore-* /etc/*.before-restore-* /var/lib/*.before-restore-*; bash /opt/ai-workspace/current/deploy/restore.sh "$1" --replace-data > /state/out 2>&1; }
: > /state/systemctl.log
bash /opt/ai-workspace/current/deploy/backup.sh /root/external.tar.gz > /state/out 2>&1 || fail 'a backup behind the owner web server'
theirs 'backed up'
! tar -tzf /root/external.tar.gz | grep -E '^(etc|var/lib)/caddy' || fail "the backup holds the owner's Caddy"
restore /root/external.tar.gz || fail 'restoring it'
theirs 'restored'
# Backups of hosts with the Caddy of the workbench. One whose release is from before is refused before anything changes.
restore /root/before.tar.gz && fail 'a backup from before was restored behind the owner web server'
grep -q 'Nothing was changed' /state/out || fail 'the refusal does not say that nothing changed'
[[ $(current) == "$e" && -z $(calls) ]] || fail 'the refused restore changed something'
theirs 'refused a restore'
sed 's/work.example.com/other.example.com/' "$front" > "$front.next" && mv "$front.next" "$front"
restore /root/on-demand.tar.gz || fail 'restoring one of a host with certificates on demand'
[[ $(current) == "$d" ]] || fail 'that release was not restored'
theirs 'restored another host'
for file in etc/caddy/Caddyfile var/lib/caddy/data etc/ai-workspace/caddy.env; do
    [[ $(cat "$project/$file") == project ]] || fail "the project lost its $file"
done
[[ $(sort "$front") == $'APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\nPROXY=external' ]] || fail "caddy.env after a restore: $(cat "$front")"
[[ $(stat -c %a "$front") == 600 ]] || fail 'caddy.env can be read by others'
# A backup that is cut off says so, and changes nothing.
head -c 2000 /root/external.tar.gz > /root/broken.tar.gz
restore /root/broken.tar.gz && fail 'a broken backup was restored'
[[ $(current) == "$d" && -z $(calls) ]] || fail 'a broken backup changed something'
# One that stops halfway leaves a host that is still known as the owner's, also
# to the updater, which the timer may start at any moment.
cp /stub/docker /state/docker
# shellcheck disable=SC2016 # For the stub to expand.
printf '#!/bin/sh\n[ "$1" != build ]\n' > /stub/docker
restore /root/on-demand.tar.gz && fail 'a restore succeeded without its image'
cp /state/docker /stub/docker
theirs 'restored halfway'
f=$(commit 'after a restore that stopped')
update || fail 'an update after a restore that stopped'
[[ $(current) == "$f" ]] || fail 'the update after a restore that stopped is not current'
theirs 'updated after a restore that stopped'

# And the other way: a host with its own Caddy keeps that, for a backup from behind a web server.
cp /state/caddy.env "$front"; cp /state/Caddyfile /etc/caddy/Caddyfile; cp /state/caddy.service /etc/systemd/system/caddy.service
restore /root/external.tar.gz || fail 'restoring one from behind a web server'
grep -qx CLOUDFLARE_API_TOKEN=fixture "$front" || fail 'the host lost its token'
! grep -q PROXY=external "$front" || fail 'the host took the choice of the backup'
cmp -s /state/Caddyfile /etc/caddy/Caddyfile || fail 'the host lost its Caddyfile'
# Both with their own: the one of the backup comes along, with its certificates.
restore /root/on-demand.tar.gz || fail 'restoring on demand'
grep -qx TLS=on-demand "$front" || fail 'the choice of the backup did not come along'
caddy_is Caddyfile.on-demand 'restored'
echo PASS
