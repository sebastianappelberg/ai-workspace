#!/usr/bin/env python3
"""Launch the AI Workspace on a new Hetzner Cloud server, or on one you have.

Runs on your machine, never on the server: the cloud token stays here. Each
step can be re-run; a receipt records what was created so `down` removes
exactly that. The server receives only the zone-scoped DNS token Caddy needs
to renew the wildcard certificate (none with --tls on-demand or --proxy
external), and nothing secret goes into cloud-init.

  python3 scripts/launch.py up --domain example.com          a new Hetzner server
  python3 scripts/launch.py install --host root@IP \\
      --app ai.example.com --preview preview.ai.example.com  a server you have
  python3 scripts/launch.py status --app ai.example.com
  python3 scripts/launch.py down --app ai.example.com

--app and --preview take whole hostnames, or single labels below --domain.
HCLOUD_TOKEN (read & write, only for `up`) and CLOUDFLARE_API_TOKEN (Zone →
Zone → Read and Zone → DNS → Edit, for the domain's zone only) are read from
the environment or asked for.
"""
import argparse
import base64
from contextlib import contextmanager
import errno
import getpass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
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


def address_id(address):
    """The same for every spelling of one address."""
    try:
        return str(ipaddress.ip_address(address))
    except ValueError:
        return address


class Cloudflare:
    """DNS: the app host and the wildcard below the preview host, unproxied."""

    def __init__(self, token, domain, installation=None):
        """Takes the zone's name or any hostname inside it."""
        self.token = token
        self.installation = installation
        labels = domain.split(".")
        for start in range(len(labels) - 1):  # the longest suffix that is a zone
            name = ".".join(labels[start:])
            zones = self.api("GET", f"/zones?name={name}")["result"]
            if zones:
                self.zone, self.zone_name = zones[0]["id"], name
                return
        raise RuntimeError(f"The Cloudflare token cannot see a zone for {domain}. It needs Zone → Zone → Read and "
                           "Zone → DNS → Edit for the zone that holds this name")

    def api(self, method, path, data=None, missing_ok=False):
        return request(method, "https://api.cloudflare.com/client/v4" + path, self.token, data, missing_ok)

    def records(self, name, kind):
        found = self.api("GET", f"/zones/{self.zone}/dns_records?type={kind}&name={name}").get("result")
        if not isinstance(found, list):  # no answer is not "no records"
            raise RuntimeError(f"Cloudflare returned no list of the {kind} records of {name}; retry")
        return found

    def owns(self, record, created):
        return record["id"] in created or bool(self.installation and record.get("comment") == f"AI Workspace {self.installation}")

    def refuse_conflicts(self, name, kind, existing, addresses, created):
        """Every record of the name that isn't ours must already lead here, or
        some visitors would end up elsewhere."""
        for found in existing:
            if self.owns(found, created):
                continue
            if kind == "CNAME" or address_id(found["content"]) not in {address_id(a) for a in addresses}:
                raise RuntimeError(f"{kind} {name} already points to {found['content']}. [person] Your choice: point that record here or give it up, and what the name "
                                   "leads to now can no longer be reached by it; or choose other hostnames"
                                   + ("" if kind == "CNAME" else f". If it is an address of the server you install on: --public-ip {found['content']}"))
            if found.get("proxied"):
                raise RuntimeError(f"{kind} {name} goes through Cloudflare's proxy, whose certificates do not cover the "
                                   "previews' names. [person] In the Cloudflare dashboard, under DNS → Records, switch it to DNS only, then rerun. "
                                   "For that name, Cloudflare's cache, firewall and attack protection then no longer apply, and everyone can "
                                   "see the server's address. Or choose other hostnames")

    def check(self, name, addresses, created):
        """What `upsert` would refuse, and CNAME records. Changes nothing."""
        for kind in ("A", "AAAA", "CNAME"):
            self.refuse_conflicts(name, kind, self.records(name, kind), addresses, created)

    def upsert(self, name, kind, content, created, addresses=()):
        """Returns the record's ID and whether this installation created it.

        A record this installation created follows its address; an existing
        one is reused only when it already points here, and is never owned.
        `addresses` are all that the name may have. One answer decides it all,
        so nothing that appears meanwhile is overwritten.
        """
        existing = self.records(name, kind)
        self.refuse_conflicts(name, kind, existing, (content, *addresses), created)
        wanted = {address_id(a) for a in (content, *addresses)}
        here = [r for r in existing if address_id(r["content"]) == address_id(content)]
        for found in here:
            if not self.owns(found, created):
                return found["id"], False
        record = {"type": kind, "name": name, "content": content, "ttl": 60, "proxied": False,
                  "comment": "AI Workspace " + (self.installation or "(scripts/launch.py)")}
        # Ours with this address, or ours with one the server no longer has.
        for found in here + [r for r in existing if self.owns(r, created) and address_id(r["content"]) not in wanted]:
            self.api("PUT", f"/zones/{self.zone}/dns_records/{found['id']}", record)
            return found["id"], True
        return self.api("POST", f"/zones/{self.zone}/dns_records", record)["result"]["id"], True

    def drop_stale(self, name, addresses, created):
        """Records of ours for addresses the server no longer has."""
        wanted = {address_id(a) for a in addresses}
        for kind in ("A", "AAAA"):
            for found in self.records(name, kind):
                if self.owns(found, created) and address_id(found["content"]) not in wanted:
                    self.api("DELETE", f"/zones/{self.zone}/dns_records/{found['id']}", missing_ok=True)
                    yield found["id"]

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


class ExistingHost(Host):
    """A server its owner already reaches: their own SSH configuration and known hosts."""

    def __init__(self, target, identity=None):
        if not re.fullmatch(r"(?:ssh://)?(?:[\w.-]+@)?[\w.:\[\]%]+[\w.:\[\]%-]*/?", target):
            raise RuntimeError(f"--host {target} is not an SSH destination such as root@203.0.113.5 or a name from ~/.ssh/config")
        self.base = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
        if identity:
            self.base += ["-i", identity]
        self.target = target
        self.sudo = False

    def run(self, command, stdin=None, capture=False, check=True):
        if self.sudo:
            command = "sudo -n bash -c " + shlex.quote(command)
        return super().run(command, stdin=stdin, capture=capture, check=check)

    def connect(self):
        """Becomes root there, and returns the machine's own identity."""
        self.sudo = False
        result = self.run("id -u", capture=True, check=False)
        if result.returncode:
            reason = (result.stderr.strip().splitlines() or ["no answer"])[-1]
            raise RuntimeError(f"Cannot connect: ssh {self.target}: {reason}\n"
                               f"[person] Run ssh {self.target} once in a terminal: check the server's fingerprint when it asks, "
                               "and load a key that has a passphrase with ssh-add.\n"
                               f"Verify: ssh -o BatchMode=yes {self.target} true")
        if result.stdout.strip() != "0":
            self.sudo = True
            if self.run("true", capture=True, check=False).returncode:
                raise RuntimeError(f"{self.target} is neither root nor allowed to use sudo without a password. "
                                   "Give --host root@ADDRESS, or a user with passwordless sudo")
        return self.run("cat /etc/machine-id", capture=True).stdout.strip()

    def exists(self, path):
        """Asks for a word, since a failed connection or sudo has an exit status too."""
        answer = self.run(f"if test -e {shlex.quote(path)}; then echo yes; else echo no; fi", capture=True, check=False).stdout.strip()
        if answer not in ("yes", "no"):
            raise RuntimeError(f"{self.target} did not answer whether {path} exists; rerun the same command")
        return answer == "yes"

    def addresses(self):
        """The public addresses the SSH destination stands for."""
        config = subprocess.run([*self.base, "-G", self.target], check=True, capture_output=True, text=True).stdout
        name = next((line.split(" ", 1)[1] for line in config.splitlines() if line.startswith("hostname ")), "")
        try:
            found = {entry[4][0] for entry in socket.getaddrinfo(name, None, type=socket.SOCK_STREAM)}
        except OSError:
            found = set()
        return sorted((a for a in found if ipaddress.ip_address(a.split("%")[0]).is_global), key=lambda a: (":" in a, a))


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


