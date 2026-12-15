#!/usr/bin/env python3
"""Launch the AI Workspace on a new Hetzner Cloud server with Cloudflare DNS.

Runs on your machine, never on the server: the cloud token stays here. Each
step can be re-run; a receipt records what was created so `down` removes
exactly that. The server receives only the zone-scoped DNS token Caddy needs
to renew the wildcard certificate, and nothing secret goes into cloud-init.

  python3 scripts/launch.py up --domain example.com
  python3 scripts/launch.py status --domain example.com
  python3 scripts/launch.py down --domain example.com

HCLOUD_TOKEN (read & write) and CLOUDFLARE_API_TOKEN (Zone → Zone → Read and
Zone → DNS → Edit, for the domain's zone only) are read from the environment
or asked for.
"""
import argparse
from contextlib import contextmanager
import getpass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import shlex
import uuid
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

LABEL = {"application": "ai-workspace"}
ROOT = Path(__file__).resolve().parent.parent


def secret(name, prompt):
    value = os.environ.get(name) or getpass.getpass(prompt)
    if not value.strip():
        raise RuntimeError(f"{name} is required")
    return value.strip()


class ApiError(RuntimeError):
    def __init__(self, method, url, status, code=""):
        self.status = status
        self.code = code
        # Provider response bodies can echo credentials. Keep only a bounded code.
        super().__init__(f"{method} {url.split('?')[0]}: HTTP {status}" + (f" ({code})" if code else ""))


def request(method, url, token, data=None, missing_ok=False):
    body = json.dumps(data).encode("utf-8") if data is not None else None
    req = urllib.request.Request(url, method=method, data=body, headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        "User-Agent": "ai-workspace-launch",
    })
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=45) as response:
                content = response.read()
                try:
                    return json.loads(content) if content else {}
                except (ValueError, UnicodeError):
                    raise RuntimeError(f"{method} {url.split('?')[0]}: invalid JSON response") from None
        except urllib.error.HTTPError as error:
            if missing_ok and error.code == 404:
                return None
            code = ""
            try:
                detail = json.loads(error.read())
                candidate = str(detail.get("error", {}).get("code", ""))
                if re.fullmatch(r"[a-z_]{1,60}", candidate):
                    code = candidate
            except (ValueError, AttributeError):
                pass
            failure = ApiError(method, url, error.code, code)
            retry = error.code == 429 or error.code >= 500
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            failure = RuntimeError(f"{method} {url.split('?')[0]}: network request failed")
            retry = True
        # Never retry creates: the response may have been lost after creation.
        if not retry or method not in ("GET", "PUT", "DELETE") or attempt == 3:
            raise failure from None
        time.sleep(2 ** attempt)


