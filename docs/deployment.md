# Deployment and restoration

To host on your own computer instead, see [local hosting](local.md). It uses the same application and worker with a dedicated loopback-only profile; no cloud provisioning is needed.

The initial topology is one Hetzner CX23 running Ubuntu 24.04, Node.js 24, Caddy, SQLite and Docker. The application and trusted execution worker run as different system users. Application state, artifacts and unfinished execution directories live on the boot disk. There are no required external databases, queues or schedulers.

These scripts are implemented and locally checked; they have **not** provisioned a real server, exercised subscription authentication, or completed a real snapshot restoration. Production acceptance requires the rehearsal below and an actual workspace improvement through the development workflow. Hetzner, Cloudflare, GitHub OAuth, subscription credentials, and the URLs/job details of your existing services must be supplied by the operator.

## Boundaries and credentials

| Location                          | Owner and purpose                                                                                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/etc/ai-workspace/app.env`       | Root only; systemd supplies GitHub OAuth secret, owner login, app/preview origins and worker token to the application |
| `/etc/ai-workspace/worker.env`    | Root only; systemd supplies the worker endpoint/token, execution directory and paths to subscription credentials      |
| `/var/lib/ai-workspace`           | `workspace`; `workspace.sqlite`, its journal and application artifacts                                                |
| `/var/lib/workspace-executions`   | `workspace-worker`; per-work-item repository and native-session/checkpoint storage                                    |
| `/var/lib/workspace-repositories` | `workspace-worker`; selected source repository clones, included in backups                                            |
| `/var/lib/workspace-worker`       | `workspace-worker`; subscription credential files only                                                                |
| `/opt/ai-workspace/releases`      | Root-owned reviewed application releases; `current` points to the active release                                      |
| `/var/lib/caddy`                  | Caddy TLS certificates and account data                                                                               |

The app has no Docker access. The trusted worker belongs to the Docker group, which grants host-level capabilities: treat worker code as infrastructure code and review updates accordingly. Agent containers must receive only the selected repository, selected document context, their persistent working directory, and the credentials necessary for that harness. They must never receive the Docker socket, application environment files, the worker token, or Hetzner/Cloudflare administration credentials. Keep cloud tokens and SSH administration keys on your trusted operator machine.

Do not configure paid API keys as fallback authentication. Authenticate the native Codex and Claude Code CLIs using the operator's subscriptions and copy only their supported credential files into `/var/lib/workspace-worker`. Credentials may require renewal; the worker must pause and report that need. A narrowly scoped `DELIVERY_TOKEN` is optional for GitHub PR delivery; set it only for the repositories that may receive accepted work. Container builds pin CLI versions through `CODEX_VERSION` and `CLAUDE_VERSION`; review and rebuild intentionally when changing them.

## First installation

1. In Hetzner Cloud, create a CX23 with Ubuntu 24.04, an operator SSH key, and public IPv4/IPv6. All persistent state is on its boot disk. Do not attach separate volumes to this prototype snapshot workflow.
2. In Cloudflare, create DNS-only records for `workspace.example.com` and `preview.example.com` pointing at the server. Keep both hostnames distinct. Caddy obtains HTTPS certificates on ports 80 and 443; use DNS-only records initially and, if later enabling the Cloudflare proxy, use Full (strict) TLS. Update both A and AAAA records after restoration.
3. Create a GitHub OAuth App with homepage `https://workspace.example.com` and callback `https://workspace.example.com/auth/callback`. Restrict access using your exact `GITHUB_ALLOWED_LOGIN`. Preview credentials are short-lived and scoped to an artifact on the other origin.
4. Copy a reviewed checkout, including `package-lock.json`, to `/root/ai-workspace-source` on the server. Choose a supported exact Node.js 24 patch release from the official distribution before running:

   ```sh
   sudo env NODE_VERSION=24.x.y /root/ai-workspace-source/deploy/provision.sh workspace.example.com preview.example.com
   sudoedit /etc/ai-workspace/app.env
   ```

   Replace the three GitHub placeholders and choose subscription-supported `CODEX_MODEL` and `CLAUDE_MODEL` values before the first start (or configure models by role in the app). The script generates a random worker secret, installs packages and service definitions, and permits only SSH/HTTP/HTTPS in UFW. It does not start the application. Use a fresh server with standard port 22 SSH; adapt firewall rules first if your administration uses a different port. Node downloads are checked against the release's HTTPS checksum list.