def full_hostname(args, option):
    """--app or --preview: a whole hostname, or a single label below --domain."""
    value = hostname(getattr(args, option))
    domain = hostname(args.domain) if getattr(args, "domain", None) else None
    if domain and "." not in domain:
        raise RuntimeError("Give a domain with --domain, e.g. example.com")
    if "." not in value:
        if not domain:
            raise RuntimeError(f"Give the whole hostname with --{option}, or --domain for the label {value}")
        return hostname(f"{value}.{domain}")
    if domain and not value.endswith("." + domain):
        raise RuntimeError(f"--{option} {value} is not inside {domain}. Give its whole hostname, or a single label")
    return value


def hostnames(args):
    app_host, preview_host = full_hostname(args, "app"), full_hostname(args, "preview")
    if app_host == preview_host:
        raise RuntimeError("Give distinct --app and --preview hostnames")
    if app_host.endswith("." + preview_host):
        raise RuntimeError(f"{app_host} lies under {preview_host}, where every name belongs to a preview. "
                           "Choose an --app outside it, e.g. ai.example.com with --preview preview.ai.example.com")
    return app_host, preview_host


def require_zone(cloudflare, *hosts):
    for host in hosts:
        if host != cloudflare.zone_name and not host.endswith("." + cloudflare.zone_name):
            raise RuntimeError(f"{host} is not in the Cloudflare zone {cloudflare.zone_name}; both hostnames must be in one zone")


def receipt_path(args):
    if getattr(args, "receipt", None):
        return Path(args.receipt).expanduser().resolve()
    if not getattr(args, "domain", None) and "." not in args.app:
        raise RuntimeError("Give --domain, the whole hostname with --app, or --receipt")
    host = full_hostname(args, "app")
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


def install_command(app_host, preview_host, repository, args, check=False, dns_ready=False):
    """The uploaded installer's command line, from the options of `up` and `install`.

    An option the owner left out is not passed: the installer has the defaults
    for a new host, and repeating the command keeps an existing host's settings.
    """
    # A check leaves nothing behind, so it takes the script from its input.
    command = ["bash", *(["-s", "--", "--check"] if check else ["/root/ai-workspace-install.sh"]),
               "--app", app_host, "--preview", preview_host, "--repo", repository]
    if getattr(args, "channel", None):
        command += ["--channel", args.channel]
    if getattr(args, "manual_updates", False):
        command += ["--manual-updates"]
    for option in ("tls", "proxy"):
        if getattr(args, option, None):
            command += ["--" + option, getattr(args, option)]
    for address in getattr(args, "public_ip", None) or []:
        command += ["--public-ip", address]
    for option in ("no_firewall", "no_auto_reboot"):
        if getattr(args, option, False):
            command += ["--" + option.replace("_", "-")]
    if dns_ready:  # known from Cloudflare itself; a resolver may still have old answers
        command += ["--skip-dns-check"]
    return shlex.join(command)


def resumable(action):
    """Runs `up` or `install` under the receipt's lock, and keeps in it why one stopped."""
    def run(args):
        path = receipt_path(args)
        with receipt_lock(path):
            receipt = load_receipt(path)
            if not receipt and path.with_suffix(".removed.json").exists() and path.with_suffix(".known_hosts").exists():
                # A deliberate fresh install gets a new pin; resumes keep the old pin.
                path.with_suffix(".known_hosts").rename(path.with_suffix(f".known_hosts.{uuid.uuid4().hex}"))
            try:
                action(args, path, receipt)
            except (Exception, KeyboardInterrupt) as error:
                if receipt:
                    receipt["last_error"] = ("Interrupted" if isinstance(error, KeyboardInterrupt)
                                             else str(error))[:1000]
                    save(path, receipt)
                    print(f"Stopped during {receipt.get('step', 'preflight')}. Receipt: {path}\n"
                          f"Rerun the same {args.command if hasattr(args, 'command') else 'up'} command to continue.", file=sys.stderr)
                raise
    return run


def choose_repository(args, path, receipt, app_host, preview_host, root):
    """The repository the host follows, as OWNER/NAME, whether it is public, and its address."""
    remote = args.repo or receipt.get("repository") or subprocess.run(
        ["git", "-C", str(ROOT), "remote", "get-url", "origin"],
        check=True, capture_output=True, text=True).stdout.strip()
    repository = github_repository(remote)
    if receipt.get("repository") and github_repository(receipt["repository"]).lower() != repository.lower():
        recorded = receipt["repository"]
        new = f"https://github.com/{repository}" if remote.startswith("https:") else f"git@github.com:{repository}.git"
        move = shlex.join(["bash", "/opt/ai-workspace/current/deploy/install.sh",
                           "--app", app_host, "--preview", preview_host, "--repo", new])
        raise RuntimeError(
            f"{path} belongs to a different GitHub repository: {recorded}, not {repository}.\n"
            f"To continue that installation, rerun this command with --repo {recorded}\n"
            f"To move it to {repository}, run: ssh {root} {shlex.quote(move)}\n"
            f'Then set "repository" to "{new}" in {path}, so later commands use it. '
            "See Forks in docs/deployment.md.")
    # Never reclassify a private checkout because of an anonymous network failure.
    public = not receipt["repository"].startswith("git@") if receipt.get("repository") else public_repository(repository)
    return repository, public, f"https://github.com/{repository}" if public else f"git@github.com:{repository}.git"


