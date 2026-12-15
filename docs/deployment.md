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
5. runs `deploy/install.sh` over SSH (installing the latest release, unless you add `--channel main`; `--manual-updates` makes later ones wait for you), handing it the DNS token on its input rather than a command line, and opens `https://work.example.com/setup` with the setup code.

The receipt (`~/.config/ai-workspace/<app host>.json`) records resource ownership and progress, without API tokens. Keep it. If a launch stops, rerun the **same `up` command** on the same computer: it reuses the server and other recorded resources, replaces the uploaded installer, and finishes installation. Existing receipts remain supported. It preserves installed settings and data. A per-receipt OS lock prevents simultaneous launch/teardown commands on that computer. New resources carry an installation-specific marker so a lost create response can be recovered without creating another server. An unresolved create is reported rather than blindly retried.

On Windows, use your Python 3 command (`python` or `py -3`) and an existing SSH public key with its matching private key. For example, from PowerShell:

```powershell
python scripts/launch.py up --domain example.com --repo https://github.com/OWNER/REPO --ssh-key "$env:USERPROFILE\.ssh\id_rsa.pub"
```

If the key has a passphrase, load it into `ssh-agent` first. SSH uploads use UTF-8 bytes with Linux line endings on every platform, for both the shell script and the DNS token. Tokens are entered privately; the cloud token never reaches the server and nothing secret goes into cloud-init, which session containers might read through the provider's metadata service.

Installation success means the application, worker and Caddy are active and local application health responds. DNS propagation and the first public HTTPS certificate may take longer. Check the server, application health and any unfinished step with:

```sh
python3 scripts/launch.py status --domain example.com
```

### Tear down

```sh
python3 scripts/launch.py down --domain example.com
```

It selects the same receipt, describes the permanent deletion of the server, its disk and provider backups, and asks once. Use `--app LABEL` for a nondefault app label. `--receipt PATH` is still available for status and teardown; the existing `--confirm SERVER_ID` remains supported, and `--yes` confirms noninteractively.

Teardown removes the installation's server, owned firewall, cloud SSH key, primary IPs and DNS records, and its exact GitHub deploy key. Reused keys and DNS records, DNS records pointing elsewhere, resources reassigned to other servers and unrelated snapshots are preserved. GitHub key cleanup uses the authenticated `gh` CLI and the exact public key/ID, never a title alone. Legacy receipts recover that public key from the live server where possible. If automatic GitHub cleanup cannot run, remove that host's key under the repository's Settings → Deploy keys, then acknowledge it with `down --domain example.com --deploy-key-removed`.

Cleanup progress is saved after each resource. A provider failure does not stop independent cleanup, including server removal, but the command exits unsuccessfully and retains the active receipt with the remaining work. Rerun the **same `down` command** to continue. Only confirmed missing resources count as already deleted; permission errors and exhausted retries are reported. Once cleanup finishes, the receipt is archived as `<app host>.removed.json`; running `down` again reports that it is already removed. A subsequent fresh `up` creates a new installation and a new SSH host-key pin while preserving the earlier audit files.

Teardown covers launcher-owned resources. Your domain, provider accounts/API tokens, separately created snapshots, and the GitHub sign-in app created during browser setup remain under your control.

### Any other host

On any Debian, Ubuntu or Raspberry Pi OS host (amd64 or arm64) with systemd, public ports 80 and 443 (forwarded, for a home network) and DNS records for the app host and `*.` the preview host, run the installer yourself:

```sh
repo=sebastianappelberg/ai-workspace
clone=$(mktemp -d)
git clone --quiet --bare --filter=blob:none "https://github.com/$repo" "$clone"
tag=$(git -C "$clone" tag --merged refs/heads/main --sort=-version:refname |
  grep -E '^v(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$' | head -1)
echo "Latest release: ${tag:?This repository has no release on main yet}"
commit=$(git -C "$clone" rev-parse "refs/tags/$tag^{commit}")
curl -fsSL "https://raw.githubusercontent.com/$repo/${commit:?}/deploy/install.sh" | \
  sudo bash -s -- --app work.example.com --preview preview.example.com --repo "https://github.com/$repo"
```

