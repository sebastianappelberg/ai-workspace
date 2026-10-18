#!/usr/bin/env python3
"""Launch the AI Workspace on a new Hetzner Cloud server with Cloudflare DNS.

Runs on your machine, never on the server: the cloud token stays here. Each
step can be re-run; a receipt records what was created so `down` removes
exactly that. The server receives only the zone-scoped DNS token Caddy needs
to renew the wildcard certificate, and nothing secret goes into cloud-init.

  python3 scripts/launch.py up --domain example.com
  python3 scripts/launch.py status --receipt PATH
  python3 scripts/launch.py down --receipt PATH --confirm SERVER_ID

HCLOUD_TOKEN (read & write) and CLOUDFLARE_API_TOKEN (Zone → Zone → Read and
Zone → DNS → Edit, for the domain's zone only) are read from the environment
or asked for.
"""
import argparse
import getpass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import webbrowser

LABEL = {"application": "ai-workspace"}
ROOT = Path(__file__).resolve().parent.parent


def secret(name, prompt):
    value = os.environ.get(name) or getpass.getpass(prompt)
    if not value.strip():
        raise RuntimeError(f"{name} is required")
    return value.strip()


def request(method, url, token, data=None, missing_ok=False):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(url, method=method, data=body, headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        "User-Agent": "ai-workspace-launch",
    })
    try:
        with urllib.request.urlopen(req, timeout=45) as response:
            content = response.read()
            return json.loads(content) if content else {}
    except urllib.error.HTTPError as error:
        if missing_ok and error.code == 404:
            return None
        detail = error.read().decode(errors="replace")[:300]
        raise RuntimeError(f"{method} {url.split('?')[0]}: HTTP {error.code} {detail}") from None


