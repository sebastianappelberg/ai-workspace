#!/usr/bin/env bash
# Runs deploy/update.sh as root in a disposable container against stubbed
# systemd, npm, health checks and SQLite, through a first deployment, an
# unchanged main, a failing build, a release that migrates data and never
# becomes healthy, and a good release. /deploy holds the code under test.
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
    kill) rm -f /state/active-ai-workspace-worker ;;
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

touch /var/lib/ai-workspace/workbench/updates-paused
echo paused > /origin/change; commit paused > /dev/null
update || fail 'paused update'
grep -q 'Updates are paused' /state/out || fail 'updates were not paused'
echo PASS