5. Install the already authenticated subscription credential files as mode `0600`, owned by `workspace-worker`, at `codex-auth.json` and `claude-credentials.json` in `/var/lib/workspace-worker`. Do not print their contents. Adjust the worker environment if your installation uses other paths. The worker keeps the harnesses on their newest releases; confirm the adapter still supports their credential format after updates.
6. After login, connect repositories with a GitHub URL or `owner/repository`. The worker creates its own clones beneath `/var/lib/workspace-repositories` and uses the planning harness to discover their verification settings. Configure the planning model and subscription login, then use **Connect GitHub** in the UI before private clones/fetches or accepted PR delivery. GitHub CLI (`gh`) must be installed on the application host; fresh provisioning includes it. Upgrading an existing host requires installing `gh` once. The app stores this separate login under its private data directory and exposes tokens only through the authenticated worker endpoint. A narrowly scoped `DELIVERY_TOKEN` in the worker environment remains an optional override. The worker service must have write access to the repository root (included in the supplied unit).
7. Build, verify, install and start the reviewed release:

   ```sh
   sudo /root/ai-workspace-source/deploy/update.sh /root/ai-workspace-source
   sudo systemctl status ai-workspace ai-workspace-worker caddy
   sudo journalctl -u ai-workspace -u ai-workspace-worker --since '10 minutes ago'
   ```

   The release script runs `npm ci`, build and tests without root, builds the agent image, points `current` at the release and requires the local health endpoint to respond before starting the worker. Complete browser login and check that the Everyday and AI Workspace projects exist. Test that unauthenticated app data and preview artifacts are inaccessible. Preview routes are denied on the application origin, and the preview origin only proxies preview routes. Caddy supplies a sandbox CSP on preview responses.

## Updates, rollback, and backups

Upload each reviewed release to a new source directory and run `deploy/update.sh /path/to/checkout`. It builds before stopping the existing deployment, then checkpoints execution and produces a consistent pre-update backup in `/var/backups/ai-workspace`. Services stay stopped if backup fails. If the new application fails its health probe, the worker stays stopped; inspect logs and use the backup to roll back code and database together. Backups include release files and therefore can be large; monitor disk use on the small server.

```sh
sudo /opt/ai-workspace/current/deploy/backup.sh /var/backups/ai-workspace/manual.tar.gz
# Copy manual.tar.gz and its .sha256 file off-server before resuming.
sudo systemctl start ai-workspace caddy ai-workspace-worker

# Restores both the previous code and its matching data, and starts only the app:
sudo /opt/ai-workspace/current/deploy/rollback.sh /var/backups/ai-workspace/pre-update-TIMESTAMP.tar.gz
# Verify the app, then explicitly resume the worker:
sudo systemctl start caddy ai-workspace-worker
```

Backup stops the worker, its `workspace-run-*` containers, the application and Caddy. It archives the stopped SQLite database **with** any WAL files, artifacts, credential configuration, subscription credentials, Caddy state, releases and unfinished execution state. It never copies a live database unsafely. `restore.sh BACKUP --replace-data` verifies the checksum, retains existing directories under `.before-restore-TIMESTAMP`, restores ownership, checks SQLite integrity and rebuilds the matching container image; services remain stopped. Run only on a provisioned compatible server and only with trusted archives. Restoring reverts changes since the backup; retain the newer copy until reconciliation is complete. Do not resume the original deployment and its restored copy concurrently.

Backups and snapshots contain credentials. Store encrypted off-server copies and restrict access. A checksum detects corruption; it is not authentication against a malicious backup. Boot-disk snapshots also retain OS packages and runtime versions; tar restoration requires provisioned Node.js 24 and matching system users. Tar backups omit Docker caches/images because images are rebuilt from the pinned Dockerfile. External package availability is required for that rebuild.

## Prototype shutdown and snapshot restoration

Stopping services or powering off the VM does not end server charges. The tooling below stops/checkpoints work, disables application autostart so restored copies cannot duplicate jobs, gracefully shuts down the server, creates a snapshot, waits for the provider action, and verifies the image is available. It writes a receipt on the operator machine. It does **not** delete the server in the snapshot step.

