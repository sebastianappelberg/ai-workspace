# Hosted deployment

Deploy privately for one owner on one Docker host. The application runs as an unprivileged user without Docker access; a separate trusted worker owns Docker and narrowly authenticated gateway operations. Use Node.js 24+, Docker, Git, GitHub CLI, SQLite, and Caddy. Multi-host scheduling and teams are outside this release.

## Authentication and networking

Set HTTPS `APP_ORIGIN`, a distinct HTTPS `PREVIEW_ORIGIN`, GitHub OAuth client ID/secret, and one allowed GitHub login. Register the OAuth callback at `APP_ORIGIN/auth/callback`. Do not enable development authentication remotely.

Session previews use `s-SESSION-p-PORT.PREVIEW_HOST`. Create wildcard DNS for `*.PREVIEW_HOST` and install a wildcard TLS certificate issued through your DNS provider. `deploy/Caddyfile` expects `PREVIEW_CERT_FILE` and `PREVIEW_KEY_FILE`; Caddy must have read access to the certificate/key. Route both the application and wildcard preview hostnames to the application listener. WebSocket upgrades pass through Caddy for terminals and HMR.

The application listens on loopback port 3000 behind Caddy and uses `WORKER_URL=http://127.0.0.1:3081`. The worker uses `WORKSPACE_URL=http://127.0.0.1:3000`, `WORKER_PORT=3081`, and the same randomly generated `WORKER_TOKEN`. The gateway listener must be reachable from session containers at `host.docker.internal` for capability-authenticated tools; restrict host port 3081 from public networks and allow the Docker bridge. Never expose the Docker daemon.

Application variables contain owner OAuth configuration, data storage, the worker gateway credential, and initial model defaults. The worker environment contains only its callback credential, runtime paths, image, subscription credential paths, and optional GitHub delivery override. Session containers receive none of these infrastructure credentials. Provider credentials go only to the executing provider's home.

## Fresh installation

`deploy/provision.sh` prepares a fresh Ubuntu host and separate application/worker service accounts. Choose an exact Node 24 version, then supply application and preview hostnames. Configure OAuth, wildcard DNS/TLS, and subscription logins before starting services. `deploy/update.sh /path/to/reviewed/checkout` creates a release, builds/tests it, builds the agent image, and starts the application before the worker.

This rebuild uses `/var/lib/ai-workspace/workbench/workbench.sqlite` and `/var/lib/workspace-executions/workbench` as fresh application and runtime storage. No previous records, workflows, or native sessions are imported. An existing host must first finish local acceptance, inspect active work using `/api/state` and project diagnostics, and stop its launcher or service worker before its application. Preserve previous storage offline before changing storage paths. Never start a second application or worker against active storage.

## Operation

Keep PRs as drafts while checks run, review results as the owner, and merge on GitHub. The worker never merges. Disconnect/reconnect GitHub if trusted access expires; subscription failures remain separate from environment/container errors. Project and session diagnostics retain bounded redacted causal evidence.

Code checkpoints restore Git code only. Development databases and caches live in named Docker volumes. Sleeping or stopping the launcher preserves them. Resetting development data deletes only that session's volumes and requires an explicit owner action.

Before backup or restore, stop the worker, session containers, application, and reverse proxy. Back up the application/runtime/login storage, configuration, release, TLS material, and the `workbench-*` Docker volumes. A filesystem backup of only SQLite does not include backing-service data. Restore trusted backups on an isolated host, verify SQLite integrity and volume contents, and rehearse owner authentication and preview isolation before starting the worker.

Hosted acceptance requires the actual host, valid provider logins, and an explicitly selected disposable GitHub repository. It must include both providers, an interactive preview, warm reload, a backing database, terminal reconnect, and a reviewed draft PR. Do not claim hosted acceptance from local fixture tests.
