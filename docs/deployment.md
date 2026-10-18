# Hosted deployment

Deploy privately for one owner on one Docker host. The application runs as an unprivileged user without Docker access; a separate trusted worker owns Docker and narrowly authenticated gateway operations. Caddy terminates TLS in front of both. Multi-host scheduling and teams are outside this release.

## Launch

One command on your machine creates everything on Hetzner Cloud with Cloudflare DNS; everything after that happens in the browser.

```sh
python3 scripts/launch.py up --domain example.com
```

It asks for a Hetzner Cloud token (read & write) and a Cloudflare API token with **Zone → Zone → Read** and **Zone → DNS → Edit**, limited to that zone (the launcher looks the zone up, and Caddy's DNS module needs both to renew certificates) (or reads `HCLOUD_TOKEN` and `CLOUDFLARE_API_TOKEN`), then:

1. uploads your SSH public key (`--ssh-key`, default `~/.ssh/id_ed25519.pub`) and creates a cloud firewall that admits only SSH, HTTP and HTTPS;
2. creates an Ubuntu 24.04 server (`--type cx33`, `--location fsn1`) with Hetzner's daily backups switched on;
3. points `work.example.com` and `*.preview.example.com` at it (`--app`, `--preview`), unproxied; it reuses records that already point there, refuses to take over ones that point elsewhere, and records only the ones it created;
4. when the repository is private, gives the server its own read-only deploy key (through `gh` when it is signed in, otherwise it shows the key to add);
5. runs `deploy/install.sh` over SSH, handing it the DNS token on its input rather than a command line, and opens `https://work.example.com/setup` with the setup code.

The receipt (`~/.config/ai-workspace/<app host>.json`, mode 0600) records every resource; running `up` again finishes an interrupted launch without creating anything twice. `launch.py status --receipt …` shows the server and health; `launch.py down --receipt … --confirm SERVER_ID` deletes exactly the receipt's server (with its disk and provider backups), firewall, SSH key and the DNS records still pointing at it. The cloud token never reaches the server, and nothing secret goes into cloud-init: session containers might read the provider's metadata service.

### Any other host

On any Debian, Ubuntu or Raspberry Pi OS host (amd64 or arm64) with systemd, public ports 80 and 443 (forwarded, for a home network) and DNS records for the app host and `*.` the preview host, run the installer yourself:

```sh
curl -fsSL https://raw.githubusercontent.com/OWNER/REPO/main/deploy/install.sh | \
  sudo bash -s -- --app work.example.com --preview preview.example.com --repo https://github.com/OWNER/REPO
```

From a checkout, `sudo bash deploy/install.sh --app … --preview …` uses its origin. For a private repository give the SSH URL (`git@github.com:OWNER/REPO.git`); the installer prints a deploy key to add read-only, and `sudo bash deploy/install.sh deploy-key` prints it again. A Raspberry Pi needs 8 GB or more and should boot from an SSD.

The installer verifies and installs the pinned Node.js and GitHub CLI releases (`deploy/versions.env`), builds Caddy with its Cloudflare DNS module from source in a pinned Go container, creates the service accounts, writes `/etc/ai-workspace/{app,worker,caddy}.env`, builds the first agent image, enables unattended security upgrades with a nightly reboot window and the update timer, and deploys `main`. Running it again keeps existing configuration and data.

## Setup in the browser

A new installation has no owner, so it serves only `/setup`. Opening it needs the setup code the installer printed (also in `/var/lib/ai-workspace/workbench/setup-code`); certificate transparency publishes new hostnames within minutes, so the first visitor never becomes the owner without it.

1. **Setup code.** The installer's link carries it in the address fragment, which never reaches a server or a log.
2. **GitHub sign-in app.** GitHub creates a private GitHub App from a manifest: no permissions, no webhook, no installation. Confirm it on GitHub (optionally in an organization) and GitHub returns its client ID and secret, which are kept in `owner.json` in the data directory (mode 0600). Its private key is discarded.
3. **Sign in.** The GitHub account that signs in with that app becomes the only owner, and the setup code is deleted.
4. **Settings → Subscriptions.** Sign in to Claude and Codex. The worker runs each harness's own sign-in in a container that sees only a fresh login home, shows the page to open and Codex's one-time code, takes the code Claude's page shows you, and installs the resulting login for the worker. Credential files never pass through the application.
5. **Settings → GitHub.** Connect GitHub for private repositories and pull requests, then choose models.

To set the owner up again, delete `owner.json` and restart the application: it writes a new setup code. `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `GITHUB_ALLOWED_LOGIN` in `app.env`, when all set, still take precedence. Setup refuses an `APP_ORIGIN` that is not HTTPS outside localhost.

## Keeping itself current

- **Code.** `ai-workspace-update.timer` runs `deploy/update.sh` every half hour. When `main` moved, it builds and tests the revision as the application user, installs host tools the revision pins, lets running agent turns finish (the worker claims nothing new and exits on `SIGUSR2`), stops the application, switches `/opt/ai-workspace/current` and checks health. A release that fails to build or test leaves the running one alone; one that does not become healthy is rolled back to the previous release, Node.js and the database copy migrations took (`workbench.sqlite.pre-vN`). A failed revision is not retried until `main` moves again (`bash deploy/update.sh --now` retries). The header shows each update's result; Settings → System shows the latest. `touch /var/lib/ai-workspace/workbench/updates-paused` pauses updates; `sudo bash deploy/update.sh --source /path/to/checkout` deploys a reviewed checkout instead. The three newest releases are kept.
- **Agent image and harness CLIs.** The worker checks npm for new Codex and Claude Code releases every six hours (`AGENT_IMAGE_UPDATE_HOURS`, `0` turns it off) and when its image definition changes; it replaces the image only after a candidate built and still accepts every flag the worker passes.
- **Host tools.** Node.js, the GitHub CLI and Caddy follow the pins in `deploy/versions.env` on `main`, each verified against its published checksum or the Go checksum database.
- **Certificates.** Caddy obtains and renews the app certificate and the preview wildcard through Cloudflare DNS.
- **System.** Unattended upgrades install security updates and reboot at 04:30 when needed; services start in order after boot. Docker container logs are capped, and the worker removes dangling images and orphaned resources.

## Authentication and networking

Session previews use `s-SESSION-p-PORT.PREVIEW_HOST` with a distinct HTTPS `PREVIEW_ORIGIN`. Caddy routes both the application and wildcard preview hostnames to the application listener on loopback port 3000; WebSocket upgrades pass through for terminals and HMR. Do not enable development authentication remotely.

The application uses `WORKER_URL=http://127.0.0.1:3081`. The worker uses `WORKSPACE_URL=http://127.0.0.1:3000`, `WORKER_PORT=3081`, and the same randomly generated `WORKER_TOKEN`. Session containers reach the worker's capability-authenticated tools at `host.docker.internal:3081`: Docker gives session networks addresses from `172.20.0.0/14` and the firewall admits port 3081 only from `172.16.0.0/12`. Never expose the Docker daemon.

Application variables contain data storage, the worker gateway credential, initial model defaults and the update notice file; the owner's sign-in app lives in `owner.json`. The worker environment contains only its callback credential, runtime paths, image, subscription credential paths, and optional GitHub delivery override. Caddy's environment holds the hostnames and the zone-scoped DNS token. Session containers receive none of these infrastructure credentials. Provider credentials go only to the executing provider's home.

## Operation

Keep PRs as drafts while checks run, review results as the owner, and merge on GitHub. The worker never merges. Disconnect/reconnect GitHub if trusted access expires; sign in to a subscription again from Settings when its login cannot be renewed. Subscription failures remain separate from environment/container errors. Project and session diagnostics retain bounded redacted causal evidence.

Code checkpoints restore Git code only. Development databases and caches live in named Docker volumes. Sleeping or stopping the worker preserves them. Resetting development data deletes only that session's volumes and requires an explicit owner action.

Hetzner's daily backups cover the whole disk. For a consistent backup of your own, `deploy/backup.sh` stops the worker, session containers, application and Caddy, and backs up the application/runtime/login storage, configuration, releases, TLS material and the `workbench-*` Docker volumes; a filesystem backup of only SQLite does not include backing-service data. Restore trusted backups with `deploy/restore.sh` on an isolated host, verify SQLite integrity and volume contents, and rehearse owner authentication and preview isolation before starting the worker. `scripts/hetzner-lifecycle.py` snapshots, restores and retires a Hetzner server around such a rehearsal.

Hosted acceptance requires the actual host, valid provider logins, and an explicitly selected disposable GitHub repository. It must include both providers, an interactive preview, warm reload, a backing database, terminal reconnect, and a reviewed draft PR. Do not claim hosted acceptance from local fixture tests.
