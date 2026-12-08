#!/usr/bin/env bash
# Installs the AI Workspace on a fresh Debian or Ubuntu host (amd64 or arm64)
# with systemd: a Hetzner server, another VPS or a Raspberry Pi with ports 80
# and 443 forwarded. It ends with the workspace running in setup mode and
# prints the address that finishes setup in the browser. Running it again
# keeps existing configuration and data.
#
#   sudo bash deploy/install.sh --app work.example.com --preview preview.example.com \
#       [--repo https://github.com/OWNER/REPO]
#   sudo bash deploy/install.sh deploy-key    # print the key to add as a read-only deploy key
#
# The zone-scoped Cloudflare token (Zone.Zone read and Zone.DNS edit) is read from
# CLOUDFLARE_API_TOKEN or asked for; only Caddy receives it.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
deploy_key=/etc/ai-workspace/deploy-key
if [[ ${1:-} == deploy-key ]]; then
    install -d -m 0700 /etc/ai-workspace
    [[ -f $deploy_key ]] || ssh-keygen -q -t ed25519 -N '' -C "ai-workspace@$(hostname)" -f "$deploy_key"
    cat "$deploy_key.pub"
    exit 0
fi
app_host='' preview_host='' repo=''
while (( $# )); do
    case $1 in
        --app) app_host=$2; shift 2 ;;
        --preview) preview_host=$2; shift 2 ;;
        --repo) repo=$2; shift 2 ;;
        *) echo "Unknown option $1" >&2; exit 1 ;;
    esac
done
host_name='^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$'
[[ $app_host =~ $host_name && $preview_host =~ $host_name && $app_host != "$preview_host" ]] \
    || { echo 'Give distinct --app and --preview hostnames, e.g. work.example.com and preview.example.com.' >&2; exit 1; }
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
here=$(cd "$(dirname "${BASH_SOURCE[0]:-.}")" 2>/dev/null && pwd || true)
if [[ -z $repo && -n $here && -d $here/../.git ]]; then repo=$(git -C "$here/.." remote get-url origin); fi
[[ -n $repo ]] || { echo 'Give --repo with the repository the host follows.' >&2; exit 1; }
git_ssh=()
if [[ $repo == git@* || $repo == ssh://* ]]; then
    if [[ ! -f $deploy_key ]]; then
        install -d -m 0700 /etc/ai-workspace
        ssh-keygen -q -t ed25519 -N '' -C "ai-workspace@$(hostname)" -f "$deploy_key"
    fi
    git_ssh=(env "GIT_SSH_COMMAND=ssh -i $deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new")
fi
if [[ ! -d $source_repo/.git ]]; then
    install -d -m 0755 /opt/ai-workspace
    if ! "${git_ssh[@]}" git clone --quiet --branch main "$repo" "$source_repo"; then
        [[ ${#git_ssh[@]} == 0 ]] || { echo "Add this read-only deploy key to $repo, then run the installer again:" >&2; cat "$deploy_key.pub" >&2; }
        exit 1
    fi
fi
# shellcheck source=deploy/versions.env
source "$source_repo/deploy/versions.env"
# shellcheck source=deploy/lib.sh
source "$source_repo/deploy/lib.sh"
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
    docker build --pull -f "$source_repo/deploy/agent.Dockerfile" \
        --build-arg "CODEX_VERSION=$codex_version" --build-arg "CLAUDE_VERSION=$claude_version" \
        --build-arg "AGY_VERSION=$(sed -n 3p <<< "$versions")" --build-arg "AGY_URL=$(sed -n 4p <<< "$versions")" \
        --build-arg "AGY_SHA512=$(sed -n 5p <<< "$versions")" \
        --build-arg "AGENT_REVISION=$(sha256sum "$source_repo/deploy/agent.Dockerfile" | cut -c1-12)" \
        -t workspace-agent:local "$source_repo/deploy"
fi

# An older checkout has no runner yet; its own update brings one.
if declare -F ensure_runner >/dev/null; then ensure_runner || echo 'The operations runner could not be set up; monitoring stays paused.'; fi
bash "$source_repo/deploy/update.sh" --now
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