class Hetzner:
    """The machine: a server behind a cloud firewall, with automatic backups."""

    def __init__(self, token, installation=None):
        self.token = token
        self.labels = dict(LABEL, installation=installation) if installation else LABEL

    def api(self, method, path, data=None, missing_ok=False):
        return request(method, "https://api.hetzner.cloud/v1" + path, self.token, data, missing_ok)

    def wait(self, action):
        for _ in range(450):
            result = self.api("GET", f"/actions/{action['id']}")["action"]
            if result["status"] == "success":
                return
            if result["status"] == "error":
                raise RuntimeError(f"Hetzner action {action['id']} failed: {result.get('error')}")
            time.sleep(2)
        raise RuntimeError("A Hetzner action did not finish within 15 minutes")

    def ssh_key(self, public_key):
        fingerprint = ssh_fingerprint(public_key)
        found = self.api("GET", f"/ssh_keys?fingerprint={fingerprint}")["ssh_keys"]
        if found:
            return found[0]["id"], found[0].get("labels", {}).get("installation") == self.labels.get("installation") and "installation" in self.labels
        created = self.api("POST", "/ssh_keys", {
            "name": f"ai-workspace-{fingerprint.replace(':', '')[:12]}",
            "public_key": public_key, "labels": self.labels,
        })
        return created["ssh_key"]["id"], True

    def firewall(self, name):
        rules = [{"direction": "in", "protocol": "tcp", "port": port, "source_ips": ["0.0.0.0/0", "::/0"]}
                 for port in ("22", "80", "443")]
        rules.append({"direction": "in", "protocol": "icmp", "source_ips": ["0.0.0.0/0", "::/0"]})
        return self.api("POST", "/firewalls", {"name": name, "rules": rules, "labels": self.labels})["firewall"]["id"]

    def create_server(self, name, server_type, location, ssh_key, firewall):
        """Returns the new server's ID at once, so it is recorded before anything can fail."""
        result = self.api("POST", "/servers", {
            "name": name, "server_type": server_type, "location": location, "image": "ubuntu-24.04",
            "ssh_keys": [ssh_key], "firewalls": [{"firewall": firewall}], "labels": self.labels,
            "public_net": {"enable_ipv4": True, "enable_ipv6": True}, "start_after_create": True,
        })
        return result["server"]["id"]

    def wait_running(self, server_id):
        for _ in range(150):
            server = self.server(server_id)
            if not server:
                raise RuntimeError(f"Server {server_id} from the receipt no longer exists")
            if server["status"] == "running":
                return server
            time.sleep(2)
        raise RuntimeError(f"Server {server_id} did not start within five minutes; run up again")

    def enable_backup(self, server_id):
        # Daily provider backups need no token on the host.
        self.wait(self.api("POST", f"/servers/{server_id}/actions/enable_backup", {})["action"])

    def server(self, server_id):
        found = self.api("GET", f"/servers/{server_id}", missing_ok=True)
        return found and found["server"]

    def find(self, kind):
        selector = urllib.parse.urlencode({"label_selector": f"installation={self.labels['installation']}"})
        found = self.api("GET", f"/{kind}?{selector}")[kind]
        if len(found) > 1:
            raise RuntimeError(f"Multiple {kind} match this installation; refusing to guess")
        return found[0]["id"] if found else None

    def remove(self, kind, resource_id, server_id=None):
        path = f"/{kind}/{resource_id}"
        found = self.api("GET", path, missing_ok=True)
        if found is None:
            return
        if kind == "primary_ips" and found["primary_ip"].get("assignee_id"):
            if server_id and found["primary_ip"]["assignee_id"] != server_id:
                print(f"Preserving primary IP {resource_id}: reassigned to another server.")
                return False
            raise RuntimeError(f"Primary IP {resource_id} is assigned; left untouched")
        if kind == "firewalls" and found["firewall"].get("applied_to"):
            attached = found["firewall"]["applied_to"]
            if server_id and any(entry.get("type") != "server" or entry.get("server", {}).get("id") != server_id
                                 for entry in attached):
                print(f"Preserving firewall {resource_id}: used outside this installation.")
                return False
            for _ in range(30):
                time.sleep(2)
                found = self.api("GET", path, missing_ok=True)
                if found is None:
                    return
                if not found["firewall"].get("applied_to"):
                    break
            else:
                raise RuntimeError(f"Firewall {resource_id} is still attached; retry after server removal")
        result = self.api("DELETE", path, missing_ok=True)
        if result and result.get("action"):
            self.wait(result["action"])
        for _ in range(30):
            if self.api("GET", path, missing_ok=True) is None:
                return
            time.sleep(2)
        raise RuntimeError(f"Deletion of {kind}/{resource_id} did not finish; retry down")


class Cloudflare:
    """DNS: the app host and the wildcard below the preview host, unproxied."""

    def __init__(self, token, domain, installation=None):
        self.token = token
        self.installation = installation
        zones = self.api("GET", f"/zones?name={domain}")["result"]
        if not zones:
            raise RuntimeError(f"The Cloudflare token cannot see a zone named {domain}")
        self.zone = zones[0]["id"]

    def api(self, method, path, data=None, missing_ok=False):
        return request(method, "https://api.cloudflare.com/client/v4" + path, self.token, data, missing_ok)

    def records(self, name, kind):
        return self.api("GET", f"/zones/{self.zone}/dns_records?type={kind}&name={name}")["result"]

    def upsert(self, name, kind, content, created):
        """Returns the record's ID and whether this installation created it.

        A record this installation created follows its address; an existing
        one is reused only when it already points here, and is never owned.
        """
        record = {"type": kind, "name": name, "content": content, "ttl": 60, "proxied": False,
                  "comment": "AI Workspace " + (self.installation or "(scripts/launch.py)")}
        existing = self.records(name, kind)
        for found in existing:
            if found["id"] in created or (self.installation and found.get("comment") == record["comment"]):
                self.api("PUT", f"/zones/{self.zone}/dns_records/{found['id']}", record)
                return found["id"], True
        for found in existing:
            if found["content"] != content:
                raise RuntimeError(f"{kind} {name} already points to {found['content']}; remove it or choose other hostnames")
            return found["id"], False
        return self.api("POST", f"/zones/{self.zone}/dns_records", record)["result"]["id"], True

    def delete(self, record_ids, addresses):
        preserved = False
        for record_id in record_ids:
            path = f"/zones/{self.zone}/dns_records/{record_id}"
            result = self.api("GET", path, missing_ok=True)
            if result is None:
                continue
            found = result["result"]
            if found["content"] not in addresses:
                print(f"Preserving DNS record {record_id}: it now points elsewhere.")
                preserved = True
                continue
            self.api("DELETE", path, missing_ok=True)
            if self.api("GET", path, missing_ok=True) is not None:
                raise RuntimeError(f"DNS record {record_id} still exists after deletion")
        return False if preserved else None


