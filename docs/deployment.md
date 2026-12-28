# Hosted deployment

Deploy privately for one owner on one Docker host. For a step-by-step onboarding checklist with prerequisites, person-only markers, and verification commands, start with [the setup guide](setup.md#hosted-setup). The application runs as an unprivileged user without Docker access; a separate trusted worker owns Docker and narrowly authenticated gateway operations. The workbench's own Caddy terminates TLS in front of both, or [a web server of yours](#behind-your-own-web-server) does. Multi-host scheduling and teams are outside this release. See [SECURITY.md](../SECURITY.md) to report security vulnerabilities privately.

## Launch

One command on your machine creates everything on Hetzner Cloud with Cloudflare DNS; everything after that happens in the browser. For a server you already have, see [below](#on-a-server-you-have).

```sh
python3 scripts/launch.py up --domain example.com
```

It asks for a Hetzner Cloud token (read & write) and a Cloudflare API token with **Zone → Zone → Read** and **Zone → DNS → Edit**, limited to that zone (the launcher looks the zone up, and Caddy's DNS module needs both to renew certificates) (or reads `HCLOUD_TOKEN` and `CLOUDFLARE_API_TOKEN`), then:

1. uploads your SSH public key (`--ssh-key`, default `~/.ssh/id_ed25519.pub`) and creates a cloud firewall that admits only SSH, HTTP and HTTPS;
2. creates an Ubuntu 24.04 server (`--type cx33`, `--location fsn1`) with Hetzner's daily backups switched on;
3. points `work.example.com` and `*.preview.example.com` at it (`--app`, `--preview`, as labels below `--domain` or as whole [hostnames](#hostnames)), unproxied; it reuses records that already point there, refuses to take over ones that point elsewhere or are proxied, and records only the ones it created;
4. when the repository is private, gives the server its own read-only deploy key (through `gh` when it is signed in, otherwise it shows the key to add);
5. runs `deploy/install.sh` over SSH (installing the latest release, unless you add `--channel main`; `--manual-updates` makes later ones wait for you), handing it the DNS token on its input rather than a command line, and opens `https://work.example.com/setup` with the setup code.

The receipt (`~/.config/ai-workspace/<app host>.json`) records resource ownership and progress, without API tokens. Keep it. If a launch stops, rerun the **same `up` command** on the same computer: it reuses the server and other recorded resources, replaces the uploaded installer, and finishes installation. Existing receipts remain supported. It preserves installed settings and data. A per-receipt OS lock prevents simultaneous launch/teardown commands on that computer. New resources carry an installation-specific marker so a lost create response can be recovered without creating another server. An unresolved create is reported rather than blindly retried.

On Windows, use your Python 3 command (`python` or `py -3`) and an existing SSH public key with its matching private key. For example, from PowerShell:

```powershell
python scripts/launch.py up --domain example.com --repo https://github.com/OWNER/REPO --ssh-key "$env:USERPROFILE\.ssh\id_rsa.pub"
```

If the key has a passphrase, load it into `ssh-agent` first. SSH uploads use UTF-8 bytes with Linux line endings on every platform, for both the shell script and the DNS token. Tokens are entered privately; the cloud token never reaches the server and nothing secret goes into cloud-init, which session containers might read through the provider's metadata service.

Installation success means the application, worker and Caddy are active and local application health responds. DNS propagation and the first public HTTPS certificate may take longer. `--tls on-demand` keeps the Cloudflare token off the server ([certificates](#certificates)); `up` itself still needs it for the DNS records. Check the server, application health and any unfinished step with:

```sh
python3 scripts/launch.py status --domain example.com
```

### Tear down

```sh
python3 scripts/launch.py down --domain example.com
```

It selects the same receipt, describes the permanent deletion of the server, its disk and provider backups, and asks once. Use `--app LABEL` for a nondefault app label. `--receipt PATH` is still available for status and teardown; the existing `--confirm SERVER_ID` remains supported, and `--yes` confirms noninteractively.

Teardown removes the installation's server, owned firewall, cloud SSH key, primary IPs and DNS records, and the GitHub deploy key where the receipt proves that the launcher gave it. Reused DNS records, DNS records pointing elsewhere, resources reassigned to other servers and unrelated snapshots are preserved. GitHub key cleanup uses the authenticated `gh` CLI and the exact public key/ID, never a title alone. [Which deploy keys `down` deletes](#deploy-keys) explains the proof; any other key stays, and `down` names its repository and fingerprint, also when the server goes. If automatic GitHub cleanup cannot run, remove that host's key under the repository's Settings → Deploy keys, then acknowledge it with `down --domain example.com --deploy-key-removed`.

Cleanup progress is saved after each resource. A provider failure does not stop independent cleanup, including server removal, but the command exits unsuccessfully and retains the active receipt with the remaining work. Rerun the **same `down` command** to continue. Only confirmed missing resources count as already deleted; permission errors and exhausted retries are reported. Once cleanup finishes, the receipt is archived as `<app host>.removed.json`; running `down` again reports that it is already removed. A subsequent fresh `up` creates a new installation and a new SSH host-key pin while preserving the earlier audit files.

Teardown covers launcher-owned resources. Your domain, provider accounts/API tokens, separately created snapshots, and the GitHub sign-in app created during browser setup remain under your control.

## On a server you have

The installer runs on Debian, Ubuntu or Raspberry Pi OS (amd64 or arm64) with systemd, new or already running other things. It keeps what is there: an existing Docker is not upgraded, reconfigured or restarted, an existing firewall only gains rules (ufw) or stays untouched (others), and your own Node.js and GitHub CLI stay as they are. What it cannot leave alone it reports first, before it changes anything.

It needs:

- root, or a user with passwordless `sudo`;
- TCP ports 80 and 443 reachable from the internet (forwarded, for a home network), and free for the workbench's own Caddy. If a web server already has them, put the workbench [behind it](#behind-your-own-web-server);
- TCP ports 3000, 3002 and 3081 free on the server;
- 10 GB of free disk for the install and 30 GB or more for projects, also where Docker keeps its data; 4 CPUs and 8 GB of memory are recommended. A Raspberry Pi should boot from an SSD;
- the user and group names `workspace`, `workspace-worker`, `workspace-runner` and, for its own Caddy, `caddy` unused: the installer makes these accounts itself, and one of them controls the server through Docker. It accepts existing ones only from an installation it recorded, or from a finished one of an earlier version;
- two [hostnames](#hostnames) in a domain of yours, at any DNS provider.

Then choose what is in front of it. All three run the same version and can be [changed later](#changing-it-later).

| You have | Options | Certificates |
| --- | --- | --- |
| DNS at Cloudflare (recommended) | none, or `--tls cloudflare` | a wildcard through DNS, before anybody visits; needs an API token |
| DNS anywhere else | `--tls on-demand` | one per hostname, when it is first opened; no token ([what that means](#certificates)) |
| a web server on ports 80 and 443 | `--proxy external` | your web server's ([how](#behind-your-own-web-server)) |

**Only a person can do these**, each with the command that verifies it:

| Step | Verify |
| --- | --- |
| Only with `--tls cloudflare`: create an API token at <https://dash.cloudflare.com/profile/api-tokens> with **Zone → Zone → Read** and **Zone → DNS → Edit**, for that zone only, and put it in `CLOUDFLARE_API_TOKEN` | `curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify` |
| Unless `launch.py install` has a Cloudflare token: add the [DNS records](#dns-records) | `getent ahosts ai.example.com; getent ahosts test.preview.ai.example.com` |
| Forward ports 80 and 443, or open them in the provider's firewall, if there is one in front of the server | from another machine, once it runs: `nc -zvw5 ai.example.com 443` |
| Only with `--proxy external`: give your web server the two hostnames and certificates for them | `python3 deploy/check-proxy.py --app ai.example.com --preview preview.ai.example.com` |
| [Setup in the browser](#setup-in-the-browser) | `curl -fsS https://ai.example.com/api/health`, then sign in |

### Install from your computer

```sh
python3 scripts/launch.py install --host root@203.0.113.5 \
  --app ai.example.com --preview preview.ai.example.com --check    # only checks
python3 scripts/launch.py install --host root@203.0.113.5 \
  --app ai.example.com --preview preview.ai.example.com
python3 scripts/launch.py status --app ai.example.com              # verify
```

`--host` is any SSH destination, including a name from `~/.ssh/config`; the launcher uses your own SSH configuration and known hosts, or `--ssh-key`. It runs the [checks](#checks), creates the two DNS records when `CLOUDFLARE_API_TOKEN` is set, whichever options you chose (it refuses to go on while any record of these names points elsewhere or is proxied; `--check` says so too), gives a private repository its deploy key, installs, and then tests from your computer that ports 80 and 443 can be reached and that the worker's internal gateway does not answer. Like `up`, it keeps a receipt, can be rerun after an interruption, and takes `--repo`, `--channel` and `--manual-updates`. `--tls` and `--proxy` are passed on; with `--proxy external` it tests your web server from your computer instead, and does not judge port 80. It installs the repository of your checkout's origin, so in a [fork](#forks) without release tags add `--channel main`.

### Install on the server itself

```sh
repo=sebastianappelberg/ai-workspace
clone=$(mktemp -d)
git clone --quiet --bare --filter=blob:none "https://github.com/$repo" "$clone"
tag=$(git -C "$clone" tag --merged refs/heads/main --sort=-version:refname |
  grep -E '^v(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$' | head -1)
echo "Latest release: ${tag:?This repository has no release on main yet}"
commit=$(git -C "$clone" rev-parse "refs/tags/$tag^{commit}")
curl -fsSL "https://raw.githubusercontent.com/$repo/${commit:?}/deploy/install.sh" | \
  sudo --preserve-env=CLOUDFLARE_API_TOKEN bash -s -- --check \
  --app ai.example.com --preview preview.ai.example.com --repo "https://github.com/$repo"
```

Add `--tls on-demand` or `--proxy external` at the end if you chose one; neither needs `CLOUDFLARE_API_TOKEN`. That only checks; run the last command again without `--check` to install. It installs the latest release and keeps following releases. The clone, which holds history without file contents, is there to ignore tags that are not on `main`, as the updater does; delete it afterwards. To follow `main`, as a [fork](#forks) usually should, skip it, use `main` in place of `$commit` and add `--channel main`. `--manual-updates` makes later updates wait for Update now.

From a checkout, `sudo bash deploy/install.sh --app … --preview …` uses its origin. For a private repository give the SSH URL (`git@github.com:OWNER/REPO.git`); the installer prints a deploy key to add read-only, and `sudo bash deploy/install.sh deploy-key` prints it again.

Running the installer again keeps existing configuration and data, including `--tls` and `--proxy`; `--channel` and `--manual-updates` then change those settings only when given, and a different `--repo` [moves the host](#forks). It also installs a newer version, except where updates are manual: there it only reports one. It waits for an update that is running.

### Checks

`--check` changes nothing. The install runs the same checks first and stops before its first change if one fails. Each line starts with one of:

- `OK`.
- `WARN`: worth knowing; the install goes ahead.
- `WILL CHANGE`: what the install would change on this server.
- `NEEDS SETUP`: stops the install. The lines below it give the fix and how to verify it. `[person]` marks what a command cannot do, and what is yours to decide: where something that is not the workbench's is in the way, such as an account, a directory or a program on one of its ports, the checks say what they found and which choices you have, and print no command that removes or stops it. `look:` gives commands that only read.

Exit status 0 means ready, 1 means something needs setup and 2 means wrong usage.

| Option | Use it when |
| --- | --- |
| `--no-auto-reboot` | **other things run on this server.** Security updates still install themselves, but without it the server also reboots at 04:30 whenever one needs that. Settings of your own for unattended upgrades always win. |
| `--public-ip ADDRESS` | the server itself has only private addresses (cloud NAT, home network), so the DNS check cannot recognize its public one. Repeat it for IPv6. `launch.py install` gives it by itself where it can. |
| `--no-firewall` | you look after the firewall yourself, or want none. The installer then neither looks at it nor changes it. If one filters the server, let in TCP 80 and 443 and, from `172.16.0.0/12`, TCP 3081. |

`--no-firewall` is remembered for later runs. To undo it: `sudo sed -i '/^no-firewall$/d' /var/lib/ai-workspace-update/installed`.

A check that gets no answer, because a command failed, also stops the install, with a line that starts with "couldn't check" and names the command.

**Firewall.** With ufw active, the installer adds rules for 80, 443 and, from `172.16.0.0/12` only, 3081. With no firewall at all, it turns ufw on, after allowing every port SSH answers on and every other port a program listens on at that moment. With firewalld it prints the commands to run, for the zone of every interface that has the default route or a public address; with another packet filter it prints the rules to add.

Rules of yours that deny, reject or drop something stay as they are: the checks list them word for word, since they cannot tell whether one of them blocks the workbench. If ufw is off and has such rules saved, it stays off, because turning it on would apply them and one may be about SSH; the server then stays without a firewall, as before. ufw keeps one rule per port and source, so where you have one for a port the workbench needs, the installer adds none of its own, which would replace yours. A `WARN` says so in both cases, and what it means for the server.

Whether the ports work is tested instead. At its end the installer calls the worker from a container on a network made as session networks are. If that fails, it exits with an error, says the likely cause and lists those rules again; once it is solved, run it again. Ports 80 and 443 cannot be tested from the server itself: `launch.py install` tests them from your computer and fails in the same way, and the installer on its own prints the command to run from another machine. If Caddy does not run, the installer fails too, with the command that shows its log.

Port 3081 is the worker's internal gateway, which session containers call. It does not depend on the firewall: the worker hangs up on every peer except the server itself and the ranges in `WORKER_PEERS`, which its service sets to `172.16.0.0/12`, before it reads anything. Machines of a private network in that range, such as the default network at AWS (`172.31.0.0/16`), can connect, and need a token as containers do. To check it from another machine: `curl http://ai.example.com:3081` must fail.

**Docker networks.** Session containers must get addresses within `172.16.0.0/12`, and Docker's defaults also hand out `192.168.x.x`. On a Docker that was there before, the checks print the setting to add to `/etc/docker/daemon.json`. They look at what Docker runs with and at what that file sets for its next restart. A Docker that is not running is never asked anything, since that could start it: start it first. The setting takes a Docker restart, so you choose the moment: unless `live-restore` is on, it stops your other containers, and those without a restart policy stay stopped. New networks of every program on that Docker then come from the same range.

**Build cache.** The worker keeps Docker's build cache under 2 GB (`BUILD_CACHE_LIMIT` in `/etc/ai-workspace/worker.env`, a size such as `5GB` or `off`). Docker cannot limit that to one program's builds, so it is `off` on a Docker that was there before the workbench; prune it yourself with `docker builder prune`.

### DNS records

| | Records | When |
| --- | --- | --- |
| `--tls cloudflare` | `ai.example.com` and `*.preview.ai.example.com`, A and/or AAAA, to the server, DNS only | visitors need them; certificates do not wait for them |
| `--tls on-demand` | the same two, at any provider that has wildcard records | **first**: Let's Encrypt visits the hostname before it gives a certificate |
| `--proxy external` | the same two, to wherever visitors meet your web server | as your certificates need them |

An AAAA record must work as well as the A record, since Let's Encrypt prefers it. **[person]** Add them in the provider's DNS settings. Verify: `getent ahosts ai.example.com; getent ahosts test.preview.ai.example.com`, each with an address that leads to the server.

### Certificates

With **`--tls cloudflare`**, the default, Caddy proves through Cloudflare's DNS that the domain is yours and obtains one certificate for the application and one wildcard for all previews. Choose it if your DNS is there.

With **`--tls on-demand`**, Caddy obtains a certificate for each hostname by itself, over ports 80 and 443, with any DNS provider and no token on the server. The application's comes when Caddy starts and can reach Let's Encrypt, a preview's when it is first opened. Before it asks for one, Caddy asks the application on `127.0.0.1:3002`, which agrees only to its own hostname and to ports that a session declares while it is not archived; nobody can make the server fetch certificates for other names. Know that:

- the first visit to a new preview waits a few seconds;
- Let's Encrypt gives out about 50 new certificates per registered domain (`example.com`) a week, and every session and port is one. Renewals do not count. When they are used up, new previews show a TLS error until some are free again, which takes hours; the application and earlier previews go on;
- session hostnames (`s-SESSION-p-PORT.preview.ai.example.com`) appear in the public certificate-transparency logs. They hold random IDs and grant nothing: a preview still asks for your sign-in or a share link;
- both ports must be open to the whole internet.

Verify either one: `curl -fsS https://ai.example.com/api/health`. If it fails, `sudo journalctl -u caddy -n 50` on the server says why. Caddy tries again by itself after DNS or a firewall is corrected, after a while; `sudo systemctl restart caddy` tries at once.

### Behind your own web server

With `--proxy external` the workbench brings no Caddy and does not look at, change or remove one that is there. The application listens on `127.0.0.1:3000` of the server only, and your web server brings both hostnames to it. It must

- answer HTTPS for `ai.example.com` and `*.preview.ai.example.com`, each with a valid certificate;
- keep the **Host** header as the browser sent it: it decides which session's preview answers;
- pass on WebSockets (terminals, previews), and pass on answers as they come (event streams), without a short timeout or a small limit for uploads;
- run on the server itself. **In a container** it needs the host's network (`network_mode: host`), because `127.0.0.1` in a container is the container.

Three examples follow; replace the hostnames. The tests run them as they are here, with nginx, Caddy and Traefik.

**nginx**, for instance as `/etc/nginx/conf.d/ai-workspace.conf`. The wildcard name needs a certificate obtained through DNS, such as with certbot's plugin for your DNS provider (`certbot certonly --dns-PROVIDER -d ai.example.com -d '*.preview.ai.example.com'`), or one you have:

```nginx
map $http_upgrade $workbench_connection {
    default upgrade;
    ""      close;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ai.example.com *.preview.ai.example.com;
    ssl_certificate     /etc/letsencrypt/live/ai.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ai.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $workbench_connection;
        proxy_buffering off;
        proxy_read_timeout 1h;
        client_max_body_size 0;
    }
}
```

Test and load it: `sudo nginx -t && sudo systemctl reload nginx`.

**Caddy**, of your own. It can obtain its certificates on demand from any DNS provider's records, and ask the workbench about each name as [above](#certificates), with the same limits. The first block holds global options, of which a Caddyfile has one, at its top: add `on_demand_tls` to yours if you have it. If that already asks something else, use a wildcard through DNS instead (`tls { dns PROVIDER … }` in place of `on_demand`, with that provider's module).

```caddyfile
{
	on_demand_tls {
		ask http://127.0.0.1:3002/tls/ask
	}
}

ai.example.com {
	reverse_proxy 127.0.0.1:3000
}

*.preview.ai.example.com {
	tls {
		on_demand
	}
	reverse_proxy 127.0.0.1:3000
}
```

Test and load it: `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.

**Traefik**, as a file for its [file provider](https://doc.traefik.io/traefik/providers/file/). `websecure` is your entry point on port 443, and `letsencrypt` your certificate resolver, which needs a DNS challenge for the wildcard. With a certificate you already have, write `tls: {}` and list it under `tls.certificates`.

```yaml
http:
  routers:
    workbench:
      rule: Host(`ai.example.com`) || HostRegexp(`^[^.]+\.preview\.ai\.example\.com$`)
      entryPoints: [websecure]
      service: workbench
      tls:
        certResolver: letsencrypt
        domains:
          - main: ai.example.com
          - main: "*.preview.ai.example.com"
  services:
    workbench:
      loadBalancer:
        servers:
          - url: http://127.0.0.1:3000
```

**Verify** from any computer with a checkout, or on the server with `/opt/ai-workspace/current/deploy/check-proxy.py`:

```sh
python3 deploy/check-proxy.py --app ai.example.com --preview preview.ai.example.com
```

It asks for both hostnames over HTTPS and says, line by line, whether this workbench answers with the Host header intact and whether WebSockets get through. `FAILED` says what came back instead. `NOT TESTED` means that it could not ask, which is not a pass. The installer and `launch.py install` run the same test and fail when it does. The order does not matter: install first and configure your web server after, or the other way round, then run the installer again. It never reads your web server's configuration.

### Changing it later

Run the installer again on the server, or `launch.py install` from your computer, with the new choice. Without these options it keeps what is there. `--check` first shows what would change.

```sh
sudo bash /opt/ai-workspace/current/deploy/install.sh --app ai.example.com --preview preview.ai.example.com --tls on-demand
sudo bash /opt/ai-workspace/current/deploy/install.sh --app ai.example.com --preview preview.ai.example.com --proxy external
sudo bash /opt/ai-workspace/current/deploy/install.sh --app ai.example.com --preview preview.ai.example.com --proxy caddy
```

The server keeps working as before until the end of the run. If Caddy does not start with a new `--tls`, the one before comes back and the run fails with what to look at.

- To `--tls cloudflare`, the token is read from `CLOUDFLARE_API_TOKEN` (with `sudo --preserve-env=CLOUDFLARE_API_TOKEN`) or asked for. To anything else, it is deleted from the server: **[person]** revoke it at Cloudflare if nothing else uses it.
- To `--proxy external`, the workbench's own Caddy is stopped and deleted with its certificates, so ports 80 and 443 are free for yours. Nobody reaches the workbench until your web server answers.
- To `--proxy caddy`, ports 80 and 443 must be free first: **[person]** decide what becomes of the web server there. Add `--tls on-demand` unless your DNS is at Cloudflare.

The choice is in `/etc/ai-workspace/caddy.env` (`PROXY` and `TLS`; neither means Cloudflare). Change it with the installer, not there, because more than that file belongs to it. Without that file the installer, updates, backups, restores and removal stop and say so, since nothing else tells whose web server this is: put it back, from a backup or by hand.

Whether a Caddy on the server is the workbench's is decided by its unit, `/etc/systemd/system/caddy.service`, which describes itself as `Caddy, the AI Workspace's TLS front end`. One with any other description is yours, and nothing of it is stopped, replaced or deleted. If you make a unit of your own from the workbench's, give it a description of its own.

### What the installer adds

Docker (`docker.io`) and packages such as `sqlite3` and `unattended-upgrades` only if missing, the pinned Node.js and GitHub CLI releases (`deploy/versions.env`) under `/opt/ai-workspace` for the workbench alone, Caddy with its Cloudflare DNS module built from source in a pinned Go container (not with `--proxy external`; the Go image is removed after the build unless it was there before), the service accounts, `/etc/ai-workspace/{app,worker,runner,caddy}.env`, the systemd services and the update timer, and the first agent image. It records its changes to the server in `/var/lib/ai-workspace-update/installed`, which [removal](#remove-it-from-a-server-that-stays) follows; for Caddy, its [unit](#changing-it-later) has to say that it is the workbench's as well.

### Hostnames

The workbench needs two names: one for the application and one below which every preview gets its own, such as `ai.example.com` and `preview.ai.example.com`. `--app` and `--preview` take whole hostnames; in `launch.py` a single label such as `work` is completed with `--domain`.

- **Whole hostnames only.** The workbench cannot live under a path such as `example.com/ai`.
- **DNS only** (grey cloud) for both `ai.example.com` and `*.preview.ai.example.com`, if your DNS is at Cloudflare. Its proxy has no certificate for names that deep, and the checks refuse it, except with `--proxy external`, where they warn.
- **Not a domain whose other sites set domain-wide cookies.** A preview runs code written by agents, and the browser sends it every cookie set for a parent domain. If `shop.example.com` sets its login for `.example.com`, previews below `example.com` receive it. Use a separate domain for `--preview` then. The workbench's own cookies are bound to their exact host ([details](#authentication-and-networking)).
- The application's name must not lie below the preview name.

### Moving to another hostname

The installer does not rename an installation. Do this while no agent turn is running:

1. **[person]** Add [DNS records](#dns-records) for the new names: `NEW_APP` and `*.NEW_PREVIEW`. Verify: `getent ahosts NEW_APP; getent ahosts test.NEW_PREVIEW`. Behind your own web server, add the names and certificates there too. With `--tls cloudflare`, if they are in another Cloudflare zone, the token needs that zone too: put one that covers it in `CLOUDFLARE_API_TOKEN` in `/etc/ai-workspace/caddy.env`.
2. **[person]** On GitHub, under Settings → Developer settings → GitHub Apps, open the workbench's sign-in app and change its Callback URL to `https://NEW_APP/auth/callback`, and its Homepage URL. Signing in at the new address verifies it.
3. On the server:

   ```sh
   app=ai.example.org preview=preview.ai.example.org
   sudo sed -i "s#^APP_ORIGIN=.*#APP_ORIGIN=https://$app#; s#^PREVIEW_ORIGIN=.*#PREVIEW_ORIGIN=https://$preview#" /etc/ai-workspace/app.env
   sudo sed -i "s#^APP_HOST=.*#APP_HOST=$app#; s#^PREVIEW_HOST=.*#PREVIEW_HOST=$preview#" /etc/ai-workspace/caddy.env
   sudo sed -i "s#^RUNNER_APP_ORIGIN=.*#RUNNER_APP_ORIGIN=https://$app#" /etc/ai-workspace/runner.env
   sudo systemctl restart ai-workspace ai-workspace-runner caddy    # without caddy behind your own web server
   curl -fsS "https://$app/api/health"    # verify; the certificate can take a minute
   ```
4. **[person]** Sign in at the new address and turn push notifications on again on each device. Passkeys are bound to the old name, so if you use them, [reset them](#authentication-and-networking) (`sudo rm /var/lib/workspace-runner/passkeys/owner.json`) and add new ones straight away in Settings.
5. **[person]** Remove the old DNS records. Verify: `getent ahosts OLD_APP` prints nothing.

A receipt made by `launch.py` keeps the old names. `down` with the old `--app` still works, and leaves the new DNS records to you; don't rerun `up` or `install` with the old names, which would recreate the old records.

### Remove it from a server that stays

```sh
python3 scripts/launch.py down --app ai.example.com            # stop it
python3 scripts/launch.py down --app ai.example.com --purge    # delete it
```

`down` stops and disables the services and session containers, then removes the DNS records and last the deploy key the launcher created. It stops at the first step that fails, and running it again goes on from there. Data, configuration and firewall rules stay, and the same `install` command resumes it. It leaves a deploy key unless the receipt proves that the launcher gave the server that access ([which](#deploy-keys)), and names it for you. `--purge` also deletes what the installer recorded as its own: projects, sessions, sign-ins, configuration, accounts, and its firewall and update settings, with the Docker containers, volumes and images labelled as this installation's. Both need Docker running, because only Docker can say that no container of the workbench runs any more. If it does not answer, or anything cannot be stopped or deleted, the command fails and keeps its record, the receipt, the DNS records and the deploy key. Volumes merely named `workbench-*`, as older versions made them, and directories the installer did not record are listed for you to decide. Installed packages, including Docker with its configuration, stay, as does everything that was there before, including a Caddy of yours; it lists what is left. Earlier versions wrote one line about their Caddy build to `/usr/local/lib/caddy-build`. Nothing in that file says whose it is, so it stays too, also after a switch to `--proxy external`. If you added ufw rules since, ufw stays on. Nothing ever deletes the server.

Without the launcher, on the server: `sudo bash /opt/ai-workspace/current/deploy/uninstall.sh`, with `--purge` to delete. The DNS records and the deploy key are then yours to remove.

Before `--purge`, make a backup and copy it off the server: `sudo bash /opt/ai-workspace/current/deploy/backup.sh /root/ai-workspace-backup.tar.gz`. It stops this installation's Docker containers and includes its volumes, as their labels say ([backups](#operation)).

## Setup in the browser

A new installation has no owner, so it serves only `/setup`. Opening it needs the setup code the installer printed (also in `/var/lib/ai-workspace/workbench/setup-code`); certificate transparency publishes new hostnames within minutes, so the first visitor never becomes the owner without it.

1. **Setup code.** The installer's link carries it in the address fragment, which never reaches a server or a log.
2. **GitHub sign-in app.** GitHub creates a private GitHub App from a manifest: no permissions, no webhook, no installation. Confirm it on GitHub (optionally in an organization) and GitHub returns its client ID and secret, which are kept in `owner.json` in the data directory (mode 0600). Its private key is discarded.
3. **Sign in.** The GitHub account that signs in with that app becomes the only owner, and the setup code is deleted.
4. **Settings → Subscriptions.** Sign in to Claude, Codex and/or Antigravity. Antigravity's login is kept at `AGY_CREDENTIALS_FILE`, by default `agy-credentials.json` beside the Codex login. The worker runs each harness's own sign-in in a container that sees only a fresh login home, shows the page to open and Codex's one-time code, takes the code Claude's or Google's page shows you, and installs the resulting login for the worker. Credential files never pass through the application.
5. **Settings → GitHub.** Connect GitHub for private repositories and pull requests, then choose models. Connect GitHub asks for the GitHub CLI's default permissions plus `workflow`, which GitHub requires before it accepts a push that adds or changes a file under `.github/workflows/`. A connection made without it keeps working, but Settings asks you to reconnect, and a push GitHub refuses for this reason says to reconnect and retry. Once you [grant access](agent-interface.md#github-actions-reads), the same connection lets sessions read a linked repository's GitHub Actions runs, annotations and logs with no more GitHub permissions, since its `repo` scope covers them; an organization that restricts OAuth apps must also have approved the GitHub CLI's. `DELIVERY_TOKEN` isn't used for these reads.

To get notifications on a phone, open the workspace there and add it to the home screen (on iPhone and iPad: Share → Add to Home Screen; iOS 16.4 or later). Open the installed app, sign in, and turn on **Settings → Notifications → Push to this device**. iPhones and iPads receive push only in the installed app. The application needs outbound HTTPS to the browsers' push services.

To set the owner up again, delete `owner.json` and restart the application: it writes a new setup code. `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `GITHUB_ALLOWED_LOGIN` in `app.env`, when all set, still take precedence. Setup refuses an `APP_ORIGIN` that is not HTTPS outside localhost.

## Keeping itself current

- **Code.** `ai-workspace-update.timer` runs `deploy/update.sh` every half hour, and **Settings → System → Update now** runs it at once. Settings → System also holds the two choices, which apply from the next check:
  - **Follow**: *Releases*, the highest tag `vMAJOR.MINOR.PATCH` on the repository's `main` (no suffix; Git tags, not GitHub Release objects), or *main*, every commit there. New hosts follow releases (`--channel release|main` at install). A host without this setting, as every host from before it, follows main.
  - **Install updates automatically**: on by default (`--manual-updates` at install turns it off). When off, the timer still checks, the header and Settings say that a version is available, and only Update now installs it.
- **An update** builds and tests the version as the application user, installs host tools it pins, lets running agent turns finish (the worker claims nothing new and exits on `SIGUSR2`), stops the application, switches `/opt/ai-workspace/current` and checks health. One that fails to build or test leaves the running release alone; one that does not become healthy is rolled back to the previous release, Node.js and the database copy migrations took (`workbench.sqlite.pre-vN`). A failed version is not retried by the timer until there is a newer one; Update now, or `sudo bash /opt/ai-workspace/current/deploy/update.sh --now`, retries it. When a newer one was offered and then withdrawn, so the latest is again the one that failed, Settings says so instead of offering the withdrawn one; the failure's own notice stays as it is. The three newest releases are kept.
- **Never back.** Migrated data refuses older code, so a version is installed only when it contains the running revision. Otherwise Settings says why, and the host waits: after switching from main to a release that is older, after `main` was rewritten, or in a [fork](#forks) with its own commits. It also waits when it cannot read which revision it runs. `sudo bash /opt/ai-workspace/current/deploy/update.sh --source /path/to/checkout` deploys a reviewed checkout as it is.
- **What you see.** The header speaks when something needs you: an available version, Reload after an update, or a failure. Settings → System shows the running version, progress and the latest result. When the build, tests or health check fail, the workbench starts a Build session with the output in the project whose repository is this installation's origin, and the header links it; when no project matches, a Workspace session investigates and drafts an issue for you to post if the repository isn't yours. Turn this off in Settings. On Releases a fix arrives only once it is merged and [released](#releasing).
- **Who decides.** The unprivileged application leaves empty files in its data directory (`update-requested`, `follow-releases`, `manual-updates`), and root's updater looks only at whether they exist. So the application can choose between this repository's main and its releases, never other code. Only the owner's browser can change them; agents cannot. `sudo touch /var/lib/ai-workspace/workbench/updates-paused` freezes updates on the host, including the button, until you remove the file.

Check a host's update state with `cat /opt/ai-workspace/current/.revision` (and `.version` on Releases), `sudo cat /var/lib/ai-workspace/host-update.json` and `journalctl -u ai-workspace-update -n 50`.

- **Agent image and harness CLIs.** The worker checks npm for new Codex and Claude Code releases, and Google's update manifest for the Antigravity CLI, every six hours (`AGENT_IMAGE_UPDATE_HOURS`, `0` turns it off) and when its image definition changes; it replaces the image only after a candidate built and still accepts every flag the worker passes.
- **Host tools.** Node.js, the GitHub CLI and Caddy follow the pins in the installed version's `deploy/versions.env`, each verified against its published checksum or the Go checksum database. Node.js and the GitHub CLI live in `/opt/ai-workspace/tools` and `/opt/ai-workspace/bin`. Earlier versions put them in `/opt/node*`, `/usr/bin/{node,npm,npx}` and `/usr/local/bin/gh`; this version never touches those, so remove them if you like once the host runs it. Backups from those earlier versions still expect them there.
- **Certificates.** The workbench's Caddy obtains and renews them by itself, in the way you [chose](#certificates). Behind your own web server, they are yours to renew.
- **System.** Unattended upgrades install security updates and reboot at 04:30 when needed (not with `--no-auto-reboot`); services start in order after boot. Docker container logs are capped, and the worker removes dangling images, orphaned resources and [images it pulled](local.md) that nothing has used for 14 days. Installing Docker's buildx plugin (`docker-buildx-plugin` or `docker-buildx`) is recommended: Docker then builds with BuildKit, and the worker keeps the [build cache](#checks) under 2 GB.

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

  For a private fork give the SSH address. The installer prints the host's deploy key; **a person** adds it, read-only, under the fork's Settings → Deploy keys. GitHub accepts a key on one repository only, so if the old one still has it, take it away there first, which ends the host's access to that repository, then run the installer again. Nothing changes until the host can read the fork. If the fork is behind what the host runs, the host waits until it catches up.
  For a server made by `scripts/launch.py`, then set `"repository"` in its receipt to the same address: `up` passes that repository to the installer each time, and would move the host back. What the receipt knows of the deploy key at the old repository stays with that repository: `down` still deletes a key the launcher added there, or stops and names the repository when it cannot look. Nothing of it counts for the new one, which starts with no proof: a key that a person moved to the fork is left, also when the server goes, and `down` names the fork and the key's fingerprint, also when no `up` ran since the receipt changed.

  <a id="deploy-keys"></a>**Which deploy keys `down` deletes.** When the launcher adds the key itself (`gh api --method POST repos/OWNER/REPO/keys`), the receipt records the ID in GitHub's answer, with the repository and the exact public key. That is the only proof: `down` deletes a key only under that ID, in that repository, while it is still that public key. GitHub never reuses an ID, so a key someone removed and added again is left. Without a recorded ID the key stays: one a person added when asked, one GitHub already had, an addition that was interrupted or whose answer was lost, and every key of a receipt from before 2026-12-17, which recorded neither the repository nor whether GitHub or a person added it. `down` looks for the server's key in every repository the receipt knows, including its current `repository`, and names each place where it leaves the key, by repository and fingerprint, for you to remove under Settings → Deploy keys. Where GitHub cannot be asked, it names the repository.
- **A local checkout** moves with Git alone: see [local updates](local.md#updates).

## Authentication and networking

GitHub owner logins last thirty days and renew during interaction with a visible, focused workspace window, at most once every five minutes. Background polling and event streams do not renew them. Login records stay in SQLite across restarts and updates, and sign-out revokes the current login. Reauthentication returns to the selected session with its unsent message preserved in that browser. API authentication failures include a credential-free `auth.reason`: `cookie_missing`, `session_invalid`, `session_expired`, or `owner_changed`.

Session previews use `s-SESSION-p-PORT.PREVIEW_HOST` with a distinct HTTPS `PREVIEW_ORIGIN`. Open in tab and share links use this gateway on hosted installations, even when the local container engine also reports a `.localhost` address. Those local addresses are used only when Workbench itself is opened locally. Caddy, or your own web server, routes both the application and wildcard preview hostnames to the application listener on loopback port 3000; WebSocket upgrades pass through for terminals and HMR. Do not enable development authentication remotely.

Over HTTPS, the cookies for owner sign-in, setup and preview access have `__Host-` names, which browsers accept only from the exact host. Code in a preview therefore cannot replace them through a shared parent domain such as `example.com`, and the unprefixed names are never accepted. Plain `http://localhost` keeps the unprefixed names. One limit remains: when the application and previews share a parent domain, a preview can still flood that domain with cookies, pushing the real ones out of the browser or making requests too large, which denies access but does not grant any. Clearing the domain's cookies recovers. Only a preview host on a separate registrable domain prevents it.

Collected production logs live in `operations-logs.sqlite` in the data directory, capped at 1 GB and 14 days. Backups leave them out: apps send what they still hold again after a restore.

The operations runner (`ai-workspace-runner`) runs under its own `workspace-runner` user with no Docker access, writes only to `/var/lib/workspace-runner`, and reads `/etc/ai-workspace/runner.env`. It reaches the application at `WORKSPACE_URL` with its own `RUNNER_TOKEN`, which the application also holds in `app.env`. A host that received its first runner release from an older update script sets the runner up on the next timer run, within half an hour. Updates issue that token on an existing host, never rotate it, and keep the runner monitoring while agent turns finish. It stops only just before the application does. Its directory holds signing keys, the intake key that platform tokens are sealed to, and platform tokens (`credentials/`, which older runners named `accounts/` and which is renamed on start), and `deploy/backup.sh` includes it in an unencrypted archive, so **keep copies of backups encrypted**. See [project operations](architecture.md#project-operations), including what a session with a container engine could reach.

**Platform connections.** Settings → Connections takes one Cloudflare **user** API token, with read access to Pages and Workers, plus Workers CI for Workers Builds. The browser seals it to the runner's intake key, so it's readable only in `/var/lib/workspace-runner/credentials/`. Disconnect makes the runner forget it, after any replacement it's still checking. Revoke it at Cloudflare as well. Deleting `intake-x25519.json` makes the runner create a new intake key, after which tokens already stored keep working.

**Passkeys.** The runner checks every passkey signature against `RUNNER_APP_ORIGIN` in `runner.env`. The install and every update write it from `APP_ORIGIN` in `app.env`, and the application has no way to change it. Passkeys are bound to that exact hostname, so moving the workbench to another hostname means adding them again. The runner keeps only their public keys, in `/var/lib/workspace-runner/passkeys/`. If every passkey is lost, reset them on the host, which the application can't do: `sudo rm /var/lib/workspace-runner/passkeys/owner.json`. Keep `journal.json`: it lists the approvals the runner used, so one can't run twice or resume after a reset. Keep `access.json` too: it holds what was narrowed or revoked of the owner's access grants. Without it, a revoked grant still in the application's records would verify again. The next passkey added in Settings is then accepted on its own, so add it straight away. Monitoring and reads carry on meanwhile. Only applying batches waits.

The application uses `WORKER_URL=http://127.0.0.1:3081`. The worker uses `WORKSPACE_URL=http://127.0.0.1:3000`, `WORKER_PORT=3081`, and the same randomly generated `WORKER_TOKEN`. Session containers reach the worker's capability-authenticated tools at `host.docker.internal:3081`: Docker gives session networks addresses from `172.20.0.0/14`, and the worker accepts connections only from the server itself and `172.16.0.0/12` (`WORKER_PEERS` in its systemd unit; comma-separated ranges in `worker.env` take precedence, and a range it cannot read stops it from starting). The firewall the installer sets up admits port 3081 from that range only as well. Never expose the Docker daemon.

A second listener, `127.0.0.1:3002` (`TLS_ASK_PORT`), tells a proxy on the server whether the workbench serves a hostname, for [certificates on demand](#certificates). It answers 200 or 404 and nothing else, only there: no request from outside reaches it, also not through the proxy. `/api/front-door` is public and shows a visitor the Host header their own request arrived with and which run of the application answered, for the [proxy test](#behind-your-own-web-server).

Application variables contain data storage, the worker gateway credential, initial model defaults and the update notice file; the owner's sign-in app lives in `owner.json`. The worker environment contains only its callback credential, runtime paths, image, subscription credential paths, and optional GitHub delivery override. Caddy's environment holds the hostnames and, with `--tls cloudflare`, the zone-scoped DNS token. Session containers receive none of these infrastructure credentials. Provider credentials go only to the executing provider's home.

## Operation

Draft PRs stay drafts while checks run: review the result and merge on GitHub, because the worker never merges a pull request. A direct merge to main happens only when you ask for one ([deliveries](architecture.md#deliveries)). Disconnect/reconnect GitHub if trusted access expires; sign in to a subscription again from Settings when its login cannot be renewed. Subscription failures remain separate from environment/container errors. Project and session diagnostics retain bounded redacted causal evidence.

Code checkpoints restore Git code only. Development databases and caches live in named Docker volumes. Sleeping or stopping the worker preserves them, though the shared caches of a project unused for 7 days are removed and rebuilt on its next use. Resetting development data deletes only that session's volumes and requires an explicit owner action.

Hetzner's daily backups cover the whole disk. For a consistent backup of your own, `deploy/backup.sh` stops the worker, session containers, application and the workbench's own Caddy, and backs up the application/runtime/login storage, configuration, releases, that Caddy's TLS material and this installation's Docker volumes; a filesystem backup of only SQLite does not include backing-service data. Which containers and volumes are this installation's only their `workbench.*` labels say, from `EXECUTION_DIR` in `worker.env`: another workbench, such as a local one, may use the same Docker, and its containers keep running and its volumes stay out, by name in the output. A `workbench-*` volume without any such label is included and named too, since volumes from before 2026-12-16 can lack one and a backup with too much is better than one that misses data. Without `EXECUTION_DIR`, or when Docker does not answer before anything stops, the backup stops with everything running. Once the worker and runner have stopped, Docker is asked once more, for what the worker started meanwhile; if that answer does not come, the backup stops, and the worker and runner, which were stopped for that moment, are started again (those that were running). A restore replaces only this installation's volumes and those without a label; a backup made before this change can hold another workbench's, which it then leaves as they are here and names. Restore trusted backups with `deploy/restore.sh` on an isolated host where the workbench is installed, verify SQLite integrity and volume contents, and rehearse owner authentication and preview isolation before starting the worker. What is in front of the workbench belongs to the host: a backup from a host with another choice brings its hostnames, and the host keeps its own web server or its own Caddy. Where both have the workbench's Caddy, the backup's settings and certificates come along. A backup whose release is from before `--proxy external` cannot be restored behind your own web server. `scripts/hetzner-lifecycle.py` snapshots, restores and retires a Hetzner server around such a rehearsal.

Hosted acceptance requires the actual host, valid provider logins, and an explicitly selected disposable GitHub repository. It must include both providers, an interactive preview, warm reload, a backing database, terminal reconnect, and a reviewed draft PR. Do not claim hosted acceptance from local fixture tests.

### Rolling back

- **A release fails its health check.** `deploy/update.sh` rolls back by itself: the previous release, its Node.js, and the database copy migrations took.
- **A release starts but is bad.** Nothing rolls this back automatically. Migrated data refuses older code, so going back to an earlier release means restoring its `workbench.sqlite.pre-vN` copy and losing everything written since. Fixing forward is the normal route: merge the fix to `main`, and [release it](#releasing) for hosts on Releases.
- **The whole host needs recovering.** `sudo deploy/rollback.sh /path/to/backup.tar.gz` runs `deploy/restore.sh` on a backup made earlier with `deploy/backup.sh`, then starts the application. It replaces **all** data with the backup's, and starts the application without the verification `restore.sh` asks for, so verify locally before starting the worker and, unless the web server is yours, Caddy. Updates make no such backup, so take one before you might need it.

### Session process and thread limits

The worker's `CONTAINER_PIDS_LIMIT` setting defaults to **1024** per agent, runtime (including setup, preview, commands and validation), and backing-service container. It must be a positive safe integer; zero, negative and fractional values are rejected. Linux counts each thread against this limit. This is a worker setting, not a project environment field. The local launcher reads it from `.env.local` or the launching shell (the shell takes precedence), validates it and forwards it only to the worker.

Credential-only harness probes use 256, file helpers 16, and the session-private Docker engine 8192. Trusted maintenance, login and engine-template builder containers set no limit and follow the Docker daemon's default; there is no separate preview container.

Restart the worker after changing the setting. It applies when containers are created: each new agent invocation picks it up, but existing runtime and service containers must be recreated while preserving their data volumes. Sleeping and waking only stops and starts these containers, so it does not update their limits. Images, dependency snapshots and engine data templates do not cache these Docker host options and need no rebuild.
