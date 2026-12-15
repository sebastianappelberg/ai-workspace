#!/usr/bin/env bash
# Installs the AI Workspace on a fresh Debian or Ubuntu host (amd64 or arm64)
# with systemd: a Hetzner server, another VPS or a Raspberry Pi with ports 80
# and 443 forwarded. It ends with the workspace running in setup mode and
# prints the address that finishes setup in the browser. Running it again
# keeps existing configuration and data.
#
#   sudo bash deploy/install.sh --app work.example.com --preview preview.example.com \
#       [--repo https://github.com/OWNER/REPO] [--channel release|main] [--manual-updates]
#   sudo bash deploy/install.sh deploy-key    # print the key to add as a read-only deploy key
#
# The zone-scoped Cloudflare token (Zone.Zone read and Zone.DNS edit) is read from
# CLOUDFLARE_API_TOKEN or asked for; only Caddy receives it.
#
# A new host installs the latest release (a tag vMAJOR.MINOR.PATCH on main) and
# then updates itself. --channel main follows main instead, and --manual-updates
# waits for Update now in Settings. On an existing host either option changes
# that setting, leaving it out keeps it, and a different --repo moves the host
# to that repository.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
deploy_key=/etc/ai-workspace/deploy-key
if [[ ${1:-} == deploy-key ]]; then
    install -d -m 0700 /etc/ai-workspace
    [[ -f $deploy_key ]] || ssh-keygen -q -t ed25519 -N '' -C "ai-workspace@$(hostname)" -f "$deploy_key"
    cat "$deploy_key.pub"
    exit 0
fi
app_host='' preview_host='' repo='' channel='' manual_updates=false
while (( $# )); do
    case $1 in
        --app) app_host=$2; shift 2 ;;
        --preview) preview_host=$2; shift 2 ;;
        --repo) repo=$2; shift 2 ;;
        --channel) channel=$2; shift 2 ;;
        --manual-updates) manual_updates=true; shift ;;
        *) echo "Unknown option $1" >&2; exit 1 ;;
    esac
done
host_name='^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$'
[[ $app_host =~ $host_name && $preview_host =~ $host_name && $app_host != "$preview_host" ]] \
    || { echo 'Give distinct --app and --preview hostnames, e.g. work.example.com and preview.example.com.' >&2; exit 1; }
[[ $channel =~ ^(release|main)?$ ]] || { echo 'Give --channel release or --channel main.' >&2; exit 1; }
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID == ubuntu || $ID == debian || $ID == raspbian || ${ID_LIKE:-} == *debian* ]] \
    || { echo "Unsupported system $ID: use Debian, Ubuntu or Raspberry Pi OS." >&2; exit 1; }