This installs the latest release and keeps following releases. The clone, which holds history without file contents, is there to ignore tags that are not on `main`, as the updater does; delete it afterwards. To follow `main`, as a [fork](#forks) usually should, skip it, use `main` in place of `$commit` and add `--channel main`. `--manual-updates` makes later updates wait for Update now.

From a checkout, `sudo bash deploy/install.sh --app … --preview …` uses its origin. For a private repository give the SSH URL (`git@github.com:OWNER/REPO.git`); the installer prints a deploy key to add read-only, and `sudo bash deploy/install.sh deploy-key` prints it again. A Raspberry Pi needs 8 GB or more and should boot from an SSD.

The installer verifies and installs the pinned Node.js and GitHub CLI releases (`deploy/versions.env`), builds Caddy with its Cloudflare DNS module from source in a pinned Go container, creates the service accounts, writes `/etc/ai-workspace/{app,worker,caddy}.env`, builds the first agent image, enables unattended security upgrades with a nightly reboot window and the update timer, and deploys the latest release (or `main`). Running it again keeps existing configuration and data; `--channel` and `--manual-updates` then change those settings only when given, and a different `--repo` [moves the host](#forks). It also installs a newer version, except where updates are manual: there it only reports one. It waits for an update that is running.

## Setup in the browser

A new installation has no owner, so it serves only `/setup`. Opening it needs the setup code the installer printed (also in `/var/lib/ai-workspace/workbench/setup-code`); certificate transparency publishes new hostnames within minutes, so the first visitor never becomes the owner without it.

1. **Setup code.** The installer's link carries it in the address fragment, which never reaches a server or a log.
2. **GitHub sign-in app.** GitHub creates a private GitHub App from a manifest: no permissions, no webhook, no installation. Confirm it on GitHub (optionally in an organization) and GitHub returns its client ID and secret, which are kept in `owner.json` in the data directory (mode 0600). Its private key is discarded.
3. **Sign in.** The GitHub account that signs in with that app becomes the only owner, and the setup code is deleted.
4. **Settings → Subscriptions.** Sign in to Claude, Codex and/or Antigravity. Antigravity's login is kept at `AGY_CREDENTIALS_FILE`, by default `agy-credentials.json` beside the Codex login. The worker runs each harness's own sign-in in a container that sees only a fresh login home, shows the page to open and Codex's one-time code, takes the code Claude's or Google's page shows you, and installs the resulting login for the worker. Credential files never pass through the application.
5. **Settings → GitHub.** Connect GitHub for private repositories and pull requests, then choose models. Connect GitHub asks for the GitHub CLI's default permissions plus `workflow`, which GitHub requires before it accepts a push that adds or changes a file under `.github/workflows/`. A connection made without it keeps working, but Settings asks you to reconnect, and a push GitHub refuses for this reason says to reconnect and retry.

To get notifications on a phone, open the workspace there and add it to the home screen (on iPhone and iPad: Share → Add to Home Screen; iOS 16.4 or later). Open the installed app, sign in, and turn on **Settings → Notifications → Push to this device**. iPhones and iPads receive push only in the installed app. The application needs outbound HTTPS to the browsers' push services.

To set the owner up again, delete `owner.json` and restart the application: it writes a new setup code. `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `GITHUB_ALLOWED_LOGIN` in `app.env`, when all set, still take precedence. Setup refuses an `APP_ORIGIN` that is not HTTPS outside localhost.

## Keeping itself current

- **Code.** `ai-workspace-update.timer` runs `deploy/update.sh` every half hour, and **Settings → System → Update now** runs it at once. Settings → System also holds the two choices, which apply from the next check:
  - **Follow**: *Releases*, the highest tag `vMAJOR.MINOR.PATCH` on the repository's `main` (no suffix; Git tags, not GitHub Release objects), or *main*, every commit there. New hosts follow releases (`--channel release|main` at install). A host without this setting, as every host from before it, follows main.
  - **Install updates automatically**: on by default (`--manual-updates` at install turns it off). When off, the timer still checks, the header and Settings say that a version is available, and only Update now installs it.
- **An update** builds and tests the version as the application user, installs host tools it pins, lets running agent turns finish (the worker claims nothing new and exits on `SIGUSR2`), stops the application, switches `/opt/ai-workspace/current` and checks health. One that fails to build or test leaves the running release alone; one that does not become healthy is rolled back to the previous release, Node.js and the database copy migrations took (`workbench.sqlite.pre-vN`). A failed version is not retried by the timer until there is a newer one; Update now, or `sudo bash /opt/ai-workspace/current/deploy/update.sh --now`, retries it. The three newest releases are kept.
- **Never back.** Migrated data refuses older code, so a version is installed only when it contains the running revision. Otherwise Settings says why, and the host waits: after switching from main to a release that is older, after `main` was rewritten, or in a [fork](#forks) with its own commits. It also waits when it cannot read which revision it runs. `sudo bash /opt/ai-workspace/current/deploy/update.sh --source /path/to/checkout` deploys a reviewed checkout as it is.
- **What you see.** The header speaks when something needs you: an available version, Reload after an update, or a failure. Settings → System shows the running version, progress and the latest result. When the build, tests or health check fail, the workbench starts a Build session with the output in the project whose repository is this installation's origin, and the header links it; when no project matches, a Workspace session investigates and drafts an issue for you to post if the repository isn't yours. Turn this off in Settings. On Releases a fix arrives only once it is merged and [released](#releasing).
- **Who decides.** The unprivileged application leaves empty files in its data directory (`update-requested`, `follow-releases`, `manual-updates`), and root's updater looks only at whether they exist. So the application can choose between this repository's main and its releases, never other code. Only the owner's browser can change them; agents cannot. `sudo touch /var/lib/ai-workspace/workbench/updates-paused` freezes updates on the host, including the button, until you remove the file.

Check a host's update state with `cat /opt/ai-workspace/current/.revision` (and `.version` on Releases), `sudo cat /var/lib/ai-workspace/host-update.json` and `journalctl -u ai-workspace-update -n 50`.

- **Agent image and harness CLIs.** The worker checks npm for new Codex and Claude Code releases, and Google's update manifest for the Antigravity CLI, every six hours (`AGENT_IMAGE_UPDATE_HOURS`, `0` turns it off) and when its image definition changes; it replaces the image only after a candidate built and still accepts every flag the worker passes.
- **Host tools.** Node.js, the GitHub CLI and Caddy follow the pins in the installed version's `deploy/versions.env`, each verified against its published checksum or the Go checksum database.
- **Certificates.** Caddy obtains and renews the app certificate and the preview wildcard through Cloudflare DNS.
- **System.** Unattended upgrades install security updates and reboot at 04:30 when needed; services start in order after boot. Docker container logs are capped, and the worker removes dangling images and orphaned resources. Installing Docker's buildx plugin (`docker-buildx-plugin` or `docker-buildx`) is recommended: Docker then builds with BuildKit, and the worker keeps the build cache under 2 GB.

### Releasing

Hosts on Releases install a version once its tag is on GitHub; nothing else is needed, and a GitHub Release object is optional. From a checkout of the repository, with `main` as you want to release it:

```sh
git fetch origin main
git tag -a v1.4.0 -m "v1.4.0" origin/main
git push origin v1.4.0
git ls-remote --tags origin v1.4.0    # verify: prints the tag
```

The tag must be higher than the last one, without a suffix, and on `main`: `v1.4.0-rc.1` and tags on other branches are ignored. To withdraw a version before hosts take it, delete its tag at the origin (`git push origin :refs/tags/v1.4.0`). A host that already installed it keeps it, so release a fix with a higher version.

### Forks

An installation follows the repository it came from: the checkout's origin, or `--repo`.

- **Follow main in a fork** (`--channel main`, or Settings → System on a running installation). A fork's `main` moves only when you sync it or merge to it, so you still decide when updates arrive. GitHub copies only the default branch to a fork, without tags, and Sync fork updates branches, not tags, so "No release to install" is normal there.
- **To follow releases in a fork instead**, copy the tags. Sync the fork's `main` first, since only tags on it count:

  ```sh
  git remote add upstream https://github.com/sebastianappelberg/ai-workspace.git
  git fetch upstream --tags
  git push origin --tags
  git ls-remote --tags origin 'v*'    # verify: lists the versions
  ```

- **A fork with its own commits** should follow main or [tag its own releases](#releasing): upstream's releases never contain those commits, so they are never installed over them.
- **Move a host to a fork** by running its installer with the new address. Configuration, data and update settings stay:

  ```sh
  sudo bash /opt/ai-workspace/current/deploy/install.sh --app work.example.com --preview preview.example.com \
    --repo https://github.com/YOU/ai-workspace
  sudo git -C /opt/ai-workspace/source remote get-url origin    # verify
  ```

  For a private fork give the SSH address. The installer prints the host's deploy key; **a person** adds it, read-only, under the fork's Settings → Deploy keys. GitHub accepts a key on one repository only, so remove it from the old one first, then run the installer again. Nothing changes until the host can read the fork. If the fork is behind what the host runs, the host waits until it catches up.
  For a server made by `scripts/launch.py`, then set `"repository"` in its receipt to the same address: `up` passes that repository to the installer each time, and would move the host back.
- **A local checkout** moves with Git alone: see [local updates](local.md#updates).

## Authentication and networking

GitHub owner logins last thirty days and renew during interaction with a visible, focused workspace window, at most once every five minutes. Background polling and event streams do not renew them. Login records stay in SQLite across restarts and updates, and sign-out revokes the current login. Reauthentication returns to the selected session with its unsent message preserved in that browser. API authentication failures include a credential-free `auth.reason`: `cookie_missing`, `session_invalid`, `session_expired`, or `owner_changed`.

Session previews use `s-SESSION-p-PORT.PREVIEW_HOST` with a distinct HTTPS `PREVIEW_ORIGIN`. Open in tab and share links use this gateway on hosted installations, even when the local container engine also reports a `.localhost` address. Those local addresses are used only when Workbench itself is opened locally. Caddy routes both the application and wildcard preview hostnames to the application listener on loopback port 3000; WebSocket upgrades pass through for terminals and HMR. Do not enable development authentication remotely.

Over HTTPS, the cookies for owner sign-in, setup and preview access have `__Host-` names, which browsers accept only from the exact host. Code in a preview therefore cannot replace them through a shared parent domain such as `example.com`, and the unprefixed names are never accepted. Plain `http://localhost` keeps the unprefixed names. One limit remains: when the application and previews share a parent domain, a preview can still flood that domain with cookies, pushing the real ones out of the browser or making requests too large, which denies access but does not grant any. Clearing the domain's cookies recovers. Only a preview host on a separate registrable domain prevents it.

Collected production logs live in `operations-logs.sqlite` in the data directory, capped at 1 GB and 14 days. Backups leave them out: apps send what they still hold again after a restore.

The operations runner (`ai-workspace-runner`) runs under its own `workspace-runner` user with no Docker access, writes only to `/var/lib/workspace-runner`, and reads `/etc/ai-workspace/runner.env`. It reaches the application at `WORKSPACE_URL` with its own `RUNNER_TOKEN`, which the application also holds in `app.env`. A host that received its first runner release from an older update script sets the runner up on the next timer run, within half an hour. Updates issue that token on an existing host, never rotate it, and keep the runner monitoring while agent turns finish. It stops only just before the application does. Its directory holds signing keys, the intake key that platform tokens are sealed to, and platform tokens (`credentials/`, which older runners named `accounts/` and which is renamed on start), and `deploy/backup.sh` includes it in an unencrypted archive, so **keep copies of backups encrypted**. See [project operations](architecture.md#project-operations), including what a session with a container engine could reach.

**Platform connections.** Settings → Connections takes one Cloudflare **user** API token, with read access to Pages and Workers, plus Workers CI for Workers Builds. The browser seals it to the runner's intake key, so it's readable only in `/var/lib/workspace-runner/credentials/`. Disconnect makes the runner forget it, after any replacement it's still checking. Revoke it at Cloudflare as well. Deleting `intake-x25519.json` makes the runner create a new intake key, after which tokens already stored keep working.

**Passkeys.** The runner checks every passkey signature against `RUNNER_APP_ORIGIN` in `runner.env`. The install and every update write it from `APP_ORIGIN` in `app.env`, and the application has no way to change it. Passkeys are bound to that exact hostname, so moving the workbench to another hostname means adding them again. The runner keeps only their public keys, in `/var/lib/workspace-runner/passkeys/`. If every passkey is lost, reset them on the host, which the application can't do: `sudo rm /var/lib/workspace-runner/passkeys/owner.json`. Keep `journal.json`: it lists the approvals the runner used, so one can't run twice or resume after a reset. Keep `access.json` too: it holds what was narrowed or revoked of the owner's access grants. Without it, a revoked grant still in the application's records would verify again. The next passkey added in Settings is then accepted on its own, so add it straight away. Monitoring and reads carry on meanwhile. Only applying batches waits.

The application uses `WORKER_URL=http://127.0.0.1:3081`. The worker uses `WORKSPACE_URL=http://127.0.0.1:3000`, `WORKER_PORT=3081`, and the same randomly generated `WORKER_TOKEN`. Session containers reach the worker's capability-authenticated tools at `host.docker.internal:3081`: Docker gives session networks addresses from `172.20.0.0/14` and the firewall admits port 3081 only from `172.16.0.0/12`. Never expose the Docker daemon.

Application variables contain data storage, the worker gateway credential, initial model defaults and the update notice file; the owner's sign-in app lives in `owner.json`. The worker environment contains only its callback credential, runtime paths, image, subscription credential paths, and optional GitHub delivery override. Caddy's environment holds the hostnames and the zone-scoped DNS token. Session containers receive none of these infrastructure credentials. Provider credentials go only to the executing provider's home.

## Operation

Draft PRs stay drafts while checks run: review the result and merge on GitHub, because the worker never merges a pull request. A direct merge to main happens only when you ask for one ([deliveries](architecture.md#deliveries)). Disconnect/reconnect GitHub if trusted access expires; sign in to a subscription again from Settings when its login cannot be renewed. Subscription failures remain separate from environment/container errors. Project and session diagnostics retain bounded redacted causal evidence.

Code checkpoints restore Git code only. Development databases and caches live in named Docker volumes. Sleeping or stopping the worker preserves them. Resetting development data deletes only that session's volumes and requires an explicit owner action.

Hetzner's daily backups cover the whole disk. For a consistent backup of your own, `deploy/backup.sh` stops the worker, session containers, application and Caddy, and backs up the application/runtime/login storage, configuration, releases, TLS material and the `workbench-*` Docker volumes; a filesystem backup of only SQLite does not include backing-service data. Restore trusted backups with `deploy/restore.sh` on an isolated host, verify SQLite integrity and volume contents, and rehearse owner authentication and preview isolation before starting the worker. `scripts/hetzner-lifecycle.py` snapshots, restores and retires a Hetzner server around such a rehearsal.

Hosted acceptance requires the actual host, valid provider logins, and an explicitly selected disposable GitHub repository. It must include both providers, an interactive preview, warm reload, a backing database, terminal reconnect, and a reviewed draft PR. Do not claim hosted acceptance from local fixture tests.

### Rolling back

- **A release fails its health check.** `deploy/update.sh` rolls back by itself: the previous release, its Node.js, and the database copy migrations took.
- **A release starts but is bad.** Nothing rolls this back automatically. Migrated data refuses older code, so going back to an earlier release means restoring its `workbench.sqlite.pre-vN` copy and losing everything written since. Fixing forward is the normal route: merge the fix to `main`, and [release it](#releasing) for hosts on Releases.
- **The whole host needs recovering.** `sudo deploy/rollback.sh /path/to/backup.tar.gz` runs `deploy/restore.sh` on a backup made earlier with `deploy/backup.sh`, then starts the application. It replaces **all** data with the backup's, and starts the application without the verification `restore.sh` asks for, so verify locally before starting Caddy and the worker. Updates make no such backup, so take one before you might need it.

### Session process and thread limits

The worker's `CONTAINER_PIDS_LIMIT` setting defaults to **1024** per agent, runtime (including setup, preview, commands and validation), and backing-service container. It must be a positive safe integer; zero, negative and fractional values are rejected. Linux counts each thread against this limit. This is a worker setting, not a project environment field. The local launcher reads it from `.env.local` or the launching shell (the shell takes precedence), validates it and forwards it only to the worker.

Credential-only harness probes use 256, file helpers 16, and the session-private Docker engine 8192. Trusted maintenance, login and engine-template builder containers set no limit and follow the Docker daemon's default; there is no separate preview container.

Restart the worker after changing the setting. It applies when containers are created: each new agent invocation picks it up, but existing runtime and service containers must be recreated while preserving their data volumes. Sleeping and waking only stops and starts these containers, so it does not update their limits. Images, dependency snapshots and engine data templates do not cache these Docker host options and need no rebuild.
