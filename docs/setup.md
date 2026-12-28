# Setup Guide

This runbook covers setting up AI Workspace from a fresh clone, locally or on a hosted server. It is written for both people and coding agents (`AGENTS.md` / `CLAUDE.md`).

Steps marked **`[You]`** require a person (browser sign-ins, API tokens, DNS records, or host-wide service decisions). Every **`[You]`** step is followed immediately by a command you or your agent can run to verify it.

## Choose your path

| Path                                  | Best for                                                            | Entry point                                                                     | Guide                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Local**                             | Running on your own machine (`http://localhost:3080`)               | `npm run local` (or `npm run local:dev`)                                        | [Local setup](#local-setup)                                                                 |
| **Hosted (new Hetzner Cloud server)** | Automated Ubuntu 24.04 provisioning with Cloudflare DNS             | `python3 scripts/launch.py up --domain example.com`                             | [Hosted setup: new Hetzner server](#option-b-new-hetzner-cloud-server-launchpy-up)          |
| **Hosted (existing server)**          | Debian, Ubuntu, or Raspberry Pi OS (`amd64`/`arm64`) with `systemd` | `python3 scripts/launch.py install --host …` or `sudo bash deploy/install.sh …` | [Hosted setup: existing server](#option-a-existing-debian-ubuntu-or-raspberry-pi-os-server) |

- **Local platform support:** Linux is tested. macOS and Windows with Docker Desktop have not been recently verified; [issue reports](https://github.com/sebastianappelberg/ai-workspace/issues/new/choose) are welcome. GitHub Actions runs `npm run verify` on Linux, macOS, and Windows (Docker-dependent suites run on Linux only); a macOS failure does not fail the run.
- **Local addresses:** The workbench listens on `127.0.0.1:3080` (`http://localhost:3080`, configurable via `HOST` and `PORT` in `.env.local`). The worker gateway listens on `0.0.0.0:3081` (`PORT + 1`) so Docker containers can reach it at `host.docker.internal`; in local mode `WORKER_PEERS` is unset (so port `3081` is reachable from other network interfaces unless blocked by your host firewall, though all requests still require `WORKER_TOKEN` or an execution capability token). Session previews use `http://s-SESSION.localhost:PORT` from `PREVIEW_PORTS` (default `41000-41999`).

### Upstream vs. fork

- **Upstream (`sebastianappelberg/ai-workspace`)** is simplest. New local profiles and new hosted installs follow tagged `vMAJOR.MINOR.PATCH` releases on `main` (`--channel release`) by default.
- **Forks:** When GitHub creates a fork, it copies branches without tags, and **Sync fork** updates branches only. Running a new hosted install with the default `--channel release` against a fork without tags fails with `has no release to install: no vMAJOR.MINOR.PATCH tag on its main`. Either:
  - Follow `main` (`--channel main` on hosted, or **Settings → System** in an existing installation). A fork's `main` moves only when you sync or merge to it, so you still control when updates arrive.
  - Or sync your fork's `main` first and copy upstream tags:

    ```sh
    git remote add upstream https://github.com/sebastianappelberg/ai-workspace.git
    git fetch upstream --tags
    git push origin --tags
    git ls-remote --tags origin 'v*'    # verify: lists vX.Y.Z tags
    ```

- **No downgrades:** Data migrations (`server/migrations.ts`) are forward-only, and updaters install a target only if it contains the currently running commit. A fork with its own commits cannot downgrade to upstream release tags—keep following `main` or tag your own higher `vMAJOR.MINOR.PATCH` releases on `main` (see [Releasing](deployment.md#releasing)).

## Prerequisites

Run the check commands below for your target environment before starting.

### System, tools, and hardware

| Requirement           | Local                                  | Hosted                                                                                                                                      | Check command & expected result                                                                        |
| --------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| **OS & init**         | Linux tested; macOS/Windows unverified | Debian, Ubuntu, or Raspberry Pi OS (`amd64`/`arm64`) with `systemd` (not a container)                                                       | `uname -sm`<br>Hosted: `test -d /run/systemd/system && dpkg --print-architecture` → `amd64` or `arm64` |
| **CPU & RAM**         | 4 vCPU / 8 GB RAM recommended          | 4 vCPU / 8 GB RAM recommended (Hetzner default: `cx33`)                                                                                     | `nproc` and `free -h` (or `grep MemTotal /proc/meminfo` on minimal Linux)                              |
| **Disk**              | Space for Docker images & checkouts    | ≥ 10 GB free on `/var/lib` and Docker root for install; ≥ 30 GB recommended for projects (Raspberry Pi: boot from SSD)                      | `df -h /var/lib`                                                                                       |
| **Node.js**           | 24+ (`node` & `npm`)                   | Installed & pinned by `deploy/install.sh` under `/opt/ai-workspace` (host Node.js untouched)                                                | Local: `node -v && npm -v` → `v24.x` or newer                                                          |
| **Docker**            | Running Docker Engine (20.10+)         | Running Docker Engine (20.10+), or `install.sh` installs `docker.io`. Snap Docker and `podman-docker` are unsupported                       | `docker info --format '{{.ServerVersion}}'` → prints version, exits `0`                                |
| **Git**               | Git CLI                                | Installed by `install.sh` if missing (`git` needed on your machine for `launch.py`)                                                         | `git --version`                                                                                        |
| **Python 3**          | Python 3.10+ for operations checks     | Required on your machine for `launch.py` (`python` or `py -3` on Windows) and `deploy/check-proxy.py`; installed on server if missing       | `python3 --version`                                                                                    |
| **GitHub CLI (`gh`)** | Optional (used in Settings/workflows)  | Optional on your machine for `launch.py` auto-adding/removing private-repo deploy keys; installed for host under `/opt/ai-workspace/bin/gh` | `gh auth status`                                                                                       |

### Provider subscriptions (at least one required for agent turns)

AI Workspace runs the official **Claude Code**, **Codex**, and **Antigravity** CLIs using your own paid subscriptions—never API keys or Google Cloud projects:

- **Claude:** paid Claude subscription (Claude Code CLI)
- **Codex:** paid ChatGPT subscription (Codex CLI)
- **Antigravity:** paid Google AI Pro subscription (Google account OAuth only)

Missing subscriptions do **not** block startup or health checks; you can sign in after the workbench is running. You are responsible for complying with each provider's terms of service; AI Workspace is not affiliated with Anthropic, OpenAI, or Google.

### Hosted DNS, domains, ports, and cookie rules

Plan these before running a hosted install:

1. **Two distinct whole hostnames** in a domain you control (e.g. `ai.example.com` for `--app` and `preview.ai.example.com` for `--preview`; in `launch.py`, single labels like `work` and `preview` expand under `--domain`).
   - **Whole hostnames only:** path prefixes such as `example.com/ai` are not supported.
   - **Disjoint hierarchy:** `--app` must **not** lie underneath `--preview` (for example, `work.preview.example.com` under `preview.example.com` is rejected).
2. **Server ports:**
   - TCP `3000`, `3002`, and `3081` must be free on the server (used by the application, internal TLS-ask listener, and worker gateway).
   - TCP `80` and `443` must be free on the server and reachable from the internet unless you use `--proxy external` (in which case your web server owns `80`/`443` and proxies to `127.0.0.1:3000`).
3. **TLS / front-door mode:**

   | Mode                         | DNS requirement                                                                                                                        | Notes & limits                                                                                                                                                                                                                                                                                                                                                                      |
   | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `--tls cloudflare` (default) | DNS hosted at Cloudflare; `APP_HOST` and `*.PREVIEW_HOST` `A`/`AAAA` records set to **DNS only (grey cloud / orange-cloud proxy OFF)** | Caddy obtains a wildcard certificate via DNS-01. Needs a Cloudflare API token with **Zone → Zone → Read** and **Zone → DNS → Edit** scoped to that zone. Cloudflare's proxy is refused because its edge certificates do not cover deep preview subdomains.                                                                                                                          |
   | `--tls on-demand`            | Any DNS provider supporting wildcards; `APP_HOST` and `*.PREVIEW_HOST` `A`/`AAAA` records must point to the server **first**           | No Cloudflare token on the server. Ports `80` and `443` must be open to the internet. Let's Encrypt issues ~50 new certificates per registered domain per week (renewals do not count); each new session/port waits a few seconds on first open and publishes `s-SESSION-p-PORT.PREVIEW_HOST` in public Certificate Transparency logs (still gated by owner sign-in or share link). |
   | `--proxy external`           | DNS pointing to your reverse proxy                                                                                                     | The workbench runs no Caddy; your nginx, Caddy, or Traefik terminates TLS on `443` and forwards both hostnames (with original `Host` header, WebSockets, and unbuffered SSE) to `127.0.0.1:3000`. Verify with `deploy/check-proxy.py`.                                                                                                                                              |

4. **Cookie isolation warning:**
   - Previews execute agent-authored code in the browser. Do **not** put `--preview` under a domain whose other apps set domain-wide cookies (such as `.example.com`), because browsers send those parent-domain cookies to previews.
   - Over HTTPS, workbench auth, setup, and preview cookies use `__Host-` names bound to their exact host. However, if `--app` and `--preview` share a registrable domain (`example.com`), a preview can still flood `.example.com` with cookies and push valid cookies out or exceed header limits (denying access until you clear the domain's cookies). Use a separate registrable domain for `--preview` to prevent both risks.

---

## Local setup

Run these steps on your machine from a terminal.

1. **Clone the repository:**

   ```sh
   git clone https://github.com/sebastianappelberg/ai-workspace.git
   cd ai-workspace
   ```

   To start on a tagged release instead of `main` (recommended if you want the launcher to step from release to release), detach at the latest release tag before starting:

   ```sh
   git switch --detach v1.4.0    # replace with desired tag; run `git switch main` to follow main instead
   ```

2. **Install dependencies and build:**

   ```sh
   npm ci
   npm run build
   ```

   Expected output: completes with exit code `0` and writes `dist/index.html` via `vite build` alongside the TypeScript check.

3. **Build the agent container image:**

   ```sh
   npm run local:image
   ```

   Expected output: prints the Codex, Claude Code, and Antigravity CLI versions being built into `workspace-agent:local`, runs `docker build`, and verifies the adapters.

4. **Run local readiness checks:**

   ```sh
   npm run local:doctor
   ```

   Expected output (exit code `0`; creates `.env.local` and `.local/` on first run):

   ```text
   OK  Docker: Daemon 2x.x.x
   OK  Agent image: workspace-agent:local
   OPTIONAL  Codex subscription: ...
   OPTIONAL  Claude subscription: ...
   OPTIONAL  Antigravity subscription: ...
   OPTIONAL  Models: ...
   OPTIONAL  GitHub delivery: ...
   ```

   If `Docker` or `Agent image` reports `NEEDS SETUP`, fix that line first before continuing.

5. **Start the workbench:**

   ```sh
   npm run local
   ```

   Use `npm run local:dev` instead when developing the workbench itself (adds Vite HMR and automatic server/worker restarts on code edits).

   Expected output: repeats the `local:doctor` summary, starts the application, worker, and operations runner, prints:

   ```text
   Workspace: http://localhost:3080 (opened in your browser, signed in)
   Open it signed in from another browser with npm run local:open.
   Previews: http://preview.localhost:3080
   Data: /path/to/ai-workspace/.local/workbench-data
   Agent worker is running locally. Sign in from Settings → Subscriptions.
   ...
   Press Ctrl+C to stop.
   ```

   Set `OPEN_BROWSER=false` in `.env.local` if you do not want a browser opened automatically (where no browser can open, the launcher prints a two-minute one-time sign-in URL). Never run two launchers against the same database. Stop cleanly with `Ctrl+C` (stops the worker before the application).

   **Verify** from a second terminal while the launcher is running:

   ```sh
   curl -fsS http://127.0.0.1:3080/api/health
   npm run -s local:api -- /api/state | head -c 200; echo
   ```

   Expected: `/api/health` returns `{"ok":true,"product":"Hosted Agent Workbench"}`, and `local:api -- /api/state` returns JSON with exit code `0`.

6. **`[You]` Sign in to at least one provider subscription:**

   In the browser UI, open **Settings → Subscriptions** and complete sign-in for Claude, Codex, and/or Antigravity (or run `npm run local:login -- claude`, `-- codex`, `-- antigravity` in a terminal). Follow the CLI's browser URL / one-time code prompt (for Antigravity, use your personal Google AI Pro account).

   **Verify:**

   ```sh
   npm run local:doctor
   ```

   Expected: at least one provider line now prints `OK  <Provider> subscription: Subscription credential format found (online validity not checked).`

7. **`[You]` (Optional) Connect GitHub and select models:**

   Open **Settings → GitHub** to authorize private repository clones and trusted deliveries (or set `DELIVERY_TOKEN` in `.env.local`), and choose default provider/review models in **Settings**.

   **Verify:**

   ```sh
   npm run local:doctor
   ```

   Expected: `OK  GitHub delivery` (and `OK  Models` once all model slots are set).

---

## Hosted setup

### Option A: Existing Debian, Ubuntu, or Raspberry Pi OS server

You can run the installer remotely from your computer with `scripts/launch.py install` (recommended: handles SSH uploads, receipt tracking, Cloudflare DNS records, private-repo deploy keys, and external reachability checks) or directly on the server with `deploy/install.sh`.

1. **`[You]` Prepare credentials, SSH access, and DNS:**
   - **If using `--tls cloudflare` (or letting `launch.py install` manage Cloudflare DNS):** Create a Cloudflare API token at `https://dash.cloudflare.com/profile/api-tokens` with **Zone → Zone → Read** and **Zone → DNS → Edit** limited to your domain's zone, and export it:

     ```sh
     export CLOUDFLARE_API_TOKEN="your-token"
     ```

     **Verify:**

     ```sh
     curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify
     ```

     Expected: JSON response with `"status":"active"`.

   - **Create DNS records (required for all direct `deploy/install.sh` installs—including `--tls cloudflare`—and for `launch.py install` without `CLOUDFLARE_API_TOKEN`):** `deploy/install.sh` never creates DNS records (it uses `CLOUDFLARE_API_TOKEN` only for Caddy's DNS-01 certificates and only warns if DNS is missing); only `scripts/launch.py` creates Cloudflare records automatically. Add `A` (and `AAAA` if IPv6 is configured) records for `ai.example.com` and `*.preview.ai.example.com` pointing to the server's public IP(s). At Cloudflare, keep both records **DNS only (grey cloud)**. `--tls on-demand` requires these records to resolve **before** Let's Encrypt can issue certificates.

     **Verify:**

     ```sh
     getent ahosts ai.example.com; getent ahosts test.preview.ai.example.com
     ```

     Expected: both print the server's IP address(es).

   - **If installing remotely via `launch.py install`:** Ensure `ssh root@203.0.113.5` (or a user with passwordless `sudo`) works non-interactively (accept host key once, load passphrase-protected keys with `ssh-add`).

     **Verify:**

     ```sh
     ssh -o BatchMode=yes root@203.0.113.5 true
     ```

     Expected: exits `0` with no prompt.

2. **Run preflight (`--check`) — changes nothing on the server:**
   - From your local clone with `launch.py` (replace host and hostnames):

     ```sh
     python3 scripts/launch.py install --host root@203.0.113.5 \
       --app ai.example.com --preview preview.ai.example.com --check
     ```

   - Or directly on the server from a clone (or via `curl ... | sudo ... bash -s -- --check ...`, see [Install on the server itself](deployment.md#install-on-the-server-itself)):

     ```sh
     sudo --preserve-env=CLOUDFLARE_API_TOKEN bash deploy/install.sh --check \
       --app ai.example.com --preview preview.ai.example.com
     ```

   Add flags as needed:
   - `--tls on-demand` (any DNS provider, no Cloudflare token on server) or `--proxy external` (behind your own web server).
   - `--channel main` (required for a new install from a fork without `vX.Y.Z` release tags; default is `release`, which requires a `vMAJOR.MINOR.PATCH` tag on `main`).
   - `--manual-updates` (wait for **Update now** in **Settings → System** instead of auto-installing updates).
   - `--no-auto-reboot` (recommended if other workloads share the server; installs security updates without the 04:30 reboot).
   - `--public-ip ADDRESS` (repeat for IPv6 when the server only sees private NAT addresses).
   - `--no-firewall` (installer neither checks nor modifies the server's firewall).
   - `--repo URL` (override repository URL; use SSH `git@github.com:OWNER/REPO.git` for private repositories).

   Preflight prints `OK`, `WARN` (informational, install proceeds), `WILL CHANGE` (what the installer will configure), or `NEEDS SETUP` (stops before making changes). Exit status is `0` when ready, `1` when something needs setup, and `2` for invalid flags.

3. **`[You]` Resolve any `NEEDS SETUP` items printed by `--check`:**
   - **Pre-existing Docker address pools outside `172.16.0.0/12`:** If Docker already existed and issues `192.168.x.x` addresses, add `"default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }]` to `/etc/docker/daemon.json` and restart Docker when existing containers may restart (`sudo systemctl restart docker`).

     **Verify:**

     ```sh
     docker info --format '{{json .DefaultAddressPools}}'
     ```

     Expected: includes `172.20.0.0/14`.

   - **Ubuntu 24.04 `sshd -T` check fails before first SSH use:** Start SSH once as printed by `--check`:

     ```sh
     sudo systemctl start ssh
     ```

     **Verify:** `sudo sshd -T | grep ^port` prints the SSH port(s).

   - **External proxy (`--proxy external`):** Configure your nginx, Caddy, or Traefik per [Behind your own web server](deployment.md#behind-your-own-web-server) (or do so right after install and re-run).
   - **Provider/router firewall:** Ensure TCP `80` and `443` reach the server from outside.
   - **Private repository when running `deploy/install.sh` directly on the server:** Generate/print the server's deploy key (`sudo bash deploy/install.sh deploy-key`) and add it read-only under the GitHub repository's **Settings → Deploy keys** (`launch.py install` does this automatically when `gh` is authenticated).

   **Verify readiness:** Re-run the exact `--check` command from step 2 and confirm exit code `0` (`Ready: nothing stops the install. Nothing was changed.`).

4. **Run the installation (same command without `--check`):**
   - With `launch.py`:

     ```sh
     python3 scripts/launch.py install --host root@203.0.113.5 \
       --app ai.example.com --preview preview.ai.example.com
     ```

   - Or on the server:

     ```sh
     sudo --preserve-env=CLOUDFLARE_API_TOKEN bash deploy/install.sh \
       --app ai.example.com --preview preview.ai.example.com
     ```

   When prompted by `deploy/install.sh` (if `--tls cloudflare` and `CLOUDFLARE_API_TOKEN` was not exported), paste the Cloudflare token. At the end, the installer prints the one-time browser setup URL (`https://ai.example.com/setup#code=…`, also stored in `/var/lib/ai-workspace/workbench/setup-code`).

   **Verify:**
   - With `launch.py`:

     ```sh
     python3 scripts/launch.py status --app ai.example.com
     ```

     Expected: `"installed": true`, all services `active`, and `Health: {'ok': True, 'product': 'Hosted Agent Workbench'}` (public HTTPS may take a minute for DNS/TLS propagation).

   - On the server:

     ```sh
     systemctl is-active ai-workspace ai-workspace-worker ai-workspace-runner ai-workspace-update.timer caddy
     curl -fsS http://127.0.0.1:3000/api/health
     ```

     (Omit `caddy` if `--proxy external`.)

   - From another machine:

     ```sh
     nc -zvw5 ai.example.com 80 && nc -zvw5 ai.example.com 443
     curl -fsS https://ai.example.com/api/health
     curl --max-time 5 http://ai.example.com:3081 || echo "OK: gateway unreachable externally"
     ```

     For `--proxy external`, run:

     ```sh
     python3 deploy/check-proxy.py --app ai.example.com --preview preview.ai.example.com
     ```

     Expected: all checks print `OK` (exit `0`; exit `4` is expected for an on-demand proxy whose wildcard preview cert is not issued until a real session preview opens).

5. **`[You]` Complete browser setup:**
   1. Open the printed `https://ai.example.com/setup#code=…` URL.
   2. Confirm creation of the private GitHub sign-in App on GitHub when redirected.
   3. Sign in with your GitHub account—that account becomes the single owner and deletes the setup code.
   4. Open **Settings → Accounts** and, under **Subscriptions**, sign in to Claude, Codex, and/or Antigravity.
   5. In **Settings → Accounts**, under **GitHub**, connect GitHub for private repositories and publishing changes.
   6. Optionally, in **Settings → Accounts**, under **Passkeys**, register a passkey (required for approving Operations actions), and review **Settings → System** for update channel (`Releases` vs `main`) and automatic updates.

   **Verify** (checks connection outcome and file presence only; never print `owner.json`, credential files, or raw SQLite metadata):
   - Owner setup completed (from any machine):

     ```sh
     curl -fsS https://ai.example.com/api/setup
     ```

     Expected: `{"setup":false}` (returns `{"setup":true,…}` until you create the sign-in app and finish signing in as owner).

   - Owner file, provider subscriptions, GitHub connection, and optional passkey (on the server):

     ```sh
     sudo test ! -e /var/lib/ai-workspace/workbench/setup-code && sudo test -s /var/lib/ai-workspace/workbench/owner.json && echo "OK: owner configured"
     for f in claude-credentials.json codex-auth.json agy-credentials.json; do
       sudo test -s "/var/lib/workspace-worker/login/$f" && echo "OK: $f" || echo "MISSING: $f"
     done
     sudo sqlite3 -readonly /var/lib/ai-workspace/workbench/workbench.sqlite \
       "SELECT CASE WHEN EXISTS(SELECT 1 FROM records WHERE kind='meta' AND id='github:status' AND json_extract(json_extract(data,'$.value'),'$.status')='connected') THEN 'OK: GitHub connected' ELSE 'MISSING: GitHub not connected' END;"
     sudo python3 -c 'import json, pathlib; p = pathlib.Path("/var/lib/workspace-runner/passkeys/owner.json"); n = len(json.loads(p.read_text())) if p.exists() else 0; print(f"OK: {n} passkey(s)" if n else "NONE: no passkeys registered")'
     ```

     Expected:
     - `OK: owner configured` (`setup-code` deleted and `owner.json` present).
     - `OK` for at least one provider subscription file (each provider you signed in to).
     - `OK: GitHub connected` once GitHub authorization finishes (`MISSING: GitHub not connected` while disconnected or pending).
     - `OK: <N> passkey(s)` if you registered a passkey (`NONE: no passkeys registered` if skipped).

### Option B: New Hetzner Cloud server (`launch.py up`)

`scripts/launch.py up` runs on your local machine (Linux, macOS, or Windows with `python`/`py -3`), creates an Ubuntu 24.04 Hetzner Cloud server (default `cx33`, 4 vCPU / 8 GB RAM, `fsn1`, daily backups on) behind a Hetzner firewall (TCP 22, 80, 443, ICMP), sets unproxied Cloudflare DNS records, adds a read-only deploy key if the repository is private, and runs `deploy/install.sh` over SSH.

1. **`[You]` Prepare tokens and SSH key:**
   - Create a Hetzner Cloud API token (**Read & Write**) and a Cloudflare API token (**Zone → Zone → Read** and **Zone → DNS → Edit** for the domain's zone). Export them or enter them when prompted (`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`).
   - Ensure your SSH keypair exists (default `~/.ssh/id_ed25519.pub` and matching private key; load it into `ssh-agent` if passphrase-protected).

   **Verify:**

   ```sh
   ls -l ~/.ssh/id_ed25519 ~/.ssh/id_ed25519.pub
   curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify
   ```

2. **Launch the server:**

   ```sh
   python3 scripts/launch.py up --domain example.com
   ```

   Common options: `--app LABEL_OR_HOST` (default `work`), `--preview LABEL_OR_HOST` (default `preview`), `--type cx33`, `--location fsn1`, `--ssh-key PATH`, `--repo URL`, `--channel release|main`, `--manual-updates`, `--tls cloudflare|on-demand` (`--tls on-demand` keeps the Cloudflare token off the server, though `up` still uses it to create DNS records). On Windows PowerShell, use `python` or `py -3` and pass `--ssh-key "$env:USERPROFILE\.ssh\id_rsa.pub"`.

   A receipt is saved to `~/.config/ai-workspace/<app host>.json`. If anything interrupts, rerun the **exact same `up` command** to resume without creating duplicates.

   **Verify:**

   ```sh
   python3 scripts/launch.py status --domain example.com
   ```

   Expected: server `"status": "running"`, `"backups": true`, `"installed": true`, and `Health: {'ok': True, 'product': 'Hosted Agent Workbench'}`.

3. **`[You]` Complete browser setup:**

   Open the printed `https://work.example.com/setup#code=…` URL and follow the same browser steps as [Option A, step 5](#option-a-existing-debian-ubuntu-or-raspberry-pi-os-server).

   **Verify:**

   From your machine, confirm owner setup finished:

   ```sh
   curl -fsS https://work.example.com/api/setup
   ```

   Expected: `{"setup":false}`. Then run the server-side owner, subscription, GitHub, and passkey verification commands from [Option A, step 5](#option-a-existing-debian-ubuntu-or-raspberry-pi-os-server) over SSH (`ssh root@<server-ip>`, using the first IP in `addresses` from `~/.config/ai-workspace/work.example.com.json`).

### Update channels and automatic updates

- **Channels (`--channel release|main`):** New installations default to `release` (follows highest `vMAJOR.MINOR.PATCH` tag on `main`, no suffix) and enable automatic updates (`ai-workspace-update.timer` runs every 30 minutes). New installs on `release` require at least one `vX.Y.Z` tag on `main` (use `--channel main` on a fork without tags).
- **Manual updates (`--manual-updates`):** Keeps checking, surfaces available versions in the header and **Settings → System**, and installs only when you click **Update now** (or run `sudo bash /opt/ai-workspace/current/deploy/update.sh --now`).
- **Changing later:** Switch between **Releases** and **main** or toggle automatic updates in **Settings → System**.

---

## Key operational details and gotchas

Keep these behaviors in mind when operating or modifying a hosted installation:

- **Identifying your own Caddy vs. the workbench's:** The installer and updater treat `/etc/systemd/system/caddy.service` as the workbench's only if it contains the exact line `Description=Caddy, the AI Workspace's TLS front end`. If you write or adapt your own Caddy systemd unit, give it a different `Description=` so the workbench never stops, replaces, or deletes it.
- **Switching TLS/proxy modes & Cloudflare token cleanup:**
  - Leaving Cloudflare mode (`--tls on-demand` or `--proxy external`) deletes `CLOUDFLARE_API_TOKEN` from `/etc/ai-workspace/caddy.env` (`[You]` revoke the token in Cloudflare if nothing else uses it).
  - When switching from `--tls cloudflare` to `--tls on-demand`, the installer restarts Caddy while the old token is still in `caddy.env` (for rollback safety) and rewrites `caddy.env` immediately afterwards, so **the running Caddy process keeps the old token in its environment/memory until Caddy is restarted again** (`sudo systemctl restart caddy`).
  - Switching to `--proxy external` stops, disables, and deletes the workbench's Caddy unit, `/etc/caddy/Caddyfile`, `/usr/local/bin/caddy`, and `/var/lib/caddy` (including its certificates).
- **`--tls on-demand` requires DNS first:** Both `APP_HOST` and `*.PREVIEW_HOST` must resolve to the server before Caddy can obtain certificates from Let's Encrypt. If DNS was added after installation, run `sudo systemctl restart caddy` to retry immediately instead of waiting for backoff.
- **Verify external proxies with `deploy/check-proxy.py`:** Run `python3 deploy/check-proxy.py --app ai.example.com --preview preview.ai.example.com` from another machine (or on the server) to verify HTTPS, intact `Host` forwarding, and WebSocket upgrades for both hostnames.
- **Restore requirements (`deploy/restore.sh`):** Restore only works on a host where the workbench is already installed (including `/etc/ai-workspace/caddy.env`) and requires a backup created by `deploy/backup.sh` that contains `etc/ai-workspace/caddy.env`, `etc/ai-workspace/worker.env`, and a matching `.sha256` file. A missing `caddy.env` stops install, update, backup, restore, and uninstall; backups from releases older than `--proxy external` cannot be restored onto a `--proxy external` host.
- **Docker must run for teardown (`down` / `uninstall.sh`):** Both `deploy/uninstall.sh` (including `--purge`) and plain `scripts/launch.py down` on an existing server (`kind: "host"`) refuse to proceed while Docker is stopped, because Docker must be queried to confirm no workbench containers or volumes remain (`sudo systemctl start docker` first).
- **Firewall behavior (`--no-firewall`) & worker gateway (`3081`):**
  - `--no-firewall` tells the installer neither to inspect nor modify the host firewall (remembered in `/var/lib/ai-workspace-update/installed` for future runs).
  - Even without firewall changes, the worker rejects gateway connections on port `3081` from outside `127.0.0.1` and `WORKER_PEERS` (`172.16.0.0/12`). However, **other machines on a private network inside `172.16.0.0/12` (such as AWS's default `172.31.0.0/16` VPC) can reach port `3081`** (requests still require an execution-scoped capability token).
  - If `ufw` is inactive and already has saved `deny`/`reject` rules, the installer leaves `ufw` inactive so it does not accidentally lock out SSH.
- **Ubuntu 24.04 `sshd -T` preflight failure:** On fresh Ubuntu 24.04 servers using socket-activated SSH, `sshd -T` fails until `/run/sshd` exists from an SSH connection or service start. `--check` reports the fix: `sudo systemctl start ssh`.
- **Deploy-key cleanup on `launch.py down`:** `launch.py down` only deletes a GitHub deploy key if the receipt (`~/.config/ai-workspace/<app host>.json`) records the exact integer `id` returned by its own `POST repos/OWNER/REPO/keys` call for that repository and matching public key. Any key added manually by a person, moved to another repository, pre-existing, or recorded in a legacy receipt (before 2026-12-17) is left in place and printed with its repository and `SHA256:…` fingerprint for manual removal under **Settings → Deploy keys** (acknowledge afterwards with `--deploy-key-removed` if needed).

---

## Verification & common failures

### Quick health & diagnostics commands

- **Local:**
  - `npm run local:doctor` — Docker, agent image, subscription files, models, GitHub connection.
  - `npm run -s local:api -- /api/state` — full owner state JSON without exposing secrets.
  - `npm run verify` — TypeScript check, Vite build, `oxlint`, `prettier --check`, and unit/API tests (`npm test`). `npm run verify:unit` leaves out the slow launcher tests, which `npm run test:launcher` runs.
- **Hosted:**
  - `python3 scripts/launch.py status --app ai.example.com` (or `--domain example.com`).
  - `sudo journalctl -u ai-workspace -u ai-workspace-worker -u ai-workspace-runner -u caddy -n 50`.
  - `sudo journalctl -u ai-workspace-update -n 50` and `sudo cat /var/lib/ai-workspace/host-update.json`.

### Common failures and fixes

| Symptom                                                         | Cause & fix                                                                                                                                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Port 3080 is unavailable` (local)                              | Another launcher or service uses `3080`/`3081`. Stop it, or change `PORT` in `.env.local`.                                                                                                                           |
| `Agent image: Run npm run local:image`                          | `workspace-agent:local` is not built yet. Run `npm run local:image`.                                                                                                                                                 |
| `No release to install: no vMAJOR.MINOR.PATCH tag on its main`  | Installing a fork without tags using the default `release` channel. Pass `--channel main`, or fetch and push upstream tags (`git fetch upstream --tags && git push origin --tags`).                                  |
| `Docker networks: address pools are not set`                    | Pre-existing Docker hands out `192.168.x.x`. Add `"default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }]` to `/etc/docker/daemon.json` and run `sudo systemctl restart docker`.                          |
| `couldn't check, because this failed: sshd -T`                  | Fresh Ubuntu 24.04 hasn't created `/run/sshd` yet. Run `sudo systemctl start ssh` and re-run `--check`.                                                                                                              |
| `goes through Cloudflare's proxy`                               | Orange-cloud proxy is enabled in Cloudflare DNS. Switch `APP_HOST` and `*.PREVIEW_HOST` to **DNS only** (grey cloud) and rerun.                                                                                      |
| `Caddy, the web server in front of the workbench, does not run` | Check `sudo journalctl -u caddy -n 50`. For `--tls on-demand`, verify DNS resolves (`getent ahosts ...`) and ports `80`/`443` are reachable, then run `sudo systemctl restart caddy`.                                |
| `a container cannot reach the worker's gateway (port 3081)`     | Host firewall blocks `172.16.0.0/12` → port `3081`, or `WORKER_PEERS` in `/etc/ai-workspace/worker.env` overrides the systemd unit's `172.16.0.0/12`. Allow TCP `3081` from `172.16.0.0/12` and rerun the installer. |

## Further reading

- [Local operation](local.md) — profiles, auto-updates, environment capabilities (volumes, caches, toolchains, nested container engine), and running the workbench in its own preview.
- [Hosted deployment](deployment.md) — external reverse-proxy configs (nginx, Caddy, Traefik), moving to another hostname, backups/restore, host update internals, and passkeys/operations runner.
- [Using the workspace](using.md) — projects, sessions, previews, checkpoints, and deliveries.
- [Architecture](architecture.md) — internal system design, state machines, and security model.
- Need help or found a bug? [Open an issue](https://github.com/sebastianappelberg/ai-workspace/issues/new/choose). To report a security issue privately, see [SECURITY.md](../SECURITY.md).