def ssh_fingerprint(public_key):
    with tempfile.NamedTemporaryFile("w", suffix=".pub", delete=False) as file:
        file.write(public_key)
    try:
        output = subprocess.run(["ssh-keygen", "-l", "-E", "md5", "-f", file.name],
                                check=True, capture_output=True, text=True).stdout
    finally:
        os.unlink(file.name)
    return re.search(r"MD5:([0-9a-f:]+)", output).group(1)


def github_repository(remote):
    match = re.match(r"^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?$", remote)
    if not match:
        raise RuntimeError(f"{remote} is not a GitHub repository; pass --repo")
    return f"{match.group(1)}/{match.group(2)}"


def public_repository(name):
    try:
        with urllib.request.urlopen(f"https://api.github.com/repos/{name}", timeout=20) as response:
            return not json.load(response).get("private", True)
    except urllib.error.HTTPError:
        return False


def save(path, receipt):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_suffix(".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as output:
        json.dump(receipt, output, indent=2)
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)


class Host:
    """Root SSH to the new server, trusting only the key it first presents."""

    def __init__(self, address, known_hosts, identity):
        self.base = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
                     "-o", f"UserKnownHostsFile={known_hosts}", "-o", "ConnectTimeout=10"]
        if identity:
            self.base += ["-i", identity, "-o", "IdentitiesOnly=yes"]
        self.target = f"root@{address}"

    def run(self, command, stdin=None, capture=False, check=True):
        # text=True changes LF to CRLF on Windows, corrupting scripts AND tokens.
        payload = stdin.replace("\r\n", "\n").encode("utf-8") if isinstance(stdin, str) else stdin
        result = subprocess.run([*self.base, self.target, command], input=payload,
                                capture_output=capture, check=check)
        if capture:
            result.stdout = result.stdout.decode("utf-8", errors="replace")
            result.stderr = result.stderr.decode("utf-8", errors="replace")
        return result

    def wait(self):
        for _ in range(60):
            if self.run("true", capture=True, check=False).returncode == 0:
                return
            time.sleep(5)
        raise RuntimeError("The server did not accept SSH within five minutes")