def front_door(host, receipt, args):
    """What is to be in front of the workbench: "cloudflare", "on-demand" or "external".

    An option counts first, then what the server has (as deploy/lib.sh reads it),
    then what an earlier run of this command was given but did not finish; that
    one is passed on, since the server does not know it yet.
    """
    tls, proxy = getattr(args, "tls", None), getattr(args, "proxy", None)
    if proxy == "external" and tls:
        raise RuntimeError("--tls is about the workbench's own Caddy. With --proxy external your web server has the certificates: leave --tls out")
    file, here = "/etc/ai-workspace/caddy.env", None
    # One question, answered with a word first. Of the file only these two lines, as it also holds the DNS token.
    answer = host.run(f"if test -e {file}; then echo yes && sed -n '/^PROXY=/p; /^TLS=/p' {file}; else echo no; fi",
                      capture=True, check=False)
    lines = answer.stdout.splitlines()
    if answer.returncode or lines[:1] not in (["yes"], ["no"]):
        raise RuntimeError("The server did not answer what is in front of the workbench there; rerun the same command")
    if lines[0] == "yes":
        settings = dict(line.split("=", 1) for line in lines[1:])
        here = "external" if settings.get("PROXY") == "external" else settings.get("TLS") or "cloudflare"
    elif not (tls or proxy) and receipt.get("front_door") not in (None, "cloudflare"):
        here = receipt["front_door"]
        args.tls, args.proxy = (None, "external") if here == "external" else (here, None)
    if proxy == "external" or (not proxy and here == "external"):
        if tls:
            raise RuntimeError("The server uses a web server of yours (--proxy external). To go back to the workbench's own Caddy, add --proxy caddy")
        return "external", here
    return tls or (here if here == "on-demand" else "cloudflare"), here


def point_records(cloudflare, path, receipt, names):
    created = set(receipt.get("dns_record_ids", []))
    reused = set(receipt.get("dns_records_reused", []))

    def progress():
        receipt["dns_record_ids"] = sorted(created)
        receipt["dns_records_reused"] = sorted(reused - created)
        save(path, receipt)
    for name in names:
        for address in receipt["addresses"]:
            record_id, ours = cloudflare.upsert(name, "AAAA" if ":" in address else "A", address, created, receipt["addresses"])
            (created if ours else reused).add(record_id)
            progress()
        for record_id in cloudflare.drop_stale(name, receipt["addresses"], created):
            created.discard(record_id)
            progress()


# What the launcher knows of the server's deploy key: one entry per repository and
# key, {"repository": OWNER/NAME, "public_key": ...}. The only proof that the
# launcher gave it there is "id": the ID in GitHub's answer to the launcher's own
# call adding it. GitHub never reuses an ID, so a key removed and added again has
# another one. `down` deletes a key only under that ID, in that repository, while
# it is still that key; it names every other place it finds the key. Nothing
# recorded for one repository counts for another.
LEGACY_KEY_FACTS = ("deploy_key_added", "deploy_key_id", "deploy_key_reused", "deploy_key_new", "deploy_public_key")


def fingerprint(public_key):
    """As GitHub shows it under Settings → Deploy keys."""
    try:
        blob = base64.b64decode(public_key.split()[1], validate=True)
    except (IndexError, ValueError):
        return "fingerprint unknown"
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")


def same_key(one, other):
    return bool(one and other) and one.split()[:2] == other.split()[:2]


def same_repository(one, other):
    return bool(one and other) and one.lower() == other.lower()


def deploy_key_entries(receipt):
    """The receipt's entries. A receipt from before them does not say to which repository its facts were
    about, nor whether GitHub or a person added the key, so they prove nothing; their key is kept to be named."""
    entries = receipt.setdefault("deploy_keys", [])
    legacy = {field: receipt.pop(field) for field in LEGACY_KEY_FACTS if field in receipt}
    if legacy.get("deploy_public_key") or legacy.get("deploy_key_added") or legacy.get("deploy_key_new"):
        entries.append({"repository": None, "public_key": legacy.get("deploy_public_key", "")})
    return entries


def give_deploy_key(host, path, receipt, repository, app_host):
    """The server's own read-only key for a private repository."""
    key = host.run("bash -s -- deploy-key", stdin=installer(), capture=True).stdout.strip()
    entries = deploy_key_entries(receipt)
    entry = next((e for e in entries if same_repository(e["repository"], repository) and same_key(e["public_key"], key)), None)
    if entry is None:
        entry = {"repository": repository, "public_key": key}
        entries.append(entry)
    # Once GitHub has answered for this repository and key, or a person was asked, it is not asked again.
    # A call that may have been interrupted is made again: its own answer is the only proof.
    if "id" in entry or entry.get("answer"):
        return save(path, receipt)
    save(path, receipt)  # The key and where it goes, BEFORE changing GitHub, so that `down` can name it.
    answer, key_id = add_deploy_key(repository, key, app_host)
    if answer == "exists":
        try:
            elsewhere = matching_deploy_key(repository, key) is None
        except (RuntimeError, OSError, subprocess.SubprocessError):
            elsewhere = False  # unknown; the installer finds out whether the key works
        if elsewhere:
            entries.remove(entry)  # It is not here, so nothing was given here.
            save(path, receipt)
            earlier = " or ".join(e["repository"] or "a repository this server followed before"
                                  for e in entries if same_key(e["public_key"], key))
            raise RuntimeError(f"GitHub already has this server's deploy key, but at another repository than {repository}{f' (it was at {earlier})' if earlier else ''}, and takes a key only once. "
                               "[person] Take it away there (Settings → Deploy keys), which ends this server's access to that repository, "
                               "then rerun the same command")
    if key_id is not None:
        entry["id"] = key_id
    else:
        entry["answer"] = answer
        print(f"{repository} has this server's deploy key, and GitHub did not tell the launcher that it added it there. `down` will leave it, and name it.")
    save(path, receipt)


def installer():
    return (ROOT / "deploy" / "install.sh").read_text(encoding="utf-8")


WITH_TOKEN = "read -r CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN && "


def services(front):
    """A Caddy on a server with a web server of the owner's is not the workbench's."""
    return ("ai-workspace", "ai-workspace-worker", "ai-workspace-runner", *(() if front == "external" else ("caddy",)))


def services_healthy(front):
    return (f"for service in {' '.join(services(front))}; do "
            'systemctl is-active --quiet "$service" || exit 1; done; '
            "curl -fsS --max-time 10 http://127.0.0.1:3000/api/health > /dev/null")


def setup_url(host, receipt):
    code = host.run("cat /var/lib/ai-workspace/workbench/setup-code 2>/dev/null || true", capture=True).stdout.strip()
    return f"https://{receipt['app_host']}/setup" + (f"#code={code}" if code else "")


def finish_setup(host, path, receipt, args):
    receipt["installed"] = True
    receipt["step"] = "Installed"
    save(path, receipt)
    url = setup_url(host, receipt)
    print(f"\nReceipt: {path}\nFinish setup in your browser: {url}\n"
          "Services are healthy." + ("" if receipt.get("front_door") == "external" else
                                     " Public HTTPS may need a little longer for DNS and certificates."))
    if receipt.get("front_door") == "on-demand":
        print(f"[person] Certificates wait for DNS: {receipt['app_host']} and *.{receipt['preview_host']} must lead to the server first.\n"
              f"Verify: curl -fsS https://{receipt['app_host']}/api/health\n"
              "If DNS came later than the server, Caddy tries again by itself; to try at once, on the server: sudo systemctl restart caddy")
    if "#code=" in url and not args.no_browser:
        webbrowser.open(url)


