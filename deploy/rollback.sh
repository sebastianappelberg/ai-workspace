#!/usr/bin/env bash
set -euo pipefail
# Whole-host recovery from a deploy/backup.sh backup: replaces ALL data with the backup's.
# A release that fails its health check needs none of this; update.sh rolls it back by itself.
[[ $EUID == 0 && $# == 1 ]] || { echo 'Usage (root): rollback.sh /path/to/backup.tar.gz' >&2; exit 1; }
script_dir=$(cd "$(dirname "$0")" && pwd)
# This also installs the restored release's units.
"$script_dir/restore.sh" "$1" --replace-data
systemctl start ai-workspace
echo 'The backup and its release are restored. Verify locally, then start ai-workspace-worker and ai-workspace-runner, and caddy unless the proxy is your own (--proxy external).'