@contextmanager
def receipt_lock(path):
    """OS locks release on crashes, including on Windows; the file is not a flag."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(path.with_suffix(".lock"), "a+b") as lock:
        # A Windows byte lock also blocks reads of that byte by other processes.
        # Inspect the length without reading a range another launcher may hold.
        if os.fstat(lock.fileno()).st_size == 0:
            lock.write(b"0")
            lock.flush()
        lock.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise RuntimeError(f"Another launcher is using {path}") from None
        try:
            yield
        finally:
            lock.seek(0)
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock, fcntl.LOCK_UN)


def hostname(value):
    value = value.lower().rstrip(".")
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if len(value) > 253 or not re.fullmatch(label + r"(?:\." + label + r")*", value):
        raise RuntimeError("Use a DNS hostname containing only letters, numbers, dots and hyphens")
    return value


def receipt_path(args):
    if getattr(args, "receipt", None):
        return Path(args.receipt).expanduser().resolve()
    if not getattr(args, "domain", None):
        raise RuntimeError("Give --domain or --receipt")
    host = hostname(f"{args.app}.{hostname(args.domain)}")
    return Path.home() / ".config" / "ai-workspace" / f"{host}.json"


def load_receipt(path):
    if not path.exists():
        return {}
    result = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(result, dict) or result.get("version", 1) not in (1, 2):
        raise RuntimeError("Unsupported receipt version; use a compatible launcher")
    return result


def checkpoint(path, receipt, step):
    receipt["step"] = step
    receipt.pop("last_error", None)
    save(path, receipt)
    print(f"[{step}]")


def ensure_resource(path, receipt, field, find, create):
    """Recover creates by installation marker rather than repeating an uncertain POST."""
    if receipt.get(field):
        return
    pending = receipt.setdefault("pending", [])
    found = find()
    if found is None and field in pending:
        for _ in range(4):
            time.sleep(2)
            found = find()
            if found is not None:
                break
        if found is None:
            raise RuntimeError(f"Creation of {field} has an uncertain result. No duplicate was created; "
                               "verify the installation marker with the provider before retrying")
    if found is None:
        pending.append(field)
        save(path, receipt)
        try:
            found = create()
        except ApiError as error:
            if error.status in (400, 401, 403, 404, 409, 422, 429):
                pending.remove(field)
                save(path, receipt)
            raise
    receipt[field] = found
    if field in pending:
        pending.remove(field)
    save(path, receipt)


def install_command(app_host, preview_host, repository, args):
    """The uploaded installer's command line, from the options of `up`.

    An option the owner left out is not passed: the installer has the defaults
    for a new host, and repeating `up` keeps an existing host's settings.
    """
    command = ["bash", "/root/ai-workspace-install.sh",
               "--app", app_host, "--preview", preview_host, "--repo", repository]
    if getattr(args, "channel", None):
        command += ["--channel", args.channel]
    if getattr(args, "manual_updates", False):
        command += ["--manual-updates"]
    return shlex.join(command)


def up(args):
    path = receipt_path(args)
    with receipt_lock(path):
        receipt = load_receipt(path)
        if not receipt and path.with_suffix(".removed.json").exists() and path.with_suffix(".known_hosts").exists():
            # A deliberate fresh install gets a new pin; resumes keep the old pin.
            path.with_suffix(".known_hosts").rename(path.with_suffix(f".known_hosts.{uuid.uuid4().hex}"))
        try:
            _up(args, path, receipt)
        except (Exception, KeyboardInterrupt) as error:
            if receipt:
                receipt["last_error"] = ("Interrupted" if isinstance(error, KeyboardInterrupt)
                                         else str(error))[:1000]
                save(path, receipt)
                print(f"Stopped during {receipt.get('step', 'preflight')}. Receipt: {path}\n"
                      "Rerun the same up command to continue.", file=sys.stderr)
            raise


def _up(args, path, receipt):
    domain = hostname(args.domain)
    app_label, preview_label = hostname(args.app), hostname(args.preview)
    if "." in app_label or "." in preview_label:
        raise RuntimeError("--app and --preview must each be a single DNS label")
    app_host = hostname(f"{app_label}.{domain}")
    preview_host = hostname(f"{preview_label}.{domain}")
    if app_host == preview_host or "." not in domain:
        raise RuntimeError("Give a domain and distinct --app and --preview labels")
    if receipt.get("teardown"):
        raise RuntimeError("Teardown has started; finish down before starting a new installation")
    if receipt and (receipt.get("app_host") != app_host or receipt.get("preview_host") != preview_host
                    or receipt.get("domain") != domain):
        raise RuntimeError(f"{path} belongs to a different installation")
    public_key_path = Path(args.ssh_key).expanduser().resolve()
    public_key = public_key_path.read_text(encoding="utf-8").strip()
    identity = str(public_key_path.with_suffix("")) if public_key_path.suffix == ".pub" else None
    if identity and not Path(identity).is_file():
        raise RuntimeError(f"Matching SSH private key does not exist: {identity}")
    remote = args.repo or receipt.get("repository") or subprocess.run(
        ["git", "-C", str(ROOT), "remote", "get-url", "origin"],
        check=True, capture_output=True, text=True).stdout.strip()
    repository = github_repository(remote)
    if receipt.get("repository") and github_repository(receipt["repository"]).lower() != repository.lower():
        recorded = receipt["repository"]
        new = f"https://github.com/{repository}" if remote.startswith("https:") else f"git@github.com:{repository}.git"
        address = (receipt.get("addresses") or ["SERVER_ADDRESS"])[0]
        move = shlex.join(["bash", "/opt/ai-workspace/current/deploy/install.sh",
                           "--app", app_host, "--preview", preview_host, "--repo", new])
        raise RuntimeError(
            f"{path} belongs to a different GitHub repository: {recorded}, not {repository}.\n"
            f"To continue that installation, rerun this command with --repo {recorded}\n"
            f"To move it to {repository}, run: ssh root@{address} {shlex.quote(move)}\n"
            f'Then set "repository" to "{new}" in {path}, so later commands use it. '
            "See Forks in docs/deployment.md.")
    if receipt.get("ssh_public_key") and receipt["ssh_public_key"].split()[:2] != public_key.split()[:2]:
        raise RuntimeError("Use the SSH key this installation was created with")
    # Never reclassify a private checkout because of an anonymous network failure.
    public = not receipt["repository"].startswith("git@") if receipt.get("repository") else public_repository(repository)
    clone = f"https://github.com/{repository}" if public else f"git@github.com:{repository}.git"
    receipt.update({"version": 2, "installation": receipt.get("installation") or uuid.uuid4().hex,
                    "app_host": app_host, "preview_host": preview_host, "domain": domain,
                    "repository": clone, "ssh_identity": identity, "ssh_public_key": public_key})
    checkpoint(path, receipt, "Preparing cloud resources")
    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token (read & write): "), receipt["installation"])
    dns_token = secret("CLOUDFLARE_API_TOKEN", f"Cloudflare API token (Zone Read and DNS Edit for {domain} only): ")
    cloudflare = Cloudflare(dns_token, domain, receipt["installation"])
    if receipt.get("zone_id") and receipt["zone_id"] != cloudflare.zone:
        raise RuntimeError("Cloudflare zone differs from the receipt")
    receipt["zone_id"] = cloudflare.zone
    save(path, receipt)
    if "ssh_key_id" not in receipt:
        # A fingerprint lookup recovers an uncertain key creation too.
        receipt["ssh_key_id"], receipt["ssh_key_created"] = hetzner.ssh_key(public_key)
        save(path, receipt)
    ensure_resource(path, receipt, "firewall_id", lambda: hetzner.find("firewalls"),
                    lambda: hetzner.firewall(args.name + "-firewall"))
    ensure_resource(path, receipt, "server_id", lambda: hetzner.find("servers"),
                    lambda: hetzner.create_server(args.name, args.type, args.location,
                                                receipt["ssh_key_id"], receipt["firewall_id"]))
    checkpoint(path, receipt, "Waiting for server")
    server = hetzner.wait_running(receipt["server_id"])
    record_network(receipt, server)
    save(path, receipt)
    if not receipt.get("backups_enabled"):
        if not server.get("backup_window"):
            hetzner.enable_backup(receipt["server_id"])
        receipt["backups_enabled"] = True
        save(path, receipt)
    checkpoint(path, receipt, "Configuring DNS")
    created = set(receipt.get("dns_record_ids", []))
    reused = set(receipt.get("dns_records_reused", []))
    for name in (app_host, f"*.{preview_host}"):
        for kind, address in zip(("A", "AAAA"), receipt["addresses"]):
            record_id, ours = cloudflare.upsert(name, kind, address, created)
            (created if ours else reused).add(record_id)
            receipt["dns_record_ids"] = sorted(created)
            receipt["dns_records_reused"] = sorted(reused - created)
            save(path, receipt)
    checkpoint(path, receipt, "Connecting to SSH")
    host = Host(receipt["addresses"][0], path.with_suffix(".known_hosts"), identity)
    host.wait()
    if not public:
        key = host.run("install -d -m 0700 /etc/ai-workspace && "
                       "{ test -f /etc/ai-workspace/deploy-key || ssh-keygen -q -t ed25519 -N '' "
                       "-C ai-workspace -f /etc/ai-workspace/deploy-key; } && cat /etc/ai-workspace/deploy-key.pub",
                       capture=True).stdout.strip()
        receipt["deploy_public_key"] = key
        save(path, receipt)  # persist the exact identity BEFORE changing GitHub
        if not receipt.get("deploy_key_added"):
            add_deploy_key(repository, key, app_host)
            receipt["deploy_key_added"] = True
        if shutil.which("gh"):
            # Manual setup and SSH access do not require a working gh login.
            # The exact public key already identifies the key for later cleanup.
            try:
                key_id = matching_deploy_key(repository, key)
                if key_id is not None:
                    receipt["deploy_key_id"] = key_id
            except (RuntimeError, OSError, subprocess.SubprocessError):
                print("GitHub deploy-key ID lookup is unavailable; the public key is saved for cleanup.", file=sys.stderr)
        save(path, receipt)
    receipt["installed"] = False
    checkpoint(path, receipt, "Installing workspace")
    # Installer is replaced even on a legacy, partially installed server.
    host.run("cat > /root/ai-workspace-install.sh", stdin=(ROOT / "deploy" / "install.sh").read_text(encoding="utf-8"))
    host.run("read -r CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN && "
             + install_command(app_host, preview_host, clone, args),
             stdin=dns_token + "\n")
    checkpoint(path, receipt, "Checking installed services")
    host.run("for service in ai-workspace ai-workspace-worker ai-workspace-runner caddy; do "
             'systemctl is-active --quiet "$service" || exit 1; done; '
             "curl -fsS --max-time 10 http://127.0.0.1:3000/api/health > /dev/null")
    receipt["installed"] = True
    receipt["step"] = "Installed"
    save(path, receipt)
    code = host.run("cat /var/lib/ai-workspace/workbench/setup-code 2>/dev/null || true", capture=True).stdout.strip()
    url = f"https://{app_host}/setup" + (f"#code={code}" if code else "")
    print(f"\nReceipt: {path}\nFinish setup in your browser: {url}\n"
          "Services are healthy. Public HTTPS may need a little longer for DNS and certificates.")
    if code and not args.no_browser:
        webbrowser.open(url)


def record_network(receipt, server):
    net = server["public_net"]
    ipv4 = net["ipv4"]["ip"]
    ipv6 = net["ipv6"]["ip"].split("/")[0] + "1"
    receipt["addresses"] = [ipv4, ipv6]
    if "primary_ip_ids" not in receipt:
        receipt["primary_ip_ids"] = [entry["id"] for entry in (net["ipv4"], net["ipv6"]) if entry.get("id")]


def github_keys(repository):
    if not shutil.which("gh"):
        raise RuntimeError("Install/sign in to gh to remove the installation's GitHub deploy key")
    result = subprocess.run(["gh", "api", "--paginate", "--slurp", f"repos/{repository}/keys"],
                            capture_output=True, text=True, encoding="utf-8")
    if result.returncode:
        raise RuntimeError(f"Cannot list deploy keys for {repository}; check gh authentication and repository administration access")
    try:
        pages = json.loads(result.stdout)
        keys = [key for page in pages for key in page]
        if not all(isinstance(key, dict) and isinstance(key.get("id"), int)
                   and isinstance(key.get("key"), str) for key in keys):
            raise ValueError("Invalid key list")
        return keys
    except (ValueError, TypeError):
        raise RuntimeError("GitHub returned invalid deploy-key data; retry down") from None


def matching_deploy_key(repository, public_key):
    matching = [key for key in github_keys(repository) if key["key"].split()[:2] == public_key.split()[:2]]
    return matching[0]["id"] if matching else None


def remove_deploy_key(receipt):
    repository = github_repository(receipt["repository"])
    keys = github_keys(repository)
    key = receipt.get("deploy_public_key")
    key_id = receipt.get("deploy_key_id")
    if not key:
        # With only a legacy boolean, never guess ownership from a title.
        raise RuntimeError(f"Deploy-key identity is missing. Remove this host's deploy key in {repository} Settings → Deploy keys, "
                           "then rerun down with --deploy-key-removed")
    found = [k for k in keys if k["key"].split()[:2] == key.split()[:2]]
    if not found:
        return
    if key_id and found[0]["id"] != key_id:
        raise RuntimeError("Deploy key ID changed; left untouched")
    result = subprocess.run(["gh", "api", "--method", "DELETE", f"repos/{repository}/keys/{found[0]['id']}"],
                            capture_output=True, text=True, encoding="utf-8")
    if matching_deploy_key(repository, key) is not None:
        raise RuntimeError(f"GitHub deploy-key deletion failed (exit {result.returncode}); retry down")


def add_deploy_key(repository, key, app_host):
    """A private repository gets the server's own read-only deploy key."""
    if shutil.which("gh"):
        with tempfile.NamedTemporaryFile("w", suffix=".pub", delete=False) as file:
            file.write(key + "\n")
        try:
            result = subprocess.run(["gh", "repo", "deploy-key", "add", file.name, "--repo", repository,
                                     "--title", f"AI Workspace {app_host}"], capture_output=True, text=True)
        finally:
            os.unlink(file.name)
        if result.returncode == 0 or "key is already in use" in result.stderr:
            print(f"Added the server's read-only deploy key to {repository}.")
            return
        print("gh could not add the deploy key; check GitHub authentication and repository administration access.", file=sys.stderr)
    print(f"\nAdd this read-only deploy key to {repository} (Settings → Deploy keys):\n\n{key}\n")
    input("Press Enter once it is added… ")