@resumable
def up(args, path, receipt):
    domain = hostname(args.domain) if args.domain else None
    app_host, preview_host = hostnames(args)
    if receipt.get("kind") == "host":
        raise RuntimeError(f"{path} belongs to an installation on your own server; use install --host")
    if receipt.get("teardown"):
        raise RuntimeError("Teardown has started; finish down before starting a new installation")
    if receipt and (receipt.get("app_host") != app_host or receipt.get("preview_host") != preview_host
                    or (domain and receipt.get("domain") not in (None, domain))):
        raise RuntimeError(f"{path} belongs to a different installation")
    public_key_path = Path(args.ssh_key).expanduser().resolve()
    public_key = public_key_path.read_text(encoding="utf-8").strip()
    identity = str(public_key_path.with_suffix("")) if public_key_path.suffix == ".pub" else None
    if identity and not Path(identity).is_file():
        raise RuntimeError(f"Matching SSH private key does not exist: {identity}")
    repository, public, clone = choose_repository(args, path, receipt, app_host, preview_host,
                                                  "root@" + (receipt.get("addresses") or ["SERVER_ADDRESS"])[0])
    if receipt.get("ssh_public_key") and receipt["ssh_public_key"].split()[:2] != public_key.split()[:2]:
        raise RuntimeError("Use the SSH key this installation was created with")
    receipt.update({"version": 2, "installation": receipt.get("installation") or uuid.uuid4().hex,
                    "app_host": app_host, "preview_host": preview_host, "domain": domain or receipt.get("domain"),
                    "repository": clone, "ssh_identity": identity, "ssh_public_key": public_key})
    checkpoint(path, receipt, "Preparing cloud resources")
    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token (read & write): "), receipt["installation"])
    dns_token = secret("CLOUDFLARE_API_TOKEN", f"Cloudflare API token (Zone Read and DNS Edit for the zone of {domain or app_host} only): ")
    cloudflare = Cloudflare(dns_token, receipt["domain"] or app_host, receipt["installation"])
    require_zone(cloudflare, app_host, preview_host)
    receipt["domain"] = receipt["domain"] or cloudflare.zone_name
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
    point_records(cloudflare, path, receipt, (app_host, f"*.{preview_host}"))
    checkpoint(path, receipt, "Connecting to SSH")
    host = Host(receipt["addresses"][0], path.with_suffix(".known_hosts"), identity)
    host.wait()
    if not public:
        give_deploy_key(host, path, receipt, repository, app_host)
    front, _ = front_door(host, receipt, args)
    receipt.update({"installed": False, "front_door": front})
    checkpoint(path, receipt, "Installing workspace")
    # Installer is replaced even on a legacy, partially installed server.
    host.run("cat > /root/ai-workspace-install.sh", stdin=installer())
    host.run(WITH_TOKEN + install_command(app_host, preview_host, clone, args, dns_ready=True),
             stdin=(dns_token if front == "cloudflare" else "") + "\n")
    checkpoint(path, receipt, "Checking installed services")
    host.run(services_healthy(front))
    finish_setup(host, path, receipt, args)


def optional_dns_token(app_host):
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not token and sys.stdin.isatty():
        token = getpass.getpass(f"Cloudflare API token (Zone Read and DNS Edit for the zone of {app_host} only; "
                                "empty to create the DNS records yourself): ")
    return token.strip()


def reachable(address, port):
    """None when this computer cannot ask: it has no network, or none for IPv6."""
    try:
        with socket.create_connection((address, port), timeout=5):
            return True
    except OSError as error:
        return None if error.errno in (errno.ENETUNREACH, errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT) else False


def check_proxy(host, receipt):
    """The owner's web server from here: by its result, whatever its configuration says."""
    # Which run of the application must answer. Asked each time, as a restart changes it.
    answer = host.run("curl -fsS --noproxy '*' --max-time 10 http://127.0.0.1:3000/api/front-door", capture=True).stdout
    instance = json.loads(answer)["instance"]
    command = [str(ROOT / "deploy" / "check-proxy.py"), "--app", receipt["app_host"], "--preview", receipt["preview_host"]]
    print("\nFrom this computer, through your web server:", flush=True)
    status = subprocess.run([sys.executable, *command, "--instance", instance]).returncode
    again = shlex.join(["python3", *command])
    if status == 3:
        print(f"Where it says NOT TESTED, this computer made no connection. From another one: {again}")
    elif status == 4:
        print("Not tested: the certificate for previews (see above). Once there is a session with a preview, open it.")
    elif status:
        print(f"\nThe services run. Once your web server leads to them, finish setup in your browser: {setup_url(host, receipt)}")
        raise RuntimeError("Your web server does not lead to the workbench as it must: see the lines marked FAILED above and "
                           f"docs/deployment.md, \"Behind your own web server\".\nVerify: {again}\nThen rerun the same command")


def check_outside(host, receipt):
    """The ports visitors need, from here, which the server cannot see itself.
    What an owner's web server does with port 80 is the owner's business."""
    ports = (443,) if receipt.get("front_door") == "external" else (80, 443)
    answers = {(address, port): reachable(address, port) for address in receipt["addresses"] for port in ports}
    command = lambda targets: "; ".join(f"nc -zvw5 {address} {port}" for address, port in targets)
    untested = [target for target, answer in answers.items() if answer is None]
    closed = [target for target, answer in answers.items() if answer is False]
    if untested:
        print(f"Not tested: {', '.join(f'{address} port {port}' for address, port in untested)}, which this computer has no network for. "
              f"From another machine: {command(untested)}")
    if not closed:
        return
    print(f"\nThe services run. If another machine does reach the ports below, finish setup in your browser: {setup_url(host, receipt)}")
    raise RuntimeError(
        f"This computer cannot reach {', '.join(f'{address} port {port}' for address, port in closed)}, so nobody may reach the workbench.\n"
        "Likely cause: a firewall or router in front of the server that does not let them in or forward them, or one of the server's own "
        "firewall rules, which the installer lists above if any deny connections. From inside the server's own network, a router may also "
        "not lead back to it.\n"
        f"Verify from another machine: {command(closed)}\nThen rerun the same command, which goes on from here and tests again")


def gateway_answers(address):
    """Whether the worker talks to this computer. It must close the connection
    at once, where a firewall lets one through at all."""
    try:
        with socket.create_connection((address, 3081), timeout=5) as connection:
            connection.sendall(b"GET / HTTP/1.0\r\n\r\n")
            return bool(connection.recv(1))
    except OSError:
        return False