class Hetzner:
    """The machine: a server behind a cloud firewall, with automatic backups."""

    def __init__(self, token):
        self.token = token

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
            return found[0]["id"], False
        created = self.api("POST", "/ssh_keys", {
            "name": f"ai-workspace-{fingerprint.replace(':', '')[:12]}",
            "public_key": public_key, "labels": LABEL,
        })
        return created["ssh_key"]["id"], True

    def firewall(self, name):
        rules = [{"direction": "in", "protocol": "tcp", "port": port, "source_ips": ["0.0.0.0/0", "::/0"]}
                 for port in ("22", "80", "443")]
        rules.append({"direction": "in", "protocol": "icmp", "source_ips": ["0.0.0.0/0", "::/0"]})
        return self.api("POST", "/firewalls", {"name": name, "rules": rules, "labels": LABEL})["firewall"]["id"]

    def create_server(self, name, server_type, location, ssh_key, firewall):
        """Returns the new server's ID at once, so it is recorded before anything can fail."""
        result = self.api("POST", "/servers", {
            "name": name, "server_type": server_type, "location": location, "image": "ubuntu-24.04",
            "ssh_keys": [ssh_key], "firewalls": [{"firewall": firewall}], "labels": LABEL,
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

    def delete(self, receipt):
        if receipt.get("server_id") and self.server(receipt["server_id"]):
            result = self.api("DELETE", f"/servers/{receipt['server_id']}")
            if result.get("action"):
                self.wait(result["action"])
        if receipt.get("firewall_id") and self.api("GET", f"/firewalls/{receipt['firewall_id']}", missing_ok=True):
            for _ in range(30):
                try:
                    self.api("DELETE", f"/firewalls/{receipt['firewall_id']}")
                    break
                except RuntimeError:
                    time.sleep(2)  # Still detaching from the deleted server.
        if receipt.get("ssh_key_created") and receipt.get("ssh_key_id"):
            self.api("DELETE", f"/ssh_keys/{receipt['ssh_key_id']}", missing_ok=True)


class Cloudflare:
    """DNS: the app host and the wildcard below the preview host, unproxied."""

    def __init__(self, token, domain):
        self.token = token
        zones = self.api("GET", f"/zones?name={domain}")["result"]
        if not zones:
            raise RuntimeError(f"The Cloudflare token cannot see a zone named {domain}")
        self.zone = zones[0]["id"]

    def api(self, method, path, data=None):
        return request(method, "https://api.cloudflare.com/client/v4" + path, self.token, data)

    def records(self, name, kind):
        return self.api("GET", f"/zones/{self.zone}/dns_records?type={kind}&name={name}")["result"]

    def upsert(self, name, kind, content, created):
        """Returns the record's ID and whether this installation created it.

        A record this installation created follows its address; an existing
        one is reused only when it already points here, and is never owned.
        """
        record = {"type": kind, "name": name, "content": content, "ttl": 60, "proxied": False,
                  "comment": "AI Workspace (scripts/launch.py)"}
        existing = self.records(name, kind)
        for found in existing:
            if found["id"] in created:
                self.api("PUT", f"/zones/{self.zone}/dns_records/{found['id']}", record)
                return found["id"], True
        for found in existing:
            if found["content"] != content:
                raise RuntimeError(f"{kind} {name} already points to {found['content']}; remove it or choose other hostnames")
            return found["id"], False
        return self.api("POST", f"/zones/{self.zone}/dns_records", record)["result"]["id"], True

    def delete(self, record_ids, addresses):
        for record_id in record_ids:
            try:
                found = self.api("GET", f"/zones/{self.zone}/dns_records/{record_id}")["result"]
            except RuntimeError:
                continue
            # Only records still pointing at this installation are removed.
            if found["content"] in addresses:
                self.api("DELETE", f"/zones/{self.zone}/dns_records/{record_id}")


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
    with os.fdopen(descriptor, "w") as output:
        json.dump(receipt, output, indent=2)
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
        return subprocess.run([*self.base, self.target, command], input=stdin, text=True,
                              capture_output=capture, check=check)

    def wait(self):
        for _ in range(60):
            if self.run("true", capture=True, check=False).returncode == 0:
                return
            time.sleep(5)
        raise RuntimeError("The server did not accept SSH within five minutes")


def up(args):
    domain = args.domain.lower().strip(".")
    app_host = f"{args.app}.{domain}"
    preview_host = f"{args.preview}.{domain}"
    receipt_path = Path(args.receipt or Path.home() / ".config" / "ai-workspace" / f"{app_host}.json")
    receipt = json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
    if receipt and receipt.get("app_host") != app_host:
        raise RuntimeError(f"{receipt_path} belongs to {receipt.get('app_host')}")
    public_key_path = Path(args.ssh_key).expanduser()
    public_key = public_key_path.read_text().strip()
    identity = str(public_key_path.with_suffix("")) if public_key_path.suffix == ".pub" else None
    remote = args.repo or subprocess.run(["git", "-C", str(ROOT), "remote", "get-url", "origin"],
                                         check=True, capture_output=True, text=True).stdout.strip()
    repository = github_repository(remote)
    public = public_repository(repository)
    clone = f"https://github.com/{repository}" if public else f"git@github.com:{repository}.git"

    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token (read & write): "))
    dns_token = secret("CLOUDFLARE_API_TOKEN",
                       f"Cloudflare API token (Zone Read and DNS Edit for {domain} only): ")
    cloudflare = Cloudflare(dns_token, domain)
    receipt.update({"app_host": app_host, "preview_host": preview_host, "domain": domain,
                    "zone_id": cloudflare.zone, "repository": clone})
    save(receipt_path, receipt)

    if "ssh_key_id" not in receipt:
        receipt["ssh_key_id"], receipt["ssh_key_created"] = hetzner.ssh_key(public_key)
        save(receipt_path, receipt)
    if "firewall_id" not in receipt:
        receipt["firewall_id"] = hetzner.firewall(f"{args.name}-firewall")
        save(receipt_path, receipt)
    if "server_id" not in receipt:
        print(f"Creating {args.type} server {args.name} in {args.location}…")
        receipt["server_id"] = hetzner.create_server(args.name, args.type, args.location,
                                                     receipt["ssh_key_id"], receipt["firewall_id"])
        save(receipt_path, receipt)
    server = hetzner.wait_running(receipt["server_id"])
    if not receipt.get("backups_enabled"):
        if not server.get("backup_window"):
            hetzner.enable_backup(receipt["server_id"])
        receipt["backups_enabled"] = True
        save(receipt_path, receipt)
    ipv4 = server["public_net"]["ipv4"]["ip"]
    ipv6 = server["public_net"]["ipv6"]["ip"].split("/")[0] + "1"
    receipt["addresses"] = [ipv4, ipv6]

    # Only records this installation created are recorded for removal; ones
    # that already pointed here are reused and left alone by `down`.
    created = set(receipt.get("dns_record_ids", []))
    reused = set(receipt.get("dns_records_reused", []))
    for name in (app_host, f"*.{preview_host}"):
        for kind, address in (("A", ipv4), ("AAAA", ipv6)):
            record_id, ours = cloudflare.upsert(name, kind, address, created)
            (created if ours else reused).add(record_id)
            receipt["dns_record_ids"] = sorted(created)
            receipt["dns_records_reused"] = sorted(reused - created)
            save(receipt_path, receipt)

    host = Host(ipv4, receipt_path.with_suffix(".known_hosts"), identity)
    print(f"Waiting for SSH on {ipv4}…")
    host.wait()
    if not public:
        key = host.run("install -d -m 0700 /etc/ai-workspace && "
                       "{ test -f /etc/ai-workspace/deploy-key || ssh-keygen -q -t ed25519 -N '' "
                       "-C ai-workspace -f /etc/ai-workspace/deploy-key; } && cat /etc/ai-workspace/deploy-key.pub",
                       capture=True).stdout.strip()
        if not receipt.get("deploy_key_added"):
            add_deploy_key(repository, key, app_host)
            receipt["deploy_key_added"] = True
            save(receipt_path, receipt)
    # The installer reads the DNS token from its input, never a command line.
    host.run("cat > /root/ai-workspace-install.sh", stdin=(ROOT / "deploy" / "install.sh").read_text())
    print("Installing the workspace; the first install takes about ten minutes…")
    host.run(f"read -r CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN && "
             f"bash /root/ai-workspace-install.sh --app {app_host} --preview {preview_host} --repo {clone}",
             stdin=dns_token + "\n")
    receipt["installed"] = True
    save(receipt_path, receipt)
    code = host.run("cat /var/lib/ai-workspace/workbench/setup-code 2>/dev/null || true", capture=True).stdout.strip()
    url = f"https://{app_host}/setup" + (f"#code={code}" if code else "")
    print(f"\nReceipt: {receipt_path}\nFinish setup in your browser: {url}")
    if code and not args.no_browser:
        webbrowser.open(url)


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
        print(f"gh could not add the deploy key: {result.stderr.strip()}", file=sys.stderr)
    print(f"\nAdd this read-only deploy key to {repository} (Settings → Deploy keys):\n\n{key}\n")
    input("Press Enter once it is added… ")


def status(args):
    receipt = json.loads(Path(args.receipt).read_text())
    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token: "))
    server = hetzner.server(receipt["server_id"]) if receipt.get("server_id") else None
    print(json.dumps({
        "app": f"https://{receipt['app_host']}",
        "server": server and {"id": server["id"], "status": server["status"],
                              "backups": bool(server.get("backup_window"))},
        "installed": receipt.get("installed", False),
    }, indent=2))
    try:
        with urllib.request.urlopen(f"https://{receipt['app_host']}/api/health", timeout=10) as response:
            print("Health:", json.load(response))
    except (urllib.error.URLError, OSError) as error:
        print(f"Health: unreachable ({error})")


def down(args):
    receipt = json.loads(Path(args.receipt).read_text())
    if str(args.confirm) != str(receipt.get("server_id")):
        raise RuntimeError(f"Confirm with --confirm {receipt.get('server_id')}: this deletes the server, "
                           "its disk and its provider backups")
    hetzner = Hetzner(secret("HCLOUD_TOKEN", "Hetzner Cloud API token: "))
    cloudflare = Cloudflare(secret("CLOUDFLARE_API_TOKEN", "Cloudflare API token: "), receipt["domain"])
    cloudflare.delete(receipt.get("dns_record_ids", []), set(receipt.get("addresses", [])))
    hetzner.delete(receipt)
    Path(args.receipt).rename(Path(args.receipt).with_suffix(".removed.json"))
    print(f"Removed server {receipt['server_id']}, its firewall and DNS records.")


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
    launch.add_argument("--receipt", help="default ~/.config/ai-workspace/<app host>.json")
    launch.add_argument("--no-browser", action="store_true")
    show = commands.add_parser("status")
    show.add_argument("--receipt", required=True)
    remove = commands.add_parser("down", help="delete exactly what the receipt records")
    remove.add_argument("--receipt", required=True)
    remove.add_argument("--confirm", required=True, help="the server ID from the receipt")
    args = parser.parse_args()
    try:
        {"up": up, "status": status, "down": down}[args.command](args)
    except (RuntimeError, OSError, subprocess.CalledProcessError, KeyError, ValueError) as error:
        print(f"Stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