def status(args):
    path = receipt_path(args)
    receipt = load_receipt(path) or load_receipt(path.with_suffix(".removed.json"))
    if not receipt:
        raise RuntimeError(f"No receipt at {path}")
    if receipt.get("removed"):
        print(f"{receipt['app_host']}: removed. Receipt: {path.with_suffix('.removed.json')}")
        return
    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token: "))
    server = hetzner.server(receipt["server_id"]) if receipt.get("server_id") else None
    print(json.dumps({
        "app": f"https://{receipt['app_host']}", "receipt": str(path),
        "server": server and {"id": server["id"], "status": server["status"],
                              "backups": bool(server.get("backup_window"))},
        "installed": receipt.get("installed", False), "step": receipt.get("step"),
        "last_error": receipt.get("last_error"), "teardown": receipt.get("teardown"),
    }, indent=2))
    try:
        with urllib.request.urlopen(f"https://{receipt['app_host']}/api/health", timeout=10) as response:
            print("Health:", json.load(response))
    except (urllib.error.URLError, OSError):
        print("Health: unreachable (check DNS, certificates and installed services)")


def down(args):
    path = receipt_path(args)
    with receipt_lock(path):
        receipt = load_receipt(path)
        if not receipt:
            if load_receipt(path.with_suffix(".removed.json")).get("removed"):
                print("This installation has already been removed.")
                return
            raise RuntimeError(f"No receipt at {path}; nothing deleted")
        print(f"Remove {receipt['app_host']} (server {receipt.get('server_id', 'not created')})?\n"
              "This permanently deletes its server, data, provider backups and owned DNS, firewall, IPs and keys.\n"
              "Reused or reassigned resources and unrelated snapshots are preserved.")
        confirm = getattr(args, "confirm", None)
        if confirm is not None and str(confirm) != str(receipt.get("server_id")):
            raise RuntimeError(f"Confirm with --confirm {receipt.get('server_id')}")
        if confirm is None and not getattr(args, "yes", False):
            if input("Delete this installation? [y/N] ").strip().lower() not in ("y", "yes"):
                print("Cancelled. Nothing deleted.")
                return
        state = receipt.setdefault("teardown", {"done": [], "errors": {}})
        done = state["done"]
        state["errors"] = {}
        save(path, receipt)
        clients = {}

        def cloud():
            if "cloud" not in clients:
                clients["cloud"] = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token: "), receipt.get("installation"))
            return clients["cloud"]

        def dns():
            if "dns_error" in clients:
                raise clients["dns_error"]
            if "dns" not in clients:
                try:
                    clients["dns"] = Cloudflare(secret("CLOUDFLARE_API_TOKEN", "Cloudflare API token: "),
                                                  receipt["domain"], receipt.get("installation"))
                    if receipt.get("zone_id") and clients["dns"].zone != receipt["zone_id"]:
                        raise RuntimeError("Cloudflare zone differs from the receipt")
                except (RuntimeError, OSError) as error:
                    clients["dns_error"] = error
                    raise
            return clients["dns"]

        def cleanup(name, action):
            if name in done:
                return
            try:
                result = action()
                done.append(name)
                if result is False:
                    state.setdefault("preserved", []).append(name)
                save(path, receipt)
                print(f"{'Preserved' if result is False else 'Removed or already absent'}: {name}")
            except (RuntimeError, OSError, subprocess.SubprocessError) as error:
                state["errors"][name] = str(error)[:1000]
                save(path, receipt)
                print(f"Remaining {name}: {error}", file=sys.stderr)

        # Recover IDs before destroying the only host that knows its deploy key.
        # A crash after a create POST must not orphan resources on teardown either.
        def discover():
            if receipt.get("installation"):
                for field, kind in (("ssh_key_id", "ssh_keys"), ("firewall_id", "firewalls"), ("server_id", "servers")):
                    if not receipt.get(field):
                        found = cloud().find(kind)
                        if found:
                            receipt[field] = found
                            if field == "ssh_key_id":
                                receipt["ssh_key_created"] = True
                            if field in receipt.get("pending", []):
                                receipt["pending"].remove(field)
                        elif field in receipt.get("pending", []):
                            raise RuntimeError(f"Creation of {field} is uncertain; receipt retained until its provider result is resolved")
            if receipt.get("server_id") and "server" not in done:
                server = cloud().server(receipt["server_id"])
                if server:
                    record_network(receipt, server)
            if receipt.get("deploy_key_added") and not receipt.get("deploy_public_key") and "github-key" not in done:
                if receipt.get("addresses"):
                    try:
                        host = Host(receipt["addresses"][0], path.with_suffix(".known_hosts"), receipt.get("ssh_identity"))
                        result = host.run("cat /etc/ai-workspace/deploy-key.pub", capture=True)
                        receipt["deploy_public_key"] = result.stdout.strip()
                    except (OSError, subprocess.SubprocessError):
                        pass  # report unresolved GitHub cleanup below; still remove compute
            save(path, receipt)

        cleanup("resource-discovery", discover)
        if receipt.get("deploy_key_added") or receipt.get("deploy_public_key"):
            def remove_key():
                if getattr(args, "deploy_key_removed", False):
                    return  # explicit acknowledgement of manual cleanup
                remove_deploy_key(receipt)
            cleanup("github-key", remove_key)
        # Server removal must not depend on availability of DNS or GitHub.
        if receipt.get("server_id"):
            cleanup("server", lambda: cloud().remove("servers", receipt["server_id"]))
        for ip_id in receipt.get("primary_ip_ids", []):
            cleanup(f"primary-ip:{ip_id}", lambda ip_id=ip_id: cloud().remove("primary_ips", ip_id, receipt.get("server_id")))
        if receipt.get("firewall_id"):
            cleanup("firewall", lambda: cloud().remove("firewalls", receipt["firewall_id"], receipt.get("server_id")))
        if receipt.get("ssh_key_created") and receipt.get("ssh_key_id"):
            cleanup("ssh-key", lambda: cloud().remove("ssh_keys", receipt["ssh_key_id"]))
        # Include records whose POST succeeded just before an interrupted receipt write.
        def discover_dns():
            if receipt.get("installation") and receipt.get("addresses"):
                records = set(receipt.get("dns_record_ids", []))
                for name in (receipt["app_host"], "*." + receipt["preview_host"]):
                    for kind in ("A", "AAAA"):
                        for record in dns().records(name, kind):
                            if record.get("comment") == "AI Workspace " + receipt["installation"]:
                                records.add(record["id"])
                receipt["dns_record_ids"] = sorted(records)
                save(path, receipt)
        if receipt.get("installation") and receipt.get("addresses"):
            cleanup("dns-discovery", discover_dns)
        for record_id in receipt.get("dns_record_ids", []):
            cleanup(f"dns:{record_id}", lambda record_id=record_id: dns().delete([record_id], set(receipt.get("addresses", []))))
        if state["errors"]:
            raise RuntimeError(f"Cleanup incomplete: {', '.join(state['errors'])}. Receipt retained at {path}. "
                               f"Retry: python scripts/launch.py down --receipt {shlex.quote(str(path))}")
        receipt["removed"] = True
        receipt["installed"] = False
        save(path, receipt)
        archive = path.with_suffix(".removed.json")
        if archive.exists():
            archive.rename(path.with_suffix(f".removed.{uuid.uuid4().hex}.json"))
        path.replace(archive)
        print(f"Installation removed. Archived receipt: {archive}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    launch = commands.add_parser("up", help="create or finish an installation")
    launch.add_argument("--domain", required=True, help="Cloudflare zone, e.g. example.com")
    launch.add_argument("--app", default="work", help="app hostname label (default work)")
    launch.add_argument("--preview", default="preview", help="preview hostname label (default preview)")
    launch.add_argument("--name", default="ai-workspace", help="server name")
    launch.add_argument("--type", default="cx33", help="Hetzner server type (default cx33: 4 vCPU, 8 GB)")
    launch.add_argument("--location", default="fsn1")
    launch.add_argument("--ssh-key", default="~/.ssh/id_ed25519.pub", help="public key for root SSH")
    launch.add_argument("--repo", help="repository the host follows (default: this checkout's origin)")
    launch.add_argument("--channel", choices=("release", "main"),
                        help="install and follow the latest release tag, or main (default for a new host: release)")
    launch.add_argument("--manual-updates", action="store_true",
                        help="report updates and install them only with Update now in Settings")
    launch.add_argument("--receipt", help="default ~/.config/ai-workspace/<app host>.json")
    launch.add_argument("--no-browser", action="store_true")
    show = commands.add_parser("status")
    for command in (show,):
        selector = command.add_mutually_exclusive_group(required=True)
        selector.add_argument("--domain")
        selector.add_argument("--receipt")
        command.add_argument("--app", default="work")
    remove = commands.add_parser("down", help="delete exactly what the receipt records")
    selector = remove.add_mutually_exclusive_group(required=True)
    selector.add_argument("--domain")
    selector.add_argument("--receipt")
    remove.add_argument("--app", default="work")
    confirmation = remove.add_mutually_exclusive_group()
    confirmation.add_argument("--confirm", help="the server ID from the receipt (legacy noninteractive confirmation)")
    confirmation.add_argument("--yes", action="store_true", help="confirm deletion without prompting")
    remove.add_argument("--deploy-key-removed", action="store_true", help="acknowledge manual deletion of this host's GitHub deploy key")
    args = parser.parse_args()
    try:
        {"up": up, "status": status, "down": down}[args.command](args)
    except KeyboardInterrupt:
        print("Interrupted. Rerun the same command to continue.", file=sys.stderr)
        return 130
    except (RuntimeError, OSError, subprocess.CalledProcessError, KeyError, ValueError, EOFError) as error:
        print(f"Stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