@resumable
def install(args, path, receipt):
    """On a server that exists and may run other things (deploy/install.sh has the checks)."""
    app_host, preview_host = hostnames(args)
    if receipt and receipt.get("kind") != "host":
        raise RuntimeError(f"{path} belongs to a Hetzner server made by `up`; use up for it, or choose other hostnames")
    if receipt and (receipt["app_host"] != app_host or receipt["preview_host"] != preview_host):
        raise RuntimeError(f"{path} belongs to {receipt['app_host']} with previews below {receipt['preview_host']}. "
                           "To move it to other hostnames, see Moving to another hostname in docs/deployment.md")
    target = args.host or receipt.get("host")
    if not target:
        raise RuntimeError("Give the server with --host, e.g. --host root@203.0.113.5")
    repository, public, clone = choose_repository(args, path, receipt, app_host, preview_host, target)
    identity = str(Path(args.ssh_key).expanduser().resolve()) if args.ssh_key else receipt.get("ssh_identity")
    host = ExistingHost(target, identity)
    machine = host.connect()
    if receipt.get("machine") and receipt["machine"] != machine:
        raise RuntimeError(f"{target} is a different server than the one in {path} ({receipt['host']}). Nothing was changed")
    addresses = [str(ipaddress.ip_address(a)) for a in args.public_ip or []] or receipt.get("addresses") or host.addresses()
    if not addresses:
        raise RuntimeError(f"{target} has no public address that can be seen from here. Add it with --public-ip ADDRESS")
    # The installer remembers no addresses, so it gets them each time.
    args.public_ip = addresses
    token = optional_dns_token(app_host)
    names = (app_host, f"*.{preview_host}")
    installation = receipt.get("installation") or uuid.uuid4().hex
    front, here = front_door(host, receipt, args)
    # What the server is sent: nobody but the Caddy that needs it gets the token.
    server_token = token if front == "cloudflare" else ""

    print(f"Checking {target}:\n", flush=True)
    checked = host.run(WITH_TOKEN + install_command(app_host, preview_host, clone, args, check=True, dns_ready=bool(token)),
                       stdin=server_token + "\n" + installer(), check=False).returncode
    cloudflare = None
    if token:
        # What the installer cannot see, and was told to skip (--skip-dns-check).
        try:
            cloudflare = Cloudflare(token, receipt.get("domain") or app_host, installation)
            require_zone(cloudflare, app_host, preview_host)
            if receipt.get("zone_id") and receipt["zone_id"] != cloudflare.zone:
                raise RuntimeError("Cloudflare zone differs from the receipt")
            for name in names:
                cloudflare.check(name, addresses, set(receipt.get("dns_record_ids", [])))
            print(f"OK           DNS at Cloudflare: nothing there leads {app_host} or *.{preview_host} elsewhere")
        except (RuntimeError, OSError) as error:
            cloudflare = None
            print(f"NEEDS SETUP  DNS at Cloudflare: {error}")
    if not token:
        print("\n[person] These DNS records are needed, " + ("at Cloudflare with the proxy off (DNS only):" if front == "cloudflare" else
              "where the domain's DNS is managed (at Cloudflare with the proxy off: DNS only):"))
        for name in names:
            for address in addresses:
                print(f"    {name}  {'AAAA' if ':' in address else 'A'}  {address}")
        print(f"Verify: getent ahosts {app_host}; getent ahosts test.{preview_host}\n"
              "With DNS at Cloudflare and CLOUDFLARE_API_TOKEN set, this command creates them itself.")
        if front == "on-demand":
            print("Certificates wait for them: Caddy gets none for a name that does not lead to the server yet.")
        if front == "cloudflare" and here != "cloudflare":
            raise RuntimeError("A Cloudflare API token is needed, because Caddy obtains the certificates through it. With DNS elsewhere, add "
                               "--tls on-demand, which needs none. [person] Otherwise, for the domain's zone only, create one with Zone → Zone → Read and Zone → DNS → Edit at https://dash.cloudflare.com/profile/api-tokens, "
                               "set CLOUDFLARE_API_TOKEN to it here, then rerun the same command. The server was only checked")
    if checked == 1:
        raise RuntimeError("The server is not ready: fix the lines marked NEEDS SETUP above, then rerun the same command. "
                           "It was only checked; nothing on it was changed")
    if checked:
        raise RuntimeError(f"The checks on the server did not finish (exit status {checked})")
    if token and not cloudflare:
        raise RuntimeError("DNS is not ready: see the last line marked NEEDS SETUP above, then rerun the same command. Nothing was changed")
    if args.check:
        return
    receipt.update({"version": 2, "kind": "host", "installation": installation,
                    "app_host": app_host, "preview_host": preview_host, "repository": clone, "host": target,
                    "machine": machine, "ssh_identity": identity, "addresses": addresses, "installed": False, "front_door": front})
    receipt.pop("stopped", None)
    receipt.pop("teardown", None)
    if token:
        receipt.update({"zone_id": cloudflare.zone, "domain": cloudflare.zone_name})
        checkpoint(path, receipt, "Configuring DNS")  # saved first, so `down` finds a record whose creation was interrupted
        point_records(cloudflare, path, receipt, names)
    if not public:
        checkpoint(path, receipt, "Giving the server read access to the repository")
        give_deploy_key(host, path, receipt, repository, app_host)
    checkpoint(path, receipt, "Installing workspace")
    host.run("cat > /root/ai-workspace-install.sh", stdin=installer())
    result = host.run(WITH_TOKEN + install_command(app_host, preview_host, clone, args, dns_ready=bool(token)),
                      stdin=server_token + "\n", check=False)
    if result.returncode:
        raise RuntimeError("The installer stopped; its last lines above say why")
    checkpoint(path, receipt, "Checking installed services")
    if host.run(services_healthy(front), check=False).returncode:
        raise RuntimeError("Not every service runs. On the server: sudo journalctl -u 'ai-workspace*'"
                           f"{'' if front == 'external' else ' -u caddy'} -n 50")
    # From outside, which the server cannot see itself.
    exposed = [address for address in addresses if gateway_answers(address)]
    if exposed:
        receipt["installed"] = True
        raise RuntimeError(
            f"The worker's internal gateway on {exposed[0]}:3081 answers this computer. Its requests need a token, but it must accept only the "
            "server itself and session containers. On the server, WORKER_PEERS must be 172.16.0.0/12, as its service sets it: "
            "systemctl cat ai-workspace-worker; sudo grep WORKER_PEERS /etc/ai-workspace/worker.env\n"
            f"Verify: curl http://{exposed[0]}:3081 must fail, then rerun this command")
    receipt["installed"] = True
    check_outside(host, receipt)
    if front == "external":
        check_proxy(host, receipt)
    finish_setup(host, path, receipt, args)


