#!/usr/bin/env bash
# Runs deploy/update.sh as root in a disposable container against stubbed
# systemd, npm, health checks and SQLite, through a first deployment, an
# unchanged main, a failing build, a release that migrates data and never
# becomes healthy, a good release, and presses of Update now. /deploy holds the
# code under test.
set -euo pipefail
fail() { echo "FAIL: $*" >&2; exit 1; }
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
cat > /stub/npm <<'EOF'
#!/usr/bin/env bash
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
chmod +x /stub/*
printf '#!/bin/sh\necho "gh version 2.102.0 (fixture)"\n' > /usr/local/bin/gh && chmod +x /usr/local/bin/gh
# Pinned tools are already in place, so nothing is downloaded or built.
# shellcheck source=/dev/null
source /deploy/versions.env
arch=$([[ $(dpkg --print-architecture) == amd64 ]] && echo x64 || echo arm64)
mkdir -p "/opt/node-v$NODE_VERSION-linux-$arch/bin" /usr/local/lib
cp "$(command -v node)" "/opt/node-v$NODE_VERSION-linux-$arch/bin/node"
echo "caddy $CADDY_VERSION cloudflare $CADDY_CLOUDFLARE_VERSION" > /usr/local/lib/caddy-build
touch /usr/local/bin/caddy && chmod +x /usr/local/bin/caddy
mkdir -p /etc/systemd/system /etc/caddy /var/lib/ai-workspace/workbench
echo original > /var/lib/ai-workspace/workbench/workbench.sqlite
echo 1 > /db.version

# The repository the host follows.
git config --global user.email test@example.com
git config --global user.name test
git config --global init.defaultBranch main
git init -q /origin
cp -r /deploy /origin/deploy
commit() { git -C /origin add -A && git -C /origin commit -qm "$1" && git -C /origin rev-parse HEAD; }
a=$(commit first)
git clone -q /origin /opt/ai-workspace/source
update() { bash /origin/deploy/update.sh "$@" > /state/out 2>&1; }
current() { cat /opt/ai-workspace/current/.revision; }
notice() { python3 -c 'import json,sys; n=json.load(open("/var/lib/ai-workspace/host-update.json")); print(n["status"], n["revision"][:7], n["message"])'; }
# A failure's step, origin and output, which the fix session starts from.
failure() { python3 -c 'import json,sys; n=json.load(open("/var/lib/ai-workspace/host-update.json")); print(" ".join(str(v) for v in (n.get("step"), n.get("remote"), n.get("log", "").strip())).rstrip())'; }

update --now || { cat /state/out; fail 'first deployment'; }
[[ $(current) == "$a" ]] || fail 'first release is not current'
[[ $(notice) == "updated ${a:0:7} Workbench updated to ${a:0:7}." ]] || fail "notice: $(notice)"
[[ $(failure) == "None /origin" ]] || fail "an update has a failure: $(failure)"
[[ -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'services not started'
grep -q '^enable --quiet ai-workspace ai-workspace-worker caddy ai-workspace-update.timer' /state/systemctl.log || fail 'units not enabled'
[[ -f /etc/systemd/system/ai-workspace-update.timer && -f /etc/caddy/Caddyfile ]] || fail 'units not installed'
[[ -f /etc/systemd/system/ai-workspace-update.path ]] || fail 'the button unit was not installed'
grep -q '^enable --now --quiet ai-workspace-update.path' /state/systemctl.log || fail 'the button unit was not enabled'

: > /state/systemctl.log
update || fail 'unchanged main'
[[ ! -s /state/systemctl.log ]] || fail 'an unchanged main touched services'

touch /origin/FAILS_BUILD
b=$(commit 'broken build')
update && fail 'a failing build succeeded'
[[ $(current) == "$a" ]] || fail 'a failing build replaced the release'
[[ $(notice) == "failed ${b:0:7} Update to ${b:0:7} did not start: Its build or tests failed"* ]] || fail "notice: $(notice)"
[[ $(failure) == "test /origin not ok 1 - the build fixture fails" ]] || fail "failure: $(failure)"
[[ -e /state/active-ai-workspace-worker ]] || fail 'a failing build stopped the worker'
update || fail 'retrying a failed revision'
grep -q 'which failed before' /state/out || fail 'a failed revision was rebuilt without --now'

rm /origin/FAILS_BUILD
touch /origin/MIGRATES /origin/UNHEALTHY
c=$(commit 'migrates and never starts')
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$a" ]] || fail 'the unhealthy release was not rolled back'
[[ $(cat /var/lib/ai-workspace/workbench/workbench.sqlite) == original ]] || fail 'migrated data was not restored'
[[ $(notice) == "failed ${c:0:7} Update to ${c:0:7} did not start and was rolled back to ${a:0:7}." ]] || fail "notice: $(notice)"
[[ $(failure) == "health /origin the release did not start (fixture)" ]] || fail "failure: $(failure)"
[[ -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'the previous release was not restarted'

rm /origin/UNHEALTHY
d=$(commit 'good')
update || { cat /state/out; fail 'a good release'; }
[[ $(current) == "$d" ]] || fail 'the good release is not current'
[[ $(notice) == "updated ${d:0:7} Workbench updated to ${d:0:7}." ]] || fail "notice: $(notice)"
for n in 1 2 3; do echo "$n" > /origin/change; commit more > /dev/null; update || fail 'later release'; done
(( $(find /opt/ai-workspace/releases -mindepth 1 -maxdepth 1 | wc -l) == 3 )) || fail 'old releases were not pruned'

request=/var/lib/ai-workspace/workbench/update-requested
status() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["status"], json.load(open(sys.argv[1]))["message"])' "$1"; }
head=$(current)

# The notice shows each step of an update while the application still runs.
echo progress > /origin/change; e=$(commit progress)
update || fail 'an update with progress'
[[ $(status /state/notice-while-building) == "running Building and testing ${e:0:7}…" ]] || fail "building: $(status /state/notice-while-building)"
[[ $(status /state/notice-while-draining) == "running ${e:0:7} passed its tests."* ]] || fail "draining: $(status /state/notice-while-draining)"
head=$e

# A timer run with nothing to do leaves the last notice alone; a press answers.
before=$(notice)
update || fail 'a timer run on an unchanged main'
[[ $(notice) == "$before" ]] || fail "a timer run changed the notice: $(notice)"
touch "$request"
: > /state/systemctl.log
update || fail 'a press on an unchanged main'
[[ ! -e $request ]] || fail 'the request was not consumed'
[[ $(notice) == "current ${head:0:7} Already up to date: main is still at ${head:0:7}." ]] || fail "unchanged press: $(notice)"
[[ ! -s /state/systemctl.log ]] || fail 'an unchanged press touched services'

# A press deploys a moved main, and retries a revision that failed.
touch /origin/FAILS_BUILD
f=$(commit 'broken again')
update && fail 'a failing build succeeded'
update || fail 'a timer run on a failed revision'
grep -q 'which failed before' /state/out || fail 'a failed revision was rebuilt by the timer'
rm /origin/FAILS_BUILD
echo moved > /origin/change; g=$(commit 'moved')
touch "$request"
update || { cat /state/out; fail 'a press on a moved main'; }
[[ $(current) == "$g" ]] || fail 'a press did not deploy main'
[[ ! -e $request ]] || fail 'the deploying press was not consumed'
head=$g
touch /origin/FAILS_BUILD
h=$(commit 'still broken')
update && fail 'a failing build succeeded'
touch "$request"
update && fail 'a pressed retry of a failing build succeeded'
grep -q 'which failed before' /state/out && fail 'a press did not retry a failed revision'
[[ $(failure) == "test /origin not ok 1 - the build fixture fails" ]] || fail "pressed retry: $(failure)"
rm /origin/FAILS_BUILD
i=$(commit 'fixed')
update || fail 'the fixed release'
head=$i

# A press that cannot fetch says so; a timer run stays quiet about it.
git -C /opt/ai-workspace/source remote set-url origin /nowhere
before=$(notice)
update && fail 'a timer run fetched from nowhere'
[[ $(notice) == "$before" ]] || fail "a failed timer fetch changed the notice: $(notice)"
touch "$request"
update && fail 'a press fetched from nowhere'
[[ $(notice) == "failed ${head:0:7} Could not fetch main, so the workbench stays on ${head:0:7}." ]] || fail "failed fetch: $(notice)"
python3 -c 'import json; assert json.load(open("/var/lib/ai-workspace/host-update.json"))["step"] == "fetch"' || fail 'the failed fetch names no step'
git -C /opt/ai-workspace/source remote set-url origin /origin

# A step that stops without reporting does not leave progress on screen.
echo unexpected > /origin/change; j=$(commit unexpected)
mv /opt/ai-workspace/releases /opt/ai-workspace/releases.away
: > /opt/ai-workspace/releases
update && fail 'an update without a releases directory succeeded'
rm /opt/ai-workspace/releases
mv /opt/ai-workspace/releases.away /opt/ai-workspace/releases
[[ $(notice) == "failed ${j:0:7} The update stopped unexpectedly"* ]] || fail "unexpected stop: $(notice)"
# A progress notice that outlived its run, as after a reboot, is closed.
update || fail 'the update after an unexpected stop'
head=$j
python3 - <<'PY'
import json
path = "/var/lib/ai-workspace/host-update.json"
notice = json.load(open(path))
notice.update(status="running", message="Preparing…", at="2026-01-01T00:00:00+00:00")
json.dump(notice, open(path, "w"))
PY
update || fail 'a run after an interrupted one'
[[ $(notice) == "skipped ${head:0:7} The last update was interrupted before it finished." ]] || fail "interrupted: $(notice)"

# The running release's updater sets up the unit an older updater did not.
rm /etc/systemd/system/ai-workspace-update.path
: > /state/systemctl.log
update || fail 'setting up the button unit'
[[ -f /etc/systemd/system/ai-workspace-update.path ]] || fail 'the first rollout did not install the unit'
grep -q '^enable --now --quiet ai-workspace-update.path' /state/systemctl.log || fail 'the first rollout did not enable the unit'

# Rolling back to a release from before the unit existed still finishes.
git -C /origin rm -q deploy/ai-workspace-update.path
k=$(commit 'a release from before the button')
update || { cat /state/out; fail 'a release without the unit'; }
git -C /origin checkout -q HEAD~1 -- deploy/ai-workspace-update.path
touch /origin/UNHEALTHY
l=$(commit 'never starts')
update && fail 'an unhealthy release succeeded'
[[ $(current) == "$k" ]] || { cat /state/out; fail 'the rollback to a release without the unit did not finish'; }
[[ $(notice) == "failed ${l:0:7} Update to ${l:0:7} did not start and was rolled back to ${k:0:7}." ]] || fail "rollback: $(notice)"
[[ -e /state/active-ai-workspace && -e /state/active-ai-workspace-worker ]] || fail 'the rollback did not restart the services'
rm /origin/UNHEALTHY
m=$(commit 'good again')
update || fail 'the release after the rollback'
head=$m

# A press during another update waits for the lock; a timer run leaves.
exec 8> /var/lib/ai-workspace-update/lock
flock 8
update || fail 'a timer run during an update'
grep -q 'Another update is running' /state/out || fail 'a timer run waited for the lock'
touch "$request"
update & waiting=$!
/bin/sleep 1
kill -0 "$waiting" 2>/dev/null || fail 'a press did not wait for the lock'
[[ -e $request ]] || fail 'a waiting press lost its request'
flock -u 8
exec 8>&-
wait "$waiting" || fail 'the press that waited'
[[ ! -e $request ]] || fail 'the press that waited kept its request'
[[ $(notice) == "current ${head:0:7} "* ]] || fail "the press that waited: $(notice)"

touch /var/lib/ai-workspace/workbench/updates-paused
echo paused > /origin/change; commit paused > /dev/null
update || fail 'paused update'
grep -q 'Updates are paused' /state/out || fail 'updates were not paused'
[[ $(current) == "$head" ]] || fail 'a paused update deployed'
touch "$request"
update || fail 'a press while paused'
[[ ! -e $request ]] || fail 'a press while paused kept its request'
[[ $(notice) == "skipped ${head:0:7} Updates are paused, so the workbench stays on ${head:0:7}." ]] || fail "paused press: $(notice)"
[[ $(current) == "$head" ]] || fail 'a press overrode the pause'
echo PASS
