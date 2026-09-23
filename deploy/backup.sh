#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 && $# == 1 && $1 == /* ]] || { echo 'Usage (root): backup.sh /absolute/path/backup.tar.gz' >&2; exit 1; }
backup_path=$1
[[ ! -e $backup_path ]] || { echo 'Refusing to overwrite an existing backup.' >&2; exit 1; }
case "$backup_path" in /var/lib/ai-workspace/*|/var/lib/workspace-executions/*|/var/lib/workspace-worker/*|/etc/ai-workspace/*|/opt/ai-workspace/*) echo 'Store backups outside included directories.' >&2; exit 1;; esac
script_dir=$(cd "$(dirname "$0")" && pwd)
install -d -m 0700 "$(dirname "$backup_path")"
"$script_dir/checkpoint.sh"
umask 077
# Services stay stopped after success or failure; the caller explicitly resumes them.
# Include WAL/SHM files alongside the stopped database, all artifacts, harness secrets,
# current release code, certificates and unfinished execution state.
tar --acls --xattrs --numeric-owner -C / -czf "$backup_path.partial" \
    etc/ai-workspace etc/caddy var/lib/ai-workspace var/lib/workspace-executions \
    var/lib/workspace-worker var/lib/workspace-repositories var/lib/caddy opt/ai-workspace
gzip -t "$backup_path.partial"
mv "$backup_path.partial" "$backup_path"
sha256sum "$backup_path" > "$backup_path.sha256"
echo "Consistent backup: $backup_path. Copy backup and checksum off-server. Services remain stopped."
