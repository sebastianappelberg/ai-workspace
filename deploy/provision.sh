#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root on a fresh Ubuntu 24.04 server.' >&2; exit 1; }
[[ $# == 2 ]] || { echo 'Usage: NODE_VERSION=24.x.y provision.sh app.example.com preview.example.com' >&2; exit 1; }
: "${NODE_VERSION:?Choose a reviewed exact Node.js 24 release, e.g. 24.x.y}"
[[ $NODE_VERSION =~ ^24\.[0-9]+\.[0-9]+$ ]] || exit 1
[[ $1 =~ ^[a-zA-Z0-9.-]+$ && $2 =~ ^[a-zA-Z0-9.-]+$ && $1 != "$2" ]] || exit 1
source_dir=$(cd "$(dirname "$0")/.." && pwd)
[[ ! -e /etc/ai-workspace/app.env ]] || { echo 'Already provisioned; use update.sh.' >&2; exit 1; }
apt-get update
apt-get install -y ca-certificates curl xz-utils git gh caddy docker.io python3 sqlite3 ufw
case $(dpkg --print-architecture) in amd64) node_arch=x64 ;; arm64) node_arch=arm64 ;; *) exit 1 ;; esac
node_tmp=$(mktemp -d)
trap 'rm -rf "$node_tmp"' EXIT
node_tar="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"
curl --fail --silent --show-error "https://nodejs.org/dist/v${NODE_VERSION}/${node_tar}" -o "$node_tmp/$node_tar"
curl --fail --silent --show-error "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" -o "$node_tmp/SHASUMS256.txt"
(cd "$node_tmp" && awk -v name="$node_tar" '$2 == name' SHASUMS256.txt | sha256sum --check --status)
tar -xJf "$node_tmp/$node_tar" -C /opt
ln -sfn "/opt/node-v${NODE_VERSION}-linux-${node_arch}" /opt/node
ln -sfn /opt/node/bin/node /usr/bin/node
ln -sfn /opt/node/bin/npm /usr/bin/npm
ln -sfn /opt/node/bin/npx /usr/bin/npx
id workspace >/dev/null 2>&1 || useradd --system --home-dir /var/lib/ai-workspace --shell /usr/sbin/nologin workspace
id workspace-worker >/dev/null 2>&1 || useradd --system --home-dir /var/lib/workspace-worker --shell /usr/sbin/nologin workspace-worker
usermod -aG docker workspace-worker
install -d -m 0700 -o workspace -g workspace /var/lib/ai-workspace
install -d -m 0700 -o workspace-worker -g workspace-worker /var/lib/workspace-worker /var/lib/workspace-executions
install -d -m 0750 -o workspace-worker -g workspace-worker /var/lib/workspace-repositories
install -d -m 0700 /etc/ai-workspace
install -d -m 0755 /opt/ai-workspace/releases
umask 077
worker_token=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
cat > /etc/ai-workspace/app.env <<EOF
NODE_ENV=production
PORT=3000
APP_ORIGIN=https://$1
PREVIEW_ORIGIN=https://$2
DATA_DIR=/var/lib/ai-workspace/workbench
WORKER_URL=http://127.0.0.1:3081
GITHUB_CLIENT_ID=REPLACE
GITHUB_CLIENT_SECRET=REPLACE
GITHUB_ALLOWED_LOGIN=REPLACE
WORKER_TOKEN=$worker_token
CODEX_MODEL=
CLAUDE_MODEL=
EOF
cat > /etc/ai-workspace/worker.env <<EOF
NODE_ENV=production
WORKSPACE_URL=http://127.0.0.1:3000
WORKER_TOKEN=$worker_token
WORKER_PORT=3081
EXECUTION_DIR=/var/lib/workspace-executions/workbench
REPOSITORY_ROOT=/var/lib/workspace-repositories
CODEX_AUTH_FILE=/var/lib/workspace-worker/codex-auth.json
CLAUDE_CREDENTIALS_FILE=/var/lib/workspace-worker/claude-credentials.json
AGENT_IMAGE=workspace-agent:local
EOF
printf 'APP_HOST=%s\nPREVIEW_HOST=%s\nPREVIEW_CERT_FILE=/etc/caddy/preview-fullchain.pem\nPREVIEW_KEY_FILE=/etc/caddy/preview-key.pem\n' "$1" "$2" > /etc/ai-workspace/caddy.env
install -m 0644 "$source_dir/deploy/ai-workspace.service" /etc/systemd/system/
install -m 0644 "$source_dir/deploy/ai-workspace-worker.service" /etc/systemd/system/
install -d /etc/systemd/system/caddy.service.d
install -m 0644 "$source_dir/deploy/caddy-workspace.conf" /etc/systemd/system/caddy.service.d/workspace.conf
install -m 0644 "$source_dir/deploy/Caddyfile" /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now docker
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
echo 'Provisioned. Configure /etc/ai-workspace/app.env, install subscription credentials, then run deploy/update.sh with this checkout.'
echo 'Only SSH and HTTP(S) are exposed. No application services have been started.'