Keep `HCLOUD_TOKEN` only on the operator machine. The API token needs cloud access for this project; do not add it to application or worker configuration. Read the [Hetzner API reference](https://docs.hetzner.cloud/reference/cloud) before changing the lifecycle script. Primary IPs can persist after server deletion depending on their auto-delete setting; see [Hetzner's Primary IP lifecycle documentation](https://docs.hetzner.com/cloud/servers/primary-ips/faq/).

```sh
# Set HCLOUD_TOKEN through your local secret manager first.
python3 scripts/hetzner-lifecycle.py snapshot --server 12345 --ssh root@CURRENT_IP --receipt checkpoint.json
python3 scripts/hetzner-lifecycle.py restore --receipt checkpoint.json --name workspace-rehearsal --ssh-key 98765
```

Verify that the SSH destination is the same server ID before snapshotting. If it has attached volumes, the script refuses this workflow. The original server must remain off from snapshot creation until deletion; if it was restarted, create a new snapshot and receipt. The restore command creates a billable replacement server with new public IPs. A snapshot retains old host SSH keys: verify the key fingerprint through the Cloud Console, and rotate host keys if keeping multiple copies. No production DNS changes are automatic.

Complete this rehearsal on the restored server while the original is off:

1. Confirm `ai-workspace`, `ai-workspace-worker`, and `caddy` are disabled/stopped. Check database integrity with `sqlite3 /var/lib/ai-workspace/workspace.sqlite 'PRAGMA integrity_check;'` and verify artifact and execution-directory checksums against your checkpoint records.
2. Verify the document content, revision counts, conversation source IDs, project membership, work-item approvals and interrupted run identifiers. Confirm subscription credentials, OAuth configuration and Caddy state have survived without displaying secrets. Inventory a sample before taking the snapshot so there is a concrete comparison.
3. Start only the application. Access it using a controlled DNS override on your operator machine (and start Caddy for HTTPS); keep public DNS pointing at the off original. Log in, open a document revision, view an artifact through its protected preview origin and confirm unauthorized requests fail. OAuth callback and both hostnames must resolve to the rehearsal server on that client.
4. Confirm the application records the deployment observation gap and reports stale/unknown health instead of inventing successful observations during downtime. Test an HTTP failure and recovery, a missed job, a reported failure, an overlong execution and a timezone/DST schedule. Existing external schedulers continue running; their reports cannot reach an absent workspace and their logs remain the source for that interval.
5. With the original worker still off and an approved disposable work item, start the restored worker and verify it reconciles the interrupted attempt before claiming more work. Confirm quota-paused work stays paused until its retry time or explicit resume, no duplicate PR/delivery occurs, and only the selected project's context appears inside the container. Stop the worker after the test.
6. Record the tested snapshot ID, time, checks, and results outside the server. If any step fails, do not delete the original. Power it on and re-enable services after investigating. Rehearse again after material persistence or authentication changes.

Only after a successful rehearsal, delete the original and its recorded primary IPs:

```sh
python3 scripts/hetzner-lifecycle.py down --receipt checkpoint.json --restoration-tested --confirm DELETE:12345:SNAPSHOT:SNAPSHOT_ID
```

Use the actual snapshot ID in the confirmation string. The tool rechecks snapshot availability, source server identity and powered-off state before deletion. It then removes only recorded, unassigned primary IPs; it refuses to delete any IP reassigned elsewhere. Protected resources are not silently unprotected. Inspect the Cloud Console afterward: snapshots remain billable, and a rehearsal VM, floating IP, volume or another unrelated resource is not removed by this command. Delete a disposable rehearsal server and its paid IP explicitly in the Cloud Console if the goal is complete prototype downtime, or promote it as the restored deployment.

To resume later, run `restore` again, repeat integrity/reconciliation checks, point **both** Cloudflare hostnames at the replacement IP addresses, and then enable services:

```sh
sudo systemctl enable --now ai-workspace caddy
# Verify login, preview protection and observation gap before allowing execution.
sudo systemctl enable --now ai-workspace-worker
```

The workspace and its monitoring are unavailable while the server is absent. The application preserves that observation gap on return. There is no pause control in the application. For continuous operation, leave the server running and keep backups current.

## Existing applications and scheduled jobs

Register the workspace health endpoint, one existing application's HTTPS endpoint, and one existing scheduled job in their projects. Use the real job's schedule, timezone, grace period and maximum runtime. HTTP checks run every five minutes; two successive failures open one ongoing incident. A heartbeat process can POST `{"event":"heartbeat"}` to `/api/reports/MONITOR_ID` with that monitor's bearer token.

Keep existing cron/systemd/other schedulers. Change only their command to invoke the reporting wrapper:

```sh
# Supply these through the scheduler's protected environment configuration.
WORKSPACE_URL=https://workspace.example.com
WORKSPACE_REPORT_TOKEN=MONITOR_SPECIFIC_SECRET
export WORKSPACE_URL WORKSPACE_REPORT_TOKEN
python3 /path/to/report-job.py --monitor MONITOR_ID --timeout 3600 -- /path/to/existing-job --existing-argument
```

The wrapper uses Python's standard library, reports start and final outcome under one UUID, streams output to existing scheduler logs, and sends only the final 16,000 bytes. It preserves the command's exit status, removes the report token from the child environment and optionally enforces a runtime limit on the process group. Reporting failures are logged but do not prevent the externally scheduled work from running. Outputs may contain secrets produced by the command; redact them in the job before capture. A monitor-specific report token is distinct from the worker token. A job killed by the scheduler cannot report completion; the expected schedule and maximum-runtime rules surface that condition.

Local operations checks: `python3 scripts/test-operations.py`, `python3 -m py_compile scripts/*.py`, and `bash -n deploy/*.sh` (run syntax checking once per file). The local tests mock cloud/HTTP calls and exercise real child-process output capture; they do not establish that remote credentials, systemd, Docker, Caddy or a snapshot restore work in production.