def record_network(receipt, server):
    net = server["public_net"]
    ipv4 = net["ipv4"]["ip"]
    ipv6 = net["ipv6"]["ip"].split("/")[0] + "1"
    receipt["addresses"] = [ipv4, ipv6]
    if "primary_ip_ids" not in receipt:
        receipt["primary_ip_ids"] = [entry["id"] for entry in (net["ipv4"], net["ipv6"]) if entry.get("id")]


def github_keys(repository):
    if not shutil.which("gh"):
        raise RuntimeError("Install/sign in to gh to remove the installation's GitHub deploy key, or remove it under the "
                           "repository's Settings → Deploy keys and rerun down with --deploy-key-removed")
    result = subprocess.run(["gh", "api", "--paginate", "--slurp", f"repos/{repository}/keys"],
                            capture_output=True, text=True, encoding="utf-8")
    if result.returncode:
        raise RuntimeError(f"Cannot list deploy keys for {repository}; check gh authentication and repository administration access. "
                           "Or remove the key under Settings → Deploy keys and rerun down with --deploy-key-removed")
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


def deploy_key_done(done, repository):
    return "github-key" in done or any(
        step.startswith("github-key:") and same_repository(step.removeprefix("github-key:"), repository)
        for step in done
    )


def discover_deploy_key(connect, path, receipt, done):
    """Reads the server's public key if teardown needs it for an unnamed legacy entry or a manual move to a private repository."""
    entries = deploy_key_entries(receipt)
    unnamed = [entry for entry in entries if not entry["public_key"]]
    current = None
    if receipt.get("repository"):
        try:
            current = github_repository(receipt["repository"])
        except RuntimeError:
            pass
    need_current = bool(
        current
        and not deploy_key_done(done, current)
        and not any(same_repository(e["repository"], current) and e["public_key"] for e in entries)
    )
    if not unnamed and not need_current:
        return
    try:
        key = connect().run("cat /etc/ai-workspace/deploy-key.pub", capture=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return
    if len(key.split()) < 2:
        return
    changed = False
    for entry in unnamed:
        entry["public_key"] = key
        changed = True
    if need_current and not any(same_repository(e["repository"], current) and same_key(e["public_key"], key) for e in entries):
        entries.append({"repository": current, "public_key": key})
        changed = True
    if changed:
        save(path, receipt)


def deploy_key_places(receipt):
    """Every repository the receipt knows, with the keys to look for there: those recorded for it,
    and every key of the server's at the receipt's repository, also when no `up` ran since it changed."""
    entries = deploy_key_entries(receipt)
    keys = []
    for entry in entries:
        if entry["public_key"] and not any(same_key(entry["public_key"], known) for known in keys):
            keys.append(entry["public_key"])
    repositories, current = [], []
    try:
        current = [github_repository(receipt["repository"])] if receipt.get("repository") and keys else []
    except RuntimeError:
        pass  # not at GitHub, so no deploy key of GitHub's there
    for repository in [e["repository"] for e in entries if e["repository"]] + current:
        if not any(same_repository(repository, known) for known in repositories):
            repositories.append(repository)
    return [(repository, keys, [e for e in entries if same_repository(e["repository"], repository) and "id" in e])
            for repository in repositories], [e for e in entries if not e["repository"]]


def take_back_deploy_keys(receipt, cleanup, args):
    """In each repository, deletes the key under the ID the launcher's own call got, and names every other
    place the server's key is found, or that cannot be looked at, also when the server goes."""
    places, unplaced = deploy_key_places(receipt)
    acknowledged, seen = getattr(args, "deploy_key_removed", False), []
    for repository, keys, proofs in places:
        cleanup(f"github-key:{repository}", lambda repository=repository, keys=keys, proofs=proofs:
                take_back_deploy_key(repository, keys, proofs, acknowledged, seen),
                repeat_if_preserved=True)
    for entry in unplaced:
        if not any(same_key(entry["public_key"], key) for key in seen):
            looked = bool(entry["public_key"] and places)
            place = ("a repository this server followed before that the receipt does not name" if looked else
                     f"{receipt.get('repository') or 'the repository'} or another repository this server followed before")
            print(f"[person] The server's deploy key ({fingerprint(entry['public_key'])}) may still have access to {place}, "
                  "and the receipt does not prove that the launcher gave it, so it is left. To take it back, remove it under that "
                  "repository's Settings → Deploy keys.")


def left_key(key, repository, why):
    print(f"[person] The server's deploy key ({fingerprint(key)}) has access to {repository}, and {why}, so it is left. "
          "To take it back, remove it under the repository's Settings → Deploy keys.")


def take_back_deploy_key(repository, keys, proofs, acknowledged, seen):
    """False where a key is left. Adds each key found to seen."""
    if acknowledged:
        print(f"Not looked up, as --deploy-key-removed says that it is gone: the server's deploy key at {repository}")
        return None
    try:
        found = [k for k in github_keys(repository) if any(same_key(k["key"], key) for key in keys)]
    except (RuntimeError, OSError, subprocess.SubprocessError) as error:
        if proofs:
            raise
        print(f"[person] GitHub could not be asked about {repository}, where the server's deploy key "
              f"({', '.join(fingerprint(key) for key in keys)}) may still have access, so it is left there: {error}")
        return False
    left = False
    seen.extend(there["key"] for there in found)
    for there in found:
        if any(proof["id"] == there["id"] and same_key(proof["public_key"], there["key"]) for proof in proofs):
            remove_deploy_key(repository, there["id"])
        else:
            left_key(there["key"], repository, "GitHub did not tell the launcher that it added it there, under this ID")
            left = True
    return False if left else None


def remove_deploy_key(repository, key_id):
    result = subprocess.run(["gh", "api", "--method", "DELETE", f"repos/{repository}/keys/{key_id}"],
                            capture_output=True, text=True, encoding="utf-8")
    if any(k["id"] == key_id for k in github_keys(repository)):
        raise RuntimeError(f"GitHub deploy-key deletion failed (exit {result.returncode}); retry down")


def add_deploy_key(repository, key, app_host):
    """Gives a private repository the server's read-only key: ("added", ID GitHub answered),
    ("exists", None) when GitHub has it already, or ("asked", None) when a person was asked to add it."""
    if shutil.which("gh"):
        result = subprocess.run(["gh", "api", "--method", "POST", f"repos/{repository}/keys", "-f", f"title=AI Workspace {app_host}",
                                 "-f", f"key={key}", "-F", "read_only=true"], capture_output=True, text=True, encoding="utf-8")
        if result.returncode == 0:
            print(f"Added the server's read-only deploy key to {repository}.")
            try:
                key_id = json.loads(result.stdout).get("id")
            except (ValueError, AttributeError):
                key_id = None
            return ("added", key_id) if isinstance(key_id, int) and not isinstance(key_id, bool) else ("lost", None)
        if "key is already in use" in result.stdout + result.stderr:
            return "exists", None
        print("gh could not add the deploy key; check GitHub authentication and repository administration access.", file=sys.stderr)
    print(f"\nAdd this read-only deploy key to {repository} (Settings → Deploy keys):\n\n{key}\n")
    input("Press Enter once it is added… ")
    return "asked", None


def status(args):
    path = receipt_path(args)
    receipt = load_receipt(path) or load_receipt(path.with_suffix(".removed.json"))
    if not receipt:
        raise RuntimeError(f"No receipt at {path}")
    if receipt.get("removed"):
        print(f"{receipt['app_host']}: removed. Receipt: {path.with_suffix('.removed.json')}")
        return
    if receipt.get("kind") == "host":
        return host_status(path, receipt)
    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token: "))
    server = hetzner.server(receipt["server_id"]) if receipt.get("server_id") else None
    print(json.dumps({
        "app": f"https://{receipt['app_host']}", "receipt": str(path),
        "server": server and {"id": server["id"], "status": server["status"],
                              "backups": bool(server.get("backup_window"))},
        "installed": receipt.get("installed", False), "step": receipt.get("step"),
        "last_error": receipt.get("last_error"), "teardown": receipt.get("teardown"),
    }, indent=2))
    public_health(receipt)


def public_health(receipt):
    try:
        with urllib.request.urlopen(f"https://{receipt['app_host']}/api/health", timeout=10) as response:
            print("Health:", json.load(response))
    except (urllib.error.URLError, OSError, ValueError):
        print("Health: unreachable (check DNS, certificates and installed services)")


def recorded_host(receipt):
    """Connects to the receipt's server, and to no other that took over its address."""
    host = ExistingHost(receipt["host"], receipt.get("ssh_identity"))
    if host.connect() != receipt["machine"]:
        raise RuntimeError(f"{receipt['host']} is a different server than the one this was installed on; nothing was changed there")
    return host


def host_status(path, receipt):
    front = receipt.get("front_door")
    try:
        host = recorded_host(receipt)
        front = front_door(host, receipt, argparse.Namespace())[0]  # it may have been switched on the server
        units = (*services(front), "ai-workspace-update.timer")
        states = host.run("systemctl is-active " + " ".join(units) + " || true", capture=True).stdout.split()
        server = dict(zip(units, states))
    except (RuntimeError, OSError, subprocess.SubprocessError) as error:
        server = {"error": str(error)}
    print(json.dumps({
        "app": f"https://{receipt['app_host']}", "receipt": str(path), "host": receipt["host"], "front_door": front, "services": server,
        "installed": receipt.get("installed", False), "stopped": receipt.get("stopped", False), "step": receipt.get("step"),
        "last_error": receipt.get("last_error"), "teardown": receipt.get("teardown"),
    }, indent=2))
    if not receipt.get("stopped"):
        public_health(receipt)


def teardown_steps(path, receipt, go_on=True):
    """Runs each cleanup once and saves after each. A failure is kept in the
    receipt, and stops the rest unless the steps may go on without it."""
    state = receipt.setdefault("teardown", {"done": [], "errors": {}})
    state["errors"] = {}
    save(path, receipt)

    def cleanup(name, action, repeat_if_preserved=False):
        if name in state["done"]:
            return
        try:
            result = action()
            if result is False:
                if not repeat_if_preserved:
                    state["done"].append(name)
                preserved = state.setdefault("preserved", [])
                if name not in preserved:
                    preserved.append(name)
            else:
                state["done"].append(name)
                if name in state.get("preserved", []):
                    state["preserved"].remove(name)
            save(path, receipt)
            print(f"{'Preserved' if result is False else 'Removed or already absent'}: {name}")
        except (RuntimeError, OSError, subprocess.SubprocessError) as error:
            state["errors"][name] = str(error)[:1000]
            save(path, receipt)
            print(f"Remaining {name}: {error}", file=sys.stderr)
            if not go_on:
                raise RuntimeError(f"Not finished: {name}. Nothing after it was done. Rerun the same command to go on from there. "
                                   f"If the server no longer exists, delete {path} yourself") from None
    return state, cleanup


def find_own_records(dns, path, receipt):
    """Includes records whose POST succeeded just before an interrupted receipt write."""
    records = set(receipt.get("dns_record_ids", []))
    for name in (receipt["app_host"], "*." + receipt["preview_host"]):
        for kind in ("A", "AAAA"):
            for record in dns.records(name, kind):
                if record.get("comment") == "AI Workspace " + receipt["installation"]:
                    records.add(record["id"])
    receipt["dns_record_ids"] = sorted(records)
    save(path, receipt)


def archive_receipt(path, receipt):
    receipt["removed"] = True
    receipt["installed"] = False
    save(path, receipt)
    archive = path.with_suffix(".removed.json")
    if archive.exists():
        archive.rename(path.with_suffix(f".removed.{uuid.uuid4().hex}.json"))
    path.replace(archive)
    print(f"Installation removed. Archived receipt: {archive}")


def down_host(args, path, receipt):
    """The server stays. Without --purge, so do its data and configuration."""
    target, purge = receipt["host"], getattr(args, "purge", False)
    if purge:
        print(f"Delete the workbench {receipt['app_host']} from {target}, with its data, sign-ins, configuration and Docker volumes?\n"
              "The server, its other programs and installed packages stay. Make a backup first if you may need the data:\n"
              f"  ssh {target} sudo bash /opt/ai-workspace/current/deploy/backup.sh /root/ai-workspace-backup.tar.gz\n"
              "then copy it and its .sha256 file off the server.")
    else:
        print(f"Stop the workbench {receipt['app_host']} on {target} and remove the DNS records and deploy key this launcher created?\n"
              "Its data and configuration stay on the server; rerunning install resumes it.")
    confirm = getattr(args, "confirm", None)
    if confirm is not None and confirm != target:
        raise RuntimeError(f"Confirm with --confirm {target}")
    if confirm is None and not getattr(args, "yes", False):
        if input(f"{'Delete it and its data' if purge else 'Stop it'}? [y/N] ").strip().lower() not in ("y", "yes"):
            print("Cancelled. Nothing changed.")
            return
    # In this order, each only once the one before is confirmed: what may still
    # run needs its names, and the access to the repository goes last.
    state, cleanup = teardown_steps(path, receipt, go_on=False)
    # What was stopped may have been started since, so the server is asked again.
    state["done"] = [step for step in state["done"] if step != "services"]

    def uninstall():
        host = recorded_host(receipt)
        discover_deploy_key(lambda: host, path, receipt, state["done"])
        script = "/root/ai-workspace-uninstall.sh"
        host.run(f"cat > {script}", stdin=(ROOT / "deploy" / "uninstall.sh").read_text(encoding="utf-8"))
        if host.run(f"bash {script}{' --purge --yes' if purge else ''} && rm -f {script}", check=False).returncode:
            raise RuntimeError(f"The uninstaller on {target} stopped; its last lines above say why")
    cleanup("workbench-and-data" if purge else "services", uninstall)

    if receipt.get("zone_id"):
        def remove_records():
            dns = Cloudflare(secret("CLOUDFLARE_API_TOKEN", "Cloudflare API token: "), receipt["domain"], receipt["installation"])
            if dns.zone != receipt["zone_id"]:
                raise RuntimeError("Cloudflare zone differs from the receipt")
            find_own_records(dns, path, receipt)
            return dns.delete(receipt["dns_record_ids"], set(receipt["addresses"]))
        cleanup("dns-records", remove_records)
    take_back_deploy_keys(receipt, cleanup, args)
    for field in ("dns_record_ids", "dns_records_reused", "zone_id", "deploy_keys", "teardown", "last_error"):
        receipt.pop(field, None)
    if purge:
        return archive_receipt(path, receipt)
    receipt.update({"installed": False, "stopped": True, "step": "Stopped"})
    save(path, receipt)
    print(f"Stopped. Data and configuration are still on {target}. To resume, rerun install; to delete them, rerun down with --purge.")


def down(args):
    path = receipt_path(args)
    with receipt_lock(path):
        receipt = load_receipt(path)
        if not receipt:
            if load_receipt(path.with_suffix(".removed.json")).get("removed"):
                print("This installation has already been removed.")
                return
            raise RuntimeError(f"No receipt at {path}; nothing deleted")
        if receipt.get("kind") == "host":
            return down_host(args, path, receipt)
        if getattr(args, "purge", False):
            raise RuntimeError("--purge is for installations on your own server; down already deletes this Hetzner server with its data")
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
        state, cleanup = teardown_steps(path, receipt)
        done = state["done"]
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
            save(path, receipt)

        cleanup("resource-discovery", discover)
        # A receipt from before may name no key, or an installation may have moved from public to private by hand.
        if receipt.get("addresses") and "server" not in done:
            discover_deploy_key(lambda: Host(receipt["addresses"][0], path.with_suffix(".known_hosts"), receipt.get("ssh_identity")),
                                path, receipt, done)
        take_back_deploy_keys(receipt, cleanup, args)
        # Server removal must not depend on availability of DNS or GitHub.
        if receipt.get("server_id"):
            cleanup("server", lambda: cloud().remove("servers", receipt["server_id"]))
        for ip_id in receipt.get("primary_ip_ids", []):
            cleanup(f"primary-ip:{ip_id}", lambda ip_id=ip_id: cloud().remove("primary_ips", ip_id, receipt.get("server_id")))
        if receipt.get("firewall_id"):
            cleanup("firewall", lambda: cloud().remove("firewalls", receipt["firewall_id"], receipt.get("server_id")))
        if receipt.get("ssh_key_created") and receipt.get("ssh_key_id"):
            cleanup("ssh-key", lambda: cloud().remove("ssh_keys", receipt["ssh_key_id"]))
        if receipt.get("installation") and receipt.get("addresses"):
            cleanup("dns-discovery", lambda: find_own_records(dns(), path, receipt))
        for record_id in receipt.get("dns_record_ids", []):
            cleanup(f"dns:{record_id}", lambda record_id=record_id: dns().delete([record_id], set(receipt.get("addresses", []))))
        if state["errors"]:
            raise RuntimeError(f"Cleanup incomplete: {', '.join(state['errors'])}. Receipt retained at {path}. "
                               f"Retry: python scripts/launch.py down --receipt {shlex.quote(str(path))}")
        archive_receipt(path, receipt)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    launch = commands.add_parser("up", help="create or finish an installation on a new Hetzner server")
    launch.add_argument("--name", default="ai-workspace", help="server name")
    launch.add_argument("--type", default="cx33", help="Hetzner server type (default cx33: 4 vCPU, 8 GB)")
    launch.add_argument("--location", default="fsn1")
    launch.add_argument("--ssh-key", default="~/.ssh/id_ed25519.pub", help="public key for root SSH")
    existing = commands.add_parser("install", help="install on a server you have, or resume there")
    existing.add_argument("--host", help="SSH destination: root@IP, a user with passwordless sudo, or a name from ~/.ssh/config")
    existing.add_argument("--ssh-key", help="private key to use (default: as your SSH configuration says)")
    existing.add_argument("--check", action="store_true", help="only check the server, and change nothing")
    existing.add_argument("--public-ip", action="append", metavar="ADDRESS",
                          help="the server's public address, when --host does not give it; repeat for IPv6")
    existing.add_argument("--no-firewall", action="store_true", help="leave the server's firewall to you: neither judge nor change it")
    existing.add_argument("--no-auto-reboot", action="store_true",
                          help="install security updates without the nightly reboot (recommended where other things run)")
    for command in (launch, existing):
        command.add_argument("--domain", help="Cloudflare zone for the labels of --app and --preview, e.g. example.com")
        command.add_argument("--app", default="work", help="app hostname, or a label below --domain (default work)")
        command.add_argument("--preview", default="preview", help="preview hostname, or a label below --domain (default preview)")
        command.add_argument("--repo", help="repository the host follows (default: this checkout's origin)")
        command.add_argument("--channel", choices=("release", "main"),
                             help="install and follow the latest release tag, or main (default for a new host: release)")
        command.add_argument("--tls", choices=("cloudflare", "on-demand"),
                             help="how the workbench's Caddy obtains certificates: through Cloudflare DNS (default), or per hostname "
                                  "with any DNS provider and no token on the server")
        command.add_argument("--proxy", choices=("caddy", "external"),
                             help="external: no Caddy; a web server of yours on that server leads to the workbench")
        command.add_argument("--manual-updates", action="store_true",
                             help="report updates and install them only with Update now in Settings")
        command.add_argument("--receipt", help="default ~/.config/ai-workspace/<app host>.json")
        command.add_argument("--no-browser", action="store_true")
    show = commands.add_parser("status", help="what the receipt records, the services and public health")
    remove = commands.add_parser("down", help="remove what the receipt records; a server of your own stays")
    for command in (show, remove):
        selector = command.add_mutually_exclusive_group()
        selector.add_argument("--domain")
        selector.add_argument("--receipt")
        command.add_argument("--app", default="work", help="whole hostname, or a label below --domain (default work)")
    confirmation = remove.add_mutually_exclusive_group()
    confirmation.add_argument("--confirm", help="the server ID or --host destination from the receipt (noninteractive confirmation)")
    confirmation.add_argument("--yes", action="store_true", help="confirm without prompting")
    remove.add_argument("--purge", action="store_true", help="on your own server: also delete the workbench's data and everything it added")
    remove.add_argument("--deploy-key-removed", action="store_true", help="acknowledge manual deletion of this host's GitHub deploy key")
    args = parser.parse_args()
    try:
        {"up": up, "install": install, "status": status, "down": down}[args.command](args)
    except KeyboardInterrupt:
        print("Interrupted. Rerun the same command to continue.", file=sys.stderr)
        return 130
    except (RuntimeError, OSError, subprocess.CalledProcessError, KeyError, ValueError, EOFError) as error:
        print(f"Stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