[[ -d /run/systemd/system ]] || { echo 'systemd is required.' >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
# A fresh cloud server is often still finishing its first boot and upgrades.
if command -v cloud-init >/dev/null; then cloud-init status --wait >/dev/null || true; fi
apt=(apt-get -q -o DPkg::Lock::Timeout=900)
"${apt[@]}" update
"${apt[@]}" install -y ca-certificates curl git openssh-client python3 sqlite3 ufw xz-utils docker.io unattended-upgrades

# Run from a checkout, or fetched alone (curl … | sudo bash -s -- …).
# Obtain the repository for its pinned tools and application release, but keep
# executing this installer: an interrupted host may have an older checkout.
source_repo=/opt/ai-workspace/source
repo_given=$repo
here=$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd || true)
if [[ -z $repo && -n $here && -d $here/../.git ]]; then repo=$(git -C "$here/.." remote get-url origin); fi
[[ -n $repo ]] || { echo 'Give --repo with the repository the host follows.' >&2; exit 1; }
if [[ $repo == git@* || $repo == ssh://* ]]; then
    if [[ ! -f $deploy_key ]]; then
        install -d -m 0700 /etc/ai-workspace
        ssh-keygen -q -t ed25519 -N '' -C "ai-workspace@$(hostname)" -f "$deploy_key"
    fi
fi
export GIT_TERMINAL_PROMPT=0
git_ssh=()
[[ ! -f $deploy_key ]] || git_ssh=(env "GIT_SSH_COMMAND=ssh -i $deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new")
no_access() {
    echo "Could not read main of $repo." >&2
    if [[ $repo == git@* || $repo == ssh://* ]]; then
        echo "Add this read-only deploy key to it, then run the installer again. GitHub accepts a key on one repository only, so remove it from any other first:" >&2
        cat "$deploy_key.pub" >&2
    else
        echo 'If it is private, give its SSH address instead: --repo git@github.com:OWNER/REPO.git' >&2
    fi
    exit 1
}
# The updater's own lock, so no update runs while this changes what it reads:
# the repository it follows, its settings and the host's tools.
install -d -m 0700 /var/lib/ai-workspace-update
exec 9> /var/lib/ai-workspace-update/lock
flock -n 9 || { echo 'An update is running; waiting for it to finish.'; flock 9; }
if [[ ! -d $source_repo/.git ]]; then
    install -d -m 0755 /opt/ai-workspace
    "${git_ssh[@]}" git clone --quiet --branch main "$repo" "$source_repo" || no_access
fi
# An installed host uses its running release's tools and updater: the clone's
# files stay where the first installation left them.
installed=false deploy_dir=$source_repo/deploy
if [[ -d /opt/ai-workspace/current/deploy ]]; then
    installed=true deploy_dir=$(readlink -f /opt/ai-workspace/current)/deploy
fi
# Only a new host gets the defaults; an existing one keeps its settings.
if [[ $installed == false && ! -e /etc/ai-workspace/app.env ]]; then channel=${channel:-release}; fi

remote_id() { # the same for every https and ssh address of one repository
    local remote=${1,,}
    if [[ $remote == *://* ]]; then
        sed -E 's#^[^:]+://##; s#^[^/@]*@##; s#^([^/:]+):[0-9]+/#\1/#; s#/+$##; s#\.git$##' <<< "$remote"
    else
        sed -E 's#^[^/@:]+@([^/:]+):/*#\1/#; s#/+$##; s#\.git$##' <<< "$remote"
    fi
}
origin=$(git -C "$source_repo" remote get-url origin)
moving=false
if [[ $(remote_id "$repo") != "$(remote_id "$origin")" ]]; then
    if [[ -n $repo_given ]]; then
        moving=true
    else
        echo "This host follows $origin, not this checkout's origin. To move it, run the installer again with --repo $repo"
    fi
fi
# An older updater knows none of this: it would install main, even an older one.
supported() {
    if ! grep -qs follow-releases "$deploy_dir/update.sh"; then
        echo "$1" >&2
        exit 1
    fi
}
move() {
    git -C "$source_repo" remote set-url origin "$repo"
    echo "This host now follows $repo instead of $origin."
}
# The same as in lib.sh, which is not read before its version is chosen: on
# Releases nothing from an unreleased main may run here.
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
if [[ $installed == true && ( $moving == true || -n $channel || $manual_updates == true ) ]]; then
    supported 'This host runs a version from before update settings and moving to another repository. Nothing was changed. Update it first (sudo bash /opt/ai-workspace/current/deploy/update.sh --now), then run the installer again.'
fi
if [[ $moving == true ]]; then
    "${git_ssh[@]}" git ls-remote --exit-code "$repo" refs/heads/main >/dev/null || no_access
    # An installed host moves together with its settings, below.
    [[ $installed == true ]] || move
fi
# Nothing runs yet, so the clone's files become those of the version to install.
if [[ $installed == false ]]; then
    target=$channel
    if [[ -z $target ]]; then
        target=main
        [[ ! -e /var/lib/ai-workspace/workbench/follow-releases ]] || target=release
    fi
    "${git_ssh[@]}" git -C "$source_repo" fetch --quiet --prune --no-tags origin \
        '+refs/heads/main:refs/remotes/origin/main' '+refs/tags/v*:refs/workbench/releases/v*' || no_access
    if [[ $target == main ]]; then
        git -C "$source_repo" checkout --quiet --detach refs/remotes/origin/main
    else
        read -r tag commit <<< "$(latest_release "$source_repo")"
        if [[ -z $tag ]]; then
            echo "$repo has no release to install: no vMAJOR.MINOR.PATCH tag on its main. Nothing is installed yet. Either run the installer again with --channel main, which is the better choice for a fork (its main moves only when you sync or merge), or tag main with a version such as v1.0.0. In a fork this is normal: GitHub copies and syncs branches, not tags. To copy them, in a clone of the fork that has the original repository as the remote 'upstream': git fetch upstream --tags && git push origin --tags" >&2
            exit 1
        fi
        git -C "$source_repo" checkout --quiet --detach "$commit"
        supported "Release $tag of $repo is from before this installer. Install main instead with --channel main, or bring main up to date (in a fork: Sync fork on GitHub) and tag a new release."
    fi
fi
# shellcheck source=deploy/versions.env
source "$deploy_dir/versions.env"
# shellcheck source=deploy/lib.sh
source "$deploy_dir/lib.sh"
host_arch >/dev/null
install_node "$NODE_VERSION"
install_gh "$GH_VERSION"

id workspace >/dev/null 2>&1 || useradd --system --home-dir /var/lib/ai-workspace --shell /usr/sbin/nologin workspace
id workspace-worker >/dev/null 2>&1 || useradd --system --home-dir /var/lib/workspace-worker --shell /usr/sbin/nologin workspace-worker
id caddy >/dev/null 2>&1 || useradd --system --home-dir /var/lib/caddy --shell /usr/sbin/nologin caddy
usermod -aG docker workspace-worker
install -d -m 0700 -o workspace -g workspace /var/lib/ai-workspace /var/lib/ai-workspace/workbench
install -d -m 0700 -o workspace-worker -g workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions
install -d -m 0750 -o workspace-worker -g workspace-worker /var/lib/workspace-repositories
install -d -m 0700 -o caddy -g caddy /var/lib/caddy
install -d -m 0755 /etc/caddy /opt/ai-workspace/releases
install -d -m 0700 /etc/ai-workspace

# Session networks come from one known range, which alone may reach the
# worker's tool gateway; container logs are capped so they cannot fill the disk.
if [[ ! -e /etc/docker/daemon.json ]]; then
    install -d /etc/docker
    cat > /etc/docker/daemon.json <<'EOF'
{
  "default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }],
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
EOF
    systemctl restart docker
else
    echo 'Keeping the existing /etc/docker/daemon.json; session networks must stay within 172.16.0.0/12.'
fi
systemctl enable --now docker

# The updater reads only whether these files exist (deploy/update.sh). They come
# before app.env, so an interrupted first install resumes with them, and are
# made by the application's user, whose directory this is.
setting() { # file on|off
    local change=(rm -f)
    [[ $2 == off ]] || change=(touch)
    runuser -u workspace -- "${change[@]}" "/var/lib/ai-workspace/workbench/$1"
}
# An interruption here leaves the narrower choice: releases, installed on request.
[[ $manual_updates == false ]] || setting manual-updates on
[[ $channel != release ]] || setting follow-releases on
[[ $installed == false || $moving == false ]] || move
[[ $channel != main ]] || setting follow-releases off

umask 077
# Recover an interrupted first install from either side of the credential pair.
# Never rotate an existing token or overwrite owner-customized configuration.
worker_token=$(python3 - <<'PYTOKEN'
from pathlib import Path
import re, secrets
values = set()
for name in ("app", "worker"):
    path = Path("/etc/ai-workspace") / (name + ".env")
    if path.exists():
        match = re.search(r"^WORKER_TOKEN=([a-f0-9]{64})$", path.read_text(), re.M)
        if not match:
            raise SystemExit(f"{path} is incomplete: restore its WORKER_TOKEN before retrying")
        values.add(match[1])
if len(values) > 1:
    raise SystemExit("Application and worker credentials disagree; restore the matching configuration before retrying")
print(next(iter(values)) if values else secrets.token_hex(32))
PYTOKEN
)
if [[ ! -e /etc/ai-workspace/app.env ]]; then
    # No GitHub settings: the owner creates the sign-in app in the browser.
    cat > /etc/ai-workspace/app.env.next <<EOF
NODE_ENV=production
PORT=3000
APP_ORIGIN=https://$app_host
PREVIEW_ORIGIN=https://$preview_host
DATA_DIR=/var/lib/ai-workspace/workbench
WORKER_URL=http://127.0.0.1:3081
WORKER_TOKEN=$worker_token
HOST_NOTICE_FILE=/var/lib/ai-workspace/host-update.json
CODEX_MODEL=
CLAUDE_MODEL=
EOF
    mv -f /etc/ai-workspace/app.env.next /etc/ai-workspace/app.env
fi
if [[ ! -e /etc/ai-workspace/worker.env ]]; then
    cat > /etc/ai-workspace/worker.env.next <<EOF
NODE_ENV=production
WORKSPACE_URL=http://127.0.0.1:3000
WORKER_TOKEN=$worker_token
WORKER_PORT=3081
EXECUTION_DIR=/var/lib/workspace-executions/workbench
REPOSITORY_ROOT=/var/lib/workspace-repositories
CODEX_AUTH_FILE=/var/lib/workspace-worker/login/codex-auth.json
CLAUDE_CREDENTIALS_FILE=/var/lib/workspace-worker/login/claude-credentials.json
AGY_CREDENTIALS_FILE=/var/lib/workspace-worker/login/agy-credentials.json
AGENT_IMAGE=workspace-agent:local
EOF
    mv -f /etc/ai-workspace/worker.env.next /etc/ai-workspace/worker.env
fi
if [[ ! -e /etc/ai-workspace/caddy.env ]]; then
    token=${CLOUDFLARE_API_TOKEN:-}
    while [[ -z $token ]]; do
        read -r -s -p 'Cloudflare API token (Zone → Zone → Read and Zone → DNS → Edit, for this zone only): ' token < /dev/tty; echo
    done
    printf 'APP_HOST=%s\nPREVIEW_HOST=%s\nCLOUDFLARE_API_TOKEN=%s\n' \
        "$app_host" "$preview_host" "$token" > /etc/ai-workspace/caddy.env.next
    mv -f /etc/ai-workspace/caddy.env.next /etc/ai-workspace/caddy.env
fi
chmod 0600 /etc/ai-workspace/*.env
umask 022

build_caddy "$CADDY_VERSION" "$CADDY_CLOUDFLARE_VERSION" "$XCADDY_VERSION" "$GO_IMAGE"

# Only SSH and HTTPS are public. Session containers reach the worker's
# capability-authenticated tools at host.docker.internal:3081.
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow from 172.16.0.0/12 to any port 3081 proto tcp >/dev/null
ufw --force enable >/dev/null

# Security updates install themselves; the host reboots at night when one needs it.
cat > /etc/apt/apt.conf.d/52ai-workspace-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
EOF

# The worker keeps the agent image current; the first one is built now.
if ! docker image inspect workspace-agent:local >/dev/null 2>&1; then
    versions=$(python3 - "$(uname -m)" <<'PY'
import json, sys, urllib.request
for name in ("@openai/codex", "@anthropic-ai/claude-code"):
    url = "https://registry.npmjs.org/" + name.replace("/", "%2f") + "/latest"
    print(json.load(urllib.request.urlopen(url, timeout=30))["version"])
# The Antigravity CLI's release, from Google's update manifest; see server/harness/antigravity.ts.
platform = {"x86_64": "linux_amd64", "aarch64": "linux_arm64"}.get(sys.argv[1])
# Without it the image has no agy yet; the worker adds it on its next update.
try:
    manifest = json.load(urllib.request.urlopen("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/%s.json" % platform, timeout=30))
except Exception:
    manifest = {}
for key in ("version", "url", "sha512"):
    print(manifest.get(key, ""))
PY
)
    codex_version=$(sed -n 1p <<< "$versions")
    claude_version=$(sed -n 2p <<< "$versions")
    docker build --pull -f "$deploy_dir/agent.Dockerfile" \
        --build-arg "CODEX_VERSION=$codex_version" --build-arg "CLAUDE_VERSION=$claude_version" \
        --build-arg "AGY_VERSION=$(sed -n 3p <<< "$versions")" --build-arg "AGY_URL=$(sed -n 4p <<< "$versions")" \
        --build-arg "AGY_SHA512=$(sed -n 5p <<< "$versions")" \
        --build-arg "AGENT_REVISION=$(sha256sum "$deploy_dir/agent.Dockerfile" | cut -c1-12)" \
        -t workspace-agent:local "$deploy_dir"
fi

# An older checkout has no runner yet; its own update brings one.
if declare -F ensure_runner >/dev/null; then ensure_runner || echo 'The operations runner could not be set up; monitoring stays paused.'; fi
# The running release's updater, which knows the settings; on a first install the target's.
# Where updates are manual it only reports what is available, as the timer does.
flock -u 9
exec 9>&-
if [[ $installed == true && -e /var/lib/ai-workspace/workbench/manual-updates ]]; then
    echo 'Updates are manual on this host. To install a newer version: Update now in Settings → System, or sudo bash /opt/ai-workspace/current/deploy/update.sh --now'
    bash "$deploy_dir/update.sh"
else
    bash "$deploy_dir/update.sh" --now
fi
# update.sh can return early for an already selected revision. Finish a launch
# interrupted between switching that revision and starting its services.
# Starting an active systemd service leaves its existing process alone.
systemctl enable --now ai-workspace
for _ in $(seq 1 60); do
    curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1 && break
    sleep 1
done
curl -fsS --max-time 2 http://127.0.0.1:3000/api/health >/dev/null
systemctl enable --now ai-workspace-worker caddy ai-workspace-update.timer
if [[ -f /etc/systemd/system/ai-workspace-runner.service ]]; then systemctl enable --now ai-workspace-runner || echo 'The operations runner did not start; monitoring stays paused.'; fi

code_file=/var/lib/ai-workspace/workbench/setup-code
for _ in $(seq 1 30); do [[ -f $code_file ]] && break; sleep 1; done
echo
if [[ -f $code_file ]]; then
    echo "Finish setup in your browser: https://$app_host/setup#code=$(tr -d '\n' < "$code_file")"
    echo 'The first certificate can take a minute after DNS points here.'
else
    echo "The workspace is running at https://$app_host."
fi
echo 'It updates as Settings → System says: follow releases or main, automatically or with Update now.'
