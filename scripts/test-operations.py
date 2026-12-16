#!/usr/bin/env python3
"""Local-only checks: no cloud requests, SSH, Docker, or service mutations."""
import re
import concurrent.futures
import contextlib
import errno
import hashlib
import importlib.util
import io
import itertools
import json
import os
from pathlib import Path
import subprocess
import shutil
import shlex
import socket
import sys
import tempfile
import threading
import unittest
import urllib.error
from types import SimpleNamespace
import unittest.mock
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("lifecycle", Path(__file__).with_name("hetzner-lifecycle.py"))
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.receipt = str(Path(self.temp.name) / "receipt.json")
        Path(self.receipt).write_text(json.dumps({"server_id": 12, "snapshot_id": 34, "primary_ip_ids": [56]}))
        self.args = SimpleNamespace(receipt=self.receipt, restoration_tested=True, confirm="DELETE:12:SNAPSHOT:34")

    def test_confirmation_precedes_cloud_mutation(self):
        self.args.confirm = "yes"
        with patch.object(lifecycle, "api") as api:
            with self.assertRaises(RuntimeError):
                lifecycle.down(self.args)
            api.assert_not_called()

    def test_unfinished_snapshot_never_deletes_server(self):
        with patch.object(lifecycle, "api", return_value={"image": {"status": "creating", "type": "snapshot"}}) as api:
            with self.assertRaises(RuntimeError):
                lifecycle.down(self.args)
            self.assertEqual([call.args[0] for call in api.call_args_list], ["GET"])

    def test_running_server_never_deleted(self):
        with patch.object(lifecycle, "api", side_effect=[
            {"image": {"status": "available", "type": "snapshot", "created_from": {"id": 12}}},
            {"server": {"status": "running"}},
        ]) as api:
            with self.assertRaises(RuntimeError):
                lifecycle.down(self.args)
            self.assertTrue(all(call.args[0] == "GET" for call in api.call_args_list))

    def test_only_recorded_unassigned_ip_is_deleted(self):
        with patch.object(lifecycle, "api", side_effect=[
            {"image": {"status": "available", "type": "snapshot", "created_from": {"id": 12}}},
            {"server": {"status": "off"}}, {},
            {"primary_ip": {"assignee_id": None}}, {},
        ]) as api, contextlib.redirect_stdout(io.StringIO()):
            lifecycle.down(self.args)
            deletes = [call.args[1] for call in api.call_args_list if call.args[0] == "DELETE"]
            self.assertEqual(deletes, ["/servers/12", "/primary_ips/56"])


launch_spec = importlib.util.spec_from_file_location("launch", Path(__file__).with_name("launch.py"))
launch = importlib.util.module_from_spec(launch_spec)
launch_spec.loader.exec_module(launch)


# What deploy/install.sh asks a host before it installs, answered by one with
# nothing in the way. The checks themselves are PreflightTests' business.
READY_HOST = """
dpkg() { echo amd64; }
dpkg-query() { printf 'installed %s\\n' ca-certificates curl git openssh-client python3 sqlite3 xz-utils unattended-upgrades docker.io ufw; }
nproc() { echo 4; }
df() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/sda 1 1 99999999 1%% /\\n'; }
awk() { case "$*" in *MemTotal*) echo 8000000 ;; *) command awk "$@" ;; esac; }
ss() { :; }
docker_unit() { [[ $* != show*docker.service ]] || printf 'LoadState=loaded\\nActiveState=active\\n'; }
systemctl() { docker_unit "$@"; }
pgrep() { echo '7 /usr/bin/dockerd --default-address-pool base=172.20.0.0/14,size=24'; }
ip() { echo '2: eth0 inet 203.0.113.5/24 scope global eth0'; }
getent() { case "$1 $2" in ahostsv4*) echo '203.0.113.5 STREAM' ;; 'group docker') echo docker:x:999: ;; *) return 2 ;; esac; }
dockerd() { :; }
docker() { case "$*" in version*) echo 28.5.2 ;; info*Pools*) echo '172.20.0.0/14 ' ;; info*RootDir*) echo /var/lib/docker ;; image\ ls*) echo agent-image ;; esac; }
ufw() { case "$*" in 'show added') printf 'ufw allow %s\\n' 80/tcp 443/tcp 'from 172.16.0.0/12 to any port 3081 proto tcp' ;; status*) echo 'Status: active' ;; esac; }
"""


class FakeCloudflare(launch.Cloudflare):
    """Cloudflare's DNS API over a dictionary of records."""

    def __init__(self, records=None):
        self.zone, self.zone_name = "zone", "example.com"
        self.installation = None
        self.records_by_id = dict(records or {})
        self.calls = []

    def api(self, method, path, data=None, missing_ok=False):
        self.calls.append((method, path))
        record_id = path.rsplit("/", 1)[-1]
        if method == "GET" and "?type=" in path:
            kind = path.split("type=")[1].split("&")[0]
            name = path.split("name=")[1]
            return {"result": [dict(r, id=i) for i, r in self.records_by_id.items()
                               if r["type"] == kind and r["name"] == name]}
        if method == "GET":
            if record_id not in self.records_by_id:
                if missing_ok:
                    return None
                raise launch.ApiError(method, path, 404)
            return {"result": dict(self.records_by_id[record_id], id=record_id)}
        if method == "POST":
            new_id = f"r{len(self.records_by_id) + 1}"
            self.records_by_id[new_id] = data
            return {"result": {"id": new_id}}
        if method == "PUT":
            self.records_by_id[record_id] = data
            return {"result": {"id": record_id}}
        if method == "DELETE":
            del self.records_by_id[record_id]
            return {}
        raise AssertionError(method)


class LaunchTests(unittest.TestCase):
    def test_repositories_from_any_github_remote(self):
        for remote in ("https://github.com/owner/repo", "https://github.com/owner/repo.git",
                       "git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo"):
            self.assertEqual(launch.github_repository(remote), "owner/repo")
        with self.assertRaises(RuntimeError):
            launch.github_repository("https://gitlab.com/owner/repo")

    def test_dns_records_are_created_reused_and_never_taken_over(self):
        cloudflare = FakeCloudflare({"other": {"type": "A", "name": "work.example.com", "content": "198.51.100.9"}})
        with self.assertRaisesRegex(RuntimeError, "already points"):
            cloudflare.upsert("work.example.com", "A", "203.0.113.5", set())
        self.assertFalse(any(method != "GET" for method, _ in cloudflare.calls))
        # A record from an earlier run of this installation follows the new address.
        self.assertEqual(cloudflare.upsert("work.example.com", "A", "203.0.113.5", {"other"}), ("other", True))
        self.assertEqual(cloudflare.records_by_id["other"]["content"], "203.0.113.5")
        self.assertFalse(cloudflare.records_by_id["other"]["proxied"])
        created = cloudflare.upsert("*.preview.example.com", "A", "203.0.113.5", set())
        self.assertEqual(cloudflare.upsert("*.preview.example.com", "A", "203.0.113.5", set()), (created[0], False))

    def test_a_record_that_appears_meanwhile_is_never_overwritten(self):
        """Every decision is made on one answer, which the next one may contradict."""
        for created in (set(), {"ours"}):
            for appears_after in range(1, 5):
                cloudflare = FakeCloudflare()
                if created:
                    cloudflare.records_by_id["ours"] = {"type": "A", "name": "work.example.com", "content": "203.0.113.4"}
                real, theirs = cloudflare.api, {"type": "A", "name": "work.example.com", "content": "198.51.100.9"}
                answers = []

                def api(method, path, data=None, missing_ok=False):
                    answer = real(method, path, data, missing_ok)
                    answers.append(method)
                    if len(answers) == appears_after:
                        cloudflare.records_by_id["theirs"] = theirs
                    return answer
                with self.subTest(created=created, appears_after=appears_after), patch.object(cloudflare, "api", api):
                    record_id, ours = cloudflare.upsert("work.example.com", "A", "203.0.113.5", created)
                    self.assertNotEqual(record_id, "theirs")
                    self.assertTrue(ours)
                    self.assertEqual(cloudflare.records_by_id.get("theirs", theirs), theirs)
                    # Found next time, it stops the launcher.
                    cloudflare.records_by_id["theirs"] = theirs
                    with self.assertRaisesRegex(RuntimeError, "already points to 198.51.100.9"):
                        cloudflare.upsert("work.example.com", "A", "203.0.113.5", {record_id})
                    self.assertEqual(cloudflare.records_by_id["theirs"], theirs)

    def test_only_records_still_pointing_here_are_removed(self):
        cloudflare = FakeCloudflare({
            "mine": {"type": "A", "name": "work.example.com", "content": "203.0.113.5"},
            "moved": {"type": "A", "name": "*.preview.example.com", "content": "198.51.100.9"},
        })
        cloudflare.delete(["mine", "moved", "gone"], {"203.0.113.5"})
        self.assertEqual(list(cloudflare.records_by_id), ["moved"])

    def test_down_needs_the_server_id_before_any_cloud_request(self):
        with tempfile.TemporaryDirectory() as temp:
            receipt = Path(temp) / "receipt.json"
            receipt.write_text(json.dumps({"server_id": 12, "domain": "example.com", "app_host": "work.example.com"}))
            with patch.object(launch, "request") as request, patch.object(launch, "secret") as secret:
                with self.assertRaisesRegex(RuntimeError, "--confirm 12"):
                    launch.down(SimpleNamespace(receipt=str(receipt), confirm="yes"))
                request.assert_not_called()
                secret.assert_not_called()

    def test_up_records_each_resource_and_keeps_the_dns_token_off_command_lines(self):
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp) / "id_ed25519.pub"
            key.write_text("ssh-ed25519 AAAAfixture owner@laptop")
            key.with_suffix("").write_text("private fixture")
            receipt_path = Path(temp) / "receipt.json"
            hetzner = unittest.mock.MagicMock()
            hetzner.ssh_key.return_value = (7, True)
            hetzner.firewall.return_value = 8
            hetzner.create_server.return_value = 9
            hetzner.find.return_value = None
            hetzner.wait_running.return_value = {"id": 9, "public_net": {
                "ipv4": {"ip": "203.0.113.5"}, "ipv6": {"ip": "2001:db8::/64"}}}
            cloudflare = FakeCloudflare()
            commands = []

            class FakeHost:
                def __init__(self, address, known_hosts, identity):
                    self.identity = identity

                def wait(self):
                    pass

                def run(self, command, stdin=None, capture=False, check=True):
                    commands.append((command, stdin))
                    return SimpleNamespace(stdout="ABCD-EFGH\n" if "setup-code" in command else "", returncode=0)

            args = SimpleNamespace(domain="Example.com", app="work", preview="preview", name="ai-workspace",
                                   type="cx33", location="fsn1", ssh_key=str(key), repo="https://github.com/owner/repo",
                                   receipt=str(receipt_path), no_browser=True)
            tokens = {"HCLOUD_TOKEN": "hcloud-fixture", "CLOUDFLARE_API_TOKEN": "dns-fixture"}
            with patch.object(launch, "Hetzner", return_value=hetzner), \
                    patch.object(launch, "Cloudflare", return_value=cloudflare), \
                    patch.object(launch, "Host", FakeHost), \
                    patch.object(launch, "public_repository", return_value=True), \
                    patch.dict(os.environ, tokens), contextlib.redirect_stdout(io.StringIO()) as output:
                launch.up(args)
                launch.up(args)
            receipt = json.loads(receipt_path.read_text())
            self.assertEqual(os.stat(receipt_path).st_mode & 0o777, 0o600)
            self.assertEqual((receipt["server_id"], receipt["firewall_id"], receipt["ssh_key_id"]), (9, 8, 7))
            self.assertEqual(receipt["addresses"], ["203.0.113.5", "2001:db8::1"])
            # A second run creates no second server, firewall or record.
            self.assertEqual(hetzner.create_server.call_count, 1)
            self.assertEqual(hetzner.firewall.call_count, 1)
            self.assertEqual(sorted((r["type"], r["name"]) for r in cloudflare.records_by_id.values()), [
                ("A", "*.preview.example.com"), ("A", "work.example.com"),
                ("AAAA", "*.preview.example.com"), ("AAAA", "work.example.com")])
            self.assertEqual(len(receipt["dns_record_ids"]), 4)
            for command, _ in commands:
                self.assertNotIn("dns-fixture", command)
                self.assertNotIn("hcloud-fixture", command)
            self.assertIn(("read -r CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN && bash /root/ai-workspace-install.sh"
                           " --app work.example.com --preview preview.example.com --repo https://github.com/owner/repo --skip-dns-check",
                           "dns-fixture\n"), commands)
            self.assertNotIn("hcloud-fixture", json.dumps(receipt))
            self.assertIn("https://work.example.com/setup#code=ABCD-EFGH", output.getvalue())

class ResilientLaunchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / "work.example.com.json"
        self.key = self.root / "id_rsa.pub"
        self.key.write_text("ssh-rsa AAAAfixture owner")
        self.key.with_suffix("").write_text("fixture private key")
        self.args = SimpleNamespace(domain="example.com", app="work", preview="preview", name="workspace",
                                    type="cx33", location="fsn1", ssh_key=str(self.key),
                                    repo="https://github.com/owner/repo", receipt=str(self.path), no_browser=True)
        self.server = {"id": 9, "status": "running", "backup_window": "daily", "public_net": {
            "ipv4": {"ip": "203.0.113.5", "id": 101}, "ipv6": {"ip": "2001:db8::/64", "id": 102}}}
        self.cloud = unittest.mock.MagicMock()
        self.cloud.find.return_value = None
        self.cloud.ssh_key.return_value = (7, False)
        self.cloud.firewall.return_value = 8
        self.cloud.create_server.return_value = 9
        self.cloud.wait_running.return_value = self.server
        self.cloud.server.return_value = self.server
        self.dns = FakeCloudflare()
        self.host = unittest.mock.MagicMock()
        self.host.run.return_value = SimpleNamespace(stdout="", stderr="", returncode=0)

    def patch_launch(self):
        stack = contextlib.ExitStack()
        stack.enter_context(patch.object(launch, "Hetzner", return_value=self.cloud))
        stack.enter_context(patch.object(launch, "Cloudflare", return_value=self.dns))
        stack.enter_context(patch.object(launch, "Host", return_value=self.host))
        stack.enter_context(patch.object(launch, "public_repository", return_value=True))
        stack.enter_context(patch.object(launch, "secret", return_value="fixture-secret"))
        stack.enter_context(patch.object(launch.time, "sleep"))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        return stack

    def legacy(self, **extra):
        receipt = {"app_host": "work.example.com", "preview_host": "preview.example.com", "domain": "example.com",
                   "repository": "https://github.com/owner/repo", "zone_id": "zone", "server_id": 9,
                   "firewall_id": 8, "ssh_key_id": 7, "ssh_key_created": False,
                   "dns_record_ids": ["mine"], "addresses": ["203.0.113.5", "2001:db8::1"]}
        receipt.update(extra)
        launch.save(self.path, receipt)
        self.dns.records_by_id["mine"] = {"type": "A", "name": "work.example.com", "content": "203.0.113.5"}
        return receipt

    def down_args(self, **extra):
        args = dict(receipt=str(self.path), confirm=None, yes=True, deploy_key_removed=False)
        args.update(extra)
        return SimpleNamespace(**args)

    def test_binary_ssh_input_and_explicit_output_decoding(self):
        host = launch.Host("203.0.113.5", self.root / "known_hosts", None)
        for source, expected in [("set -euo pipefail\r\n", b"set -euo pipefail\n"),
                                 ("token\n", b"token\n"), (b"binary\r\n", b"binary\r\n")]:
            result = subprocess.CompletedProcess([], 0, "héllo".encode(), b"bad\xff")
            with patch.object(launch.subprocess, "run", return_value=result) as run:
                output = host.run("command", stdin=source, capture=True)
            self.assertEqual(run.call_args.kwargs["input"], expected)
            self.assertNotIn("text", run.call_args.kwargs)
            self.assertEqual(output.stdout, "héllo")
            self.assertEqual(output.stderr, "bad\ufffd")
            self.assertNotIn("token", " ".join(run.call_args.args[0]))
        with patch.object(launch.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
            host.run("install", stdin="script\n")
        self.assertFalse(run.call_args.kwargs["capture_output"])

    def test_real_child_receives_lf_only_without_platform_text_translation(self):
        # Runs on Windows too: a real binary pipe, rather than a mock that hides conversion.
        real_run = subprocess.run
        host = launch.Host("unused", self.root / "known_hosts", None)
        def child(_args, **kwargs):
            return real_run([sys.executable, "-c", "import sys; data=sys.stdin.buffer.read(); "
                             "assert b'\\r' not in data; sys.stdout.buffer.write(data)"], **kwargs)
        with patch.object(launch.subprocess, "run", side_effect=child):
            result = host.run("ignored", stdin="set -euo pipefail\r\ntoken\n", capture=True)
        self.assertEqual(result.stdout, "set -euo pipefail\ntoken\n")

    def test_failed_install_then_same_up_reuses_resources(self):
        failed = False
        def run(command, **kwargs):
            nonlocal failed
            if command.startswith("read -r") and not failed:
                failed = True
                raise subprocess.CalledProcessError(2, ["ssh", "install"])
            return SimpleNamespace(stdout="", returncode=0)
        self.host.run.side_effect = run
        with self.patch_launch():
            with self.assertRaises(subprocess.CalledProcessError):
                launch.up(self.args)
            receipt = launch.load_receipt(self.path)
            self.assertEqual(receipt["server_id"], 9)
            self.assertFalse(receipt.get("installed", False))
            self.assertEqual(receipt["step"], "Installing workspace")
            launch.up(self.args)
        self.assertTrue(launch.load_receipt(self.path)["installed"])
        self.cloud.create_server.assert_called_once()
        self.cloud.firewall.assert_called_once()
        self.assertEqual(len(self.dns.records_by_id), 4)
        uploads = [call for call in self.host.run.call_args_list if call.args[0].startswith("cat >")]
        self.assertEqual(len(uploads), 2)
        self.assertNotIn("fixture-secret", self.path.read_text())

    def test_health_failure_is_not_installed(self):
        def run(command, **kwargs):
            if "systemctl is-active" in command:
                raise subprocess.CalledProcessError(3, ["ssh", "health"])
            return SimpleNamespace(stdout="", returncode=0)
        self.host.run.side_effect = run
        with self.patch_launch(), self.assertRaises(subprocess.CalledProcessError):
            launch.up(self.args)
        receipt = launch.load_receipt(self.path)
        self.assertFalse(receipt.get("installed", False))
        self.assertEqual(receipt["step"], "Checking installed services")

    def test_legacy_receipt_is_upgraded_and_reused(self):
        self.legacy()
        with self.patch_launch():
            launch.up(self.args)
        self.cloud.create_server.assert_not_called()
        self.cloud.firewall.assert_not_called()
        receipt = launch.load_receipt(self.path)
        self.assertEqual(receipt["version"], 2)
        self.assertEqual(receipt["primary_ip_ids"], [101, 102])

    def test_changed_repository_rejected_before_cloud_calls(self):
        self.legacy(repository="git@github.com:another/repo.git")
        with self.patch_launch(), self.assertRaisesRegex(RuntimeError, "different GitHub") as refused:
            launch.up(self.args)
        # It says how to go on either way, with commands to run as they are.
        message = str(refused.exception)
        self.assertIn("--repo git@github.com:another/repo.git", message)
        self.assertIn("ssh root@203.0.113.5 'bash /opt/ai-workspace/current/deploy/install.sh --app work.example.com"
                      " --preview preview.example.com --repo https://github.com/owner/repo'", message)
        self.assertIn(f'"repository" to "https://github.com/owner/repo" in {self.path}', message)
        self.cloud.create_server.assert_not_called()
        self.cloud.server.assert_not_called()

    def test_update_options_reach_the_installer_only_when_given(self):
        def installs():
            return [call.args[0].split("&& ")[-1] for call in self.host.run.call_args_list
                    if call.args[0].startswith("read -r")]
        plain = ("bash /root/ai-workspace-install.sh --app work.example.com --preview preview.example.com"
                 " --repo https://github.com/owner/repo")
        with self.patch_launch():
            self.args.channel, self.args.manual_updates = "main", True
            launch.up(self.args)
            # Repeating it without them must not change an existing host.
            self.args.channel, self.args.manual_updates = None, False
            launch.up(self.args)
        self.assertEqual(installs(), [plain + " --channel main --manual-updates --skip-dns-check", plain + " --skip-dns-check"])
        self.assertEqual(launch.install_command("a.example.com", "b.example.com", "x y", SimpleNamespace()),
                         "bash /root/ai-workspace-install.sh --app a.example.com --preview b.example.com --repo 'x y'")

    def test_invalid_domain_rejected_before_remote_execution(self):
        self.args.domain = "example.com;echo injected"
        with self.patch_launch(), self.assertRaisesRegex(RuntimeError, "DNS hostname"):
            launch.up(self.args)
        self.host.run.assert_not_called()

    def test_pending_create_recovers_and_does_not_repeat_post(self):
        receipt = {"pending": ["server_id"]}
        create = unittest.mock.Mock()
        launch.ensure_resource(self.path, receipt, "server_id", lambda: 9, create)
        self.assertEqual(receipt["server_id"], 9)
        self.assertEqual(receipt["pending"], [])
        create.assert_not_called()

    def test_unknown_create_never_blindly_retries(self):
        receipt = {"pending": []}
        create = unittest.mock.Mock(side_effect=RuntimeError("network response lost"))
        with self.assertRaises(RuntimeError):
            launch.ensure_resource(self.path, receipt, "server_id", lambda: None, create)
        with patch.object(launch.time, "sleep"), self.assertRaisesRegex(RuntimeError, "uncertain"):
            launch.ensure_resource(self.path, receipt, "server_id", lambda: None, create)
        create.assert_called_once()
        self.assertEqual(launch.load_receipt(self.path)["pending"], ["server_id"])

    def test_receipt_lock_releases_after_failure(self):
        source = ("import importlib.util, sys; "
                  "spec=importlib.util.spec_from_file_location('launch',sys.argv[1]); "
                  "launch=importlib.util.module_from_spec(spec); spec.loader.exec_module(launch); "
                  "\ntry:\n with launch.receipt_lock(launch.Path(sys.argv[2])): pass\n"
                  "except RuntimeError: sys.exit(23)\n")
        with launch.receipt_lock(self.path):
            result = subprocess.run([sys.executable, "-c", source, str(Path(launch.__file__).resolve()), str(self.path)],
                                    capture_output=True)
            self.assertEqual(result.returncode, 23, result.stderr.decode(errors="replace"))
        with launch.receipt_lock(self.path):
            pass

    def test_domain_selection_and_old_explicit_receipt(self):
        with patch.object(launch.Path, "home", return_value=self.root):
            path = launch.receipt_path(SimpleNamespace(domain="example.com", app="work", receipt=None))
        self.assertEqual(path, self.root / ".config/ai-workspace/work.example.com.json")
        self.assertEqual(launch.receipt_path(self.args), self.path)

    def test_cancel_precedes_any_cloud_or_secret_call(self):
        self.legacy()
        with patch.object(launch, "secret") as secret, patch("builtins.input", return_value="no"), \
                contextlib.redirect_stdout(io.StringIO()):
            launch.down(self.down_args(yes=False))
        secret.assert_not_called()
        self.assertNotIn("teardown", launch.load_receipt(self.path))

    def test_partial_down_removes_compute_then_retries_dns_only(self):
        self.legacy()
        with self.patch_launch():
            with patch.object(self.dns, "delete", side_effect=RuntimeError("HTTP 503")):
                with self.assertRaisesRegex(RuntimeError, "Cleanup incomplete"):
                    launch.down(self.down_args())
            self.assertTrue(self.path.exists())
            self.assertFalse(self.path.with_suffix(".removed.json").exists())
            self.assertIn("server", launch.load_receipt(self.path)["teardown"]["done"])
            self.cloud.remove.reset_mock()
            launch.down(self.down_args())
            self.cloud.remove.assert_not_called()
            with patch.object(launch, "secret") as secret:
                launch.down(self.down_args())
                secret.assert_not_called()
        self.assertFalse(self.path.exists())
        self.assertTrue(launch.load_receipt(self.path.with_suffix(".removed.json"))["removed"])

    def test_teardown_failure_never_reports_success(self):
        self.legacy()
        def remove(kind, resource_id, server_id=None):
            if kind == "firewalls":
                raise RuntimeError("firewall deletion exhausted")
        self.cloud.remove.side_effect = remove
        with self.patch_launch(), self.assertRaisesRegex(RuntimeError, "firewall"):
            launch.down(self.down_args())
        self.assertIn("firewall", launch.load_receipt(self.path)["teardown"]["errors"])
        self.assertTrue(self.path.exists())

    def test_down_after_failure_before_server_creation(self):
        self.legacy(server_id=None, firewall_id=8)
        with self.patch_launch():
            launch.down(self.down_args())
        self.assertNotIn(unittest.mock.call("servers", None), self.cloud.remove.call_args_list)
        self.cloud.remove.assert_any_call("firewalls", 8, None)

    def test_down_preserves_reused_cloud_ssh_key_and_records_moved_dns(self):
        self.legacy(ssh_key_created=False)
        self.dns.records_by_id["mine"]["content"] = "198.51.100.8"
        with self.patch_launch():
            launch.down(self.down_args())
        self.assertFalse(any(call.args[0] == "ssh_keys" for call in self.cloud.remove.call_args_list))
        receipt = launch.load_receipt(self.path.with_suffix(".removed.json"))
        self.assertEqual(receipt["teardown"]["preserved"], ["dns:mine"])
        self.assertIn("mine", self.dns.records_by_id)

    def test_cloudflare_auth_error_is_not_missing_record(self):
        with patch.object(self.dns, "api", side_effect=launch.ApiError("GET", "dns", 403)):
            with self.assertRaises(launch.ApiError):
                self.dns.delete(["mine"], {"203.0.113.5"})

    def test_firewall_still_attached_exhausts_with_error(self):
        cloud = launch.Hetzner("fixture")
        with patch.object(cloud, "api", return_value={"firewall": {"applied_to": [{"server": 9}]}}) as api, \
                patch.object(launch.time, "sleep"), self.assertRaisesRegex(RuntimeError, "still attached"):
            cloud.remove("firewalls", 8)
        self.assertFalse(any(call.args[0] == "DELETE" for call in api.call_args_list))

    def test_assigned_primary_ip_is_never_deleted(self):
        cloud = launch.Hetzner("fixture")
        with patch.object(cloud, "api", return_value={"primary_ip": {"assignee_id": 100}}) as api:
            with self.assertRaisesRegex(RuntimeError, "assigned"):
                cloud.remove("primary_ips", 101)
        self.assertEqual(api.call_count, 1)

    def test_confirmed_404_needs_no_delete(self):
        cloud = launch.Hetzner("fixture")
        with patch.object(cloud, "api", return_value=None) as api:
            cloud.remove("servers", 9)
        self.assertEqual(api.call_count, 1)

    def test_github_key_matched_by_public_key_not_title(self):
        receipt = self.legacy(repository="git@github.com:owner/repo.git", deploy_public_key="ssh-ed25519 AAAAmine owner")
        keys = [{"id": 1, "title": "AI Workspace work.example.com", "key": "ssh-ed25519 AAAAother"},
                {"id": 2, "title": "anything", "key": "ssh-ed25519 AAAAmine changed-comment"}]
        with patch.object(launch, "github_keys", return_value=keys), \
                patch.object(launch, "matching_deploy_key", return_value=None), \
                patch.object(launch.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
            launch.remove_deploy_key(receipt)
        self.assertTrue(run.call_args.args[0][-1].endswith("/keys/2"))

    def test_provider_errors_do_not_echo_secrets_and_get_retries(self):
        error = urllib.error.HTTPError("https://provider/resource", 503, "unavailable", {},
                                       io.BytesIO(b'{"message":"fixture-secret"}'))
        with patch.object(launch.urllib.request, "urlopen", side_effect=error) as urlopen, \
                patch.object(launch.time, "sleep"):
            with self.assertRaises(launch.ApiError) as raised:
                launch.request("GET", "https://provider/resource", "fixture-secret")
        self.assertEqual(urlopen.call_count, 4)
        self.assertNotIn("fixture-secret", str(raised.exception))
        with patch.object(launch.urllib.request, "urlopen", side_effect=error) as urlopen:
            with self.assertRaises(launch.ApiError):
                launch.request("POST", "https://provider/resource", "fixture-secret")
        self.assertEqual(urlopen.call_count, 1)


    def test_reassigned_ip_and_shared_firewall_are_preserved(self):
        cloud = launch.Hetzner("fixture")
        for kind, data in [("primary_ips", {"primary_ip": {"assignee_id": 99}}),
                           ("firewalls", {"firewall": {"applied_to": [{"type": "server", "server": {"id": 99}}]}})]:
            with patch.object(cloud, "api", return_value=data) as api, contextlib.redirect_stdout(io.StringIO()):
                cloud.remove(kind, 101, server_id=9)
            self.assertEqual(api.call_count, 1)

    def test_later_network_changes_do_not_adopt_primary_ips(self):
        receipt = {"primary_ip_ids": [11, 12]}
        launch.record_network(receipt, self.server)
        self.assertEqual(receipt["primary_ip_ids"], [11, 12])

    def test_dns_create_response_lost_is_recovered_by_exact_marker(self):
        self.dns.installation = "unique"
        self.dns.records_by_id["recover"] = {"type": "A", "name": "work.example.com", "content": "203.0.113.5",
                                             "comment": "AI Workspace unique"}
        self.assertEqual(self.dns.upsert("work.example.com", "A", "203.0.113.5", set()), ("recover", True))
        self.assertFalse(any(method == "POST" for method, _ in self.dns.calls))

    def test_uncertain_create_keeps_teardown_receipt(self):
        self.legacy(server_id=None, installation="unique", pending=["server_id"])
        with self.patch_launch(), self.assertRaisesRegex(RuntimeError, "resource-discovery"):
            launch.down(self.down_args())
        self.assertTrue(self.path.exists())
        self.assertFalse(self.path.with_suffix(".removed.json").exists())

    def test_github_failure_does_not_leave_compute_running(self):
        self.legacy(deploy_key_added=True, deploy_public_key="ssh-ed25519 AAAAmine")
        with self.patch_launch(), patch.object(launch, "github_keys", side_effect=RuntimeError("gh unavailable")):
            with self.assertRaisesRegex(RuntimeError, "github-key"):
                launch.down(self.down_args())
            receipt = launch.load_receipt(self.path)
            self.assertIn("server", receipt["teardown"]["done"])
            self.assertNotIn("github-key", receipt["teardown"]["done"])
            with patch.object(launch, "github_keys") as keys:
                launch.down(self.down_args(deploy_key_removed=True))
                keys.assert_not_called()

    def test_definite_provider_rejection_can_be_retried(self):
        receipt = {}
        create = unittest.mock.Mock(side_effect=[launch.ApiError("POST", "resource", 400), 9])
        with self.assertRaises(launch.ApiError):
            launch.ensure_resource(self.path, receipt, "server_id", lambda: None, create)
        self.assertEqual(receipt["pending"], [])
        launch.ensure_resource(self.path, receipt, "server_id", lambda: None, create)
        self.assertEqual(receipt["server_id"], 9)

    def test_missing_ok_does_not_swallow_permission_error(self):
        for status in (403, 404):
            error = urllib.error.HTTPError("https://provider/resource", status, "failure", {}, io.BytesIO(b"{}"))
            with patch.object(launch.urllib.request, "urlopen", side_effect=error) as urlopen:
                if status == 404:
                    self.assertIsNone(launch.request("GET", "https://provider/resource", "fixture", missing_ok=True))
                else:
                    with self.assertRaises(launch.ApiError):
                        launch.request("GET", "https://provider/resource", "fixture", missing_ok=True)
            self.assertEqual(urlopen.call_count, 1)

    def test_legacy_private_receipt_recovers_exact_key_before_server_deletion(self):
        self.legacy(deploy_key_added=True, repository="git@github.com:owner/repo.git")
        events = []
        def run(command, **kwargs):
            events.append("key-read")
            return SimpleNamespace(stdout="ssh-ed25519 AAAAmine old-comment\n")
        self.host.run.side_effect = run
        self.cloud.remove.side_effect = lambda *args: events.append("remove:" + args[0])
        with self.patch_launch(), patch.object(launch, "remove_deploy_key") as remove:
            launch.down(self.down_args())
        receipt = launch.load_receipt(self.path.with_suffix(".removed.json"))
        self.assertEqual(receipt["deploy_public_key"], "ssh-ed25519 AAAAmine old-comment")
        self.assertLess(events.index("key-read"), events.index("remove:servers"))
        remove.assert_called_once()

    def test_manual_deploy_key_with_unusable_gh_completes_install_and_retry(self):
        key = "ssh-ed25519 AAAAserver-public-key server"
        def host_run(command, **kwargs):
            return SimpleNamespace(stdout=key if command == "bash -s -- deploy-key" else "", returncode=0)
        self.host.run.side_effect = host_run
        with self.patch_launch(), patch.object(launch, "public_repository", return_value=False), \
                patch.object(launch.shutil, "which", return_value="gh"), \
                patch.object(launch.subprocess, "run", return_value=SimpleNamespace(returncode=1, stdout="", stderr="not signed in")), \
                patch("builtins.input", return_value="") as prompt:
            launch.up(self.args)
            launch.up(self.args)
        receipt = launch.load_receipt(self.path)
        self.assertTrue(receipt["installed"])
        self.assertTrue(receipt["deploy_key_added"])
        self.assertEqual(receipt["deploy_public_key"], key)
        self.assertNotIn("deploy_key_id", receipt)
        self.assertEqual(prompt.call_count, 1)
        self.assertEqual(sum(call.args[0].startswith("read -r") for call in self.host.run.call_args_list), 2)
        self.cloud.create_server.assert_called_once()

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
    def test_uploaded_bootstrap_repairs_config_with_an_older_server_checkout(self):
        original = (Path(__file__).resolve().parent.parent / "deploy/install.sh").read_text()
        # Execute the real bootstrap through configuration creation, isolated
        # from root privileges, package managers, services and host storage.
        script = original[:original.index("umask 022")]
        script = script.replace("[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }", ":")
        for prefix in ("/etc/ai-workspace", "/etc/docker", "/etc/caddy", "/etc/os-release",
                       "/opt/ai-workspace", "/run/systemd/system", "/var/lib/ai-workspace",
                       "/var/lib/workspace-worker", "/var/lib/workspace-executions",
                       "/var/lib/workspace-repositories", "/var/lib/caddy"):
            script = script.replace(prefix, str(self.root) + prefix)
        script = script.replace("python3 -", shlex.quote(sys.executable) + " -")
        source = self.root / "opt/ai-workspace/source"
        (source / ".git").mkdir(parents=True)
        deploy = source / "deploy"
        deploy.mkdir()
        marker = self.root / "older-installer-ran"
        (deploy / "install.sh").write_text(f"#!/bin/bash\ntouch {shlex.quote(str(marker))}\nexit 0\n")
        (deploy / "versions.env").write_text("NODE_VERSION=24.0.0\nGH_VERSION=2.0.0\n")
        (deploy / "lib.sh").write_text("host_arch() { echo amd64; }\ninstall_node() { :; }\ninstall_gh() { :; }\ntools_dir=/unused\n")
        config = self.root / "etc/ai-workspace"
        config.mkdir(parents=True)
        token = "a" * 64
        app = "WORKER_TOKEN=" + token + "\nCUSTOM_SETTING=preserved\n"
        (config / "app.env").write_text(app)
        (self.root / "etc/os-release").write_text("ID=ubuntu\n")
        (self.root / "run/systemd/system").mkdir(parents=True)
        (self.root / "var/lib/ai-workspace-update").mkdir(parents=True)
        (self.root / "var/lib/ai-workspace-update/installed").write_text("install\n")
        bootstrap = self.root / "uploaded-install.sh"
        bootstrap.write_text(script)
        stubs = self.root / "host-stubs.sh"
        stubs.write_text(READY_HOST + '''apt-get() { :; }
cloud-init() { :; }
id() { return 0; }
usermod() { :; }
git() { case "$*" in *"get-url origin") echo https://github.com/owner/repo.git ;; esac; }
install() {
    for arg in "$@"; do
        case "$arg" in "$FIXTURE_ROOT"/*) mkdir -p "$arg" ;; esac
    done
}
''')
        result = subprocess.run(["bash", str(bootstrap), "--app", "work.example.com", "--preview", "preview.example.com",
                                 "--repo", "https://github.com/owner/repo"],
                                env=dict(os.environ, BASH_ENV=str(stubs), FIXTURE_ROOT=str(self.root),
                                         CLOUDFLARE_API_TOKEN="fixture-dns-token"), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists(), "The upload delegated to the older server installer")
        self.assertEqual((config / "app.env").read_text(), app)
        self.assertIn("WORKER_TOKEN=" + token, (config / "worker.env").read_text())
        self.assertNotIn(token, result.stdout + result.stderr)

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
    def test_installer_recovers_either_missing_config_without_rotating_token(self):
        install = (Path(__file__).resolve().parent.parent / "deploy/install.sh").read_text()
        block = install[install.index("umask 077"):install.index("umask 022")]
        for survivor in ("app", "worker"):
            with tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                token = "a" * 64
                original = f"WORKER_TOKEN={token}\nCUSTOM_SETTING=preserved\n"
                (folder / (survivor + ".env")).write_text(original)
                script = "set -euo pipefail\napp_host=work.example.com\npreview_host=preview.example.com\ndocker=ours\n" + block
                script = script.replace("/etc/ai-workspace", directory).replace("python3 -", shlex.quote(sys.executable) + " -")
                result = subprocess.run(["bash", "-c", script], env=dict(os.environ, CLOUDFLARE_API_TOKEN="dns-fixture"),
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((folder / (survivor + ".env")).read_text(), original)
                other = "worker" if survivor == "app" else "app"
                self.assertIn("WORKER_TOKEN=" + token, (folder / (other + ".env")).read_text())
                self.assertNotIn(token, result.stdout + result.stderr)
                again = subprocess.run(["bash", "-c", script], capture_output=True, text=True)
                self.assertEqual(again.returncode, 0, again.stderr)


    def run_ensure_runner(self, folder, script_tail="ensure_runner \"$CONFIG\" \"$DATA\"", env=None):
        lib = (Path(__file__).resolve().parent.parent / "deploy/lib.sh").read_text()
        script = ("set -euo pipefail\nid() { return 1; }\nuseradd() { echo created-user >> \"$CONFIG/calls\"; }\n"
                  "install() { :; }\n" + lib.replace("python3 -c", shlex.quote(sys.executable) + " -c") +
                  "\n" + script_tail)
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True,
                              env=dict(os.environ, CONFIG=str(folder), DATA=str(folder / "data"), **(env or {})))

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
    def test_ensure_runner_issues_one_token_and_never_rotates_it(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / "app.env").write_text("WORKER_TOKEN=abc\nCUSTOM_SETTING=preserved\n")
            result = self.run_ensure_runner(folder)
            self.assertEqual(result.returncode, 0, result.stderr)
            app = (folder / "app.env").read_text()
            self.assertIn("CUSTOM_SETTING=preserved", app)
            token = re.search(r"^RUNNER_TOKEN=([a-f0-9]{64})$", app, re.M)[1]
            runner = (folder / "runner.env").read_text()
            self.assertIn("RUNNER_TOKEN=" + token, runner)
            self.assertIn("RUNNER_DIR=" + str(folder / "data"), runner)
            self.assertIn("WORKSPACE_URL=http://127.0.0.1:3000", runner)
            self.assertNotIn("WORKER_TOKEN", runner, "The runner never sees the worker's credential")
            self.assertNotIn(token, result.stdout + result.stderr)
            self.assertEqual((folder / "runner.env").stat().st_mode & 0o777, 0o600)
            self.assertEqual((folder / "app.env").stat().st_mode & 0o777, 0o600)
            # A second run, and a lost runner.env, keep the same token.
            again = self.run_ensure_runner(folder)
            self.assertEqual(again.returncode, 0, again.stderr)
            self.assertEqual((folder / "app.env").read_text(), app)
            (folder / "runner.env").unlink()
            self.assertEqual(self.run_ensure_runner(folder).returncode, 0)
            self.assertIn("RUNNER_TOKEN=" + token, (folder / "runner.env").read_text())
            self.assertEqual((folder / "app.env").read_text().count("RUNNER_TOKEN="), 1)
            # A lost app.env line takes the runner's copy rather than a new one.
            (folder / "app.env").write_text("WORKER_TOKEN=abc\n")
            self.assertEqual(self.run_ensure_runner(folder).returncode, 0)
            self.assertIn("RUNNER_TOKEN=" + token, (folder / "app.env").read_text())

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
    def test_ensure_runner_takes_the_workbench_address_from_the_host_and_follows_it(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / "app.env").write_text("APP_ORIGIN=https://work.example.com\nWORKER_TOKEN=abc\n")
            self.assertEqual(self.run_ensure_runner(folder).returncode, 0)
            runner = (folder / "runner.env").read_text()
            self.assertIn("RUNNER_APP_ORIGIN=https://work.example.com\n", runner)
            token = re.search(r"^RUNNER_TOKEN=([a-f0-9]{64})$", runner, re.M)[1]
            # The host moves: the runner follows, and keeps its token.
            app = (folder / "app.env").read_text().replace("work.example.com", "ops.example.org")
            (folder / "app.env").write_text(app)
            self.assertEqual(self.run_ensure_runner(folder).returncode, 0)
            runner = (folder / "runner.env").read_text()
            self.assertIn("RUNNER_APP_ORIGIN=https://ops.example.org\n", runner)
            self.assertIn("RUNNER_TOKEN=" + token, runner)
            # Anything but a plain HTTPS origin is left out, rather than trusted.
            (folder / "app.env").write_text(app.replace("https://ops.example.org", "https://ops.example.org/x y"))
            self.assertEqual(self.run_ensure_runner(folder).returncode, 0)
            self.assertIn("RUNNER_APP_ORIGIN=\n", (folder / "runner.env").read_text())

    def deploy_text(self, name):
        return (Path(__file__).resolve().parent.parent / "deploy" / name).read_text()

    def test_runner_unit_has_no_docker_and_writes_only_its_own_directory(self):
        unit = self.deploy_text("ai-workspace-runner.service")
        self.assertIn("User=workspace-runner", unit)
        self.assertNotIn("docker", unit.lower())
        self.assertNotIn("SupplementaryGroups", unit)
        self.assertIn("ReadWritePaths=/var/lib/workspace-runner\n", unit)
        self.assertIn("ProtectSystem=strict", unit)
        self.assertIn("NoNewPrivileges=true", unit)
        self.assertIn("IPAddressDeny=link-local", unit)
        self.assertIn("EnvironmentFile=/etc/ai-workspace/runner.env", unit)
        self.assertNotIn("ai-workspace-runner", self.deploy_text("install.sh").split("usermod -aG docker")[1].split("\n")[0])

    def test_update_keeps_monitoring_through_the_drain_and_restarts_the_runner_last(self):
        update = self.deploy_text("update.sh")
        drain = update.index("--signal=SIGUSR2 ai-workspace-worker")
        stop = update.index("systemctl stop ai-workspace-runner")
        switched = update.index('switch "$release"\n')
        ensured = update.index("ensure_runner || log", switched)
        started = update.index("systemctl start ai-workspace\n", ensured)
        final = update.rindex("start_runner\n")
        self.assertLess(drain, stop, "The runner keeps monitoring while turns finish")
        self.assertLess(stop, switched)
        self.assertLess(ensured, started, "The application must read the runner's token when it starts")
        self.assertLess(started, final)

    def test_a_host_updated_by_an_older_script_gets_its_runner_without_a_new_merge(self):
        update = self.deploy_text("update.sh")
        repair = update[update.index("if [[ -f $current/deploy/ai-workspace-runner.service"):]
        repair = repair[:repair.index("\nfi\n")]
        self.assertIn("ensure_runner", repair)
        self.assertLess(repair.index("ensure_runner"), repair.index("systemctl restart ai-workspace"),
                        "The application must read the token it restarts for")
        self.assertLess(repair.index("healthy"), repair.index("--now ai-workspace-runner"))
        self.assertLess(update.index("if [[ -f $current/deploy/ai-workspace-runner.service"),
                        update.index("git_source fetch"), "It can't depend on main having moved")
        self.assertLess(update.index("healthy() {"), update.index("if [[ -f $current/deploy/ai-workspace-runner.service"))

    def test_a_runner_problem_never_stops_an_update(self):
        update = self.deploy_text("update.sh")
        self.assertIn("ensure_runner || log", update)
        repair = update[update.index("if [[ -f $current/deploy/ai-workspace-runner.service"):]
        repair = repair[:repair.index("\n    else\n")]
        self.assertIn("if ensure_runner &&", repair)
        self.assertIn("systemctl restart ai-workspace || log", repair)
        self.assertIn("--now ai-workspace-runner || log", repair)
        start = update[update.index("start_runner() {"):update.index('switch "$release"\n')]
        self.assertIn("|| log", start)
        install = self.deploy_text("install.sh")
        self.assertIn("ensure_runner || echo", install)
        self.assertIn("enable --now ai-workspace-runner || echo", install)

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
    def test_ensure_runner_fails_without_touching_an_update_that_handles_it(self):
        # A failure inside the function is reported to its caller's ||, and the
        # lines after it still run, as they do in update.sh.
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / "app.env").write_text("WORKER_TOKEN=abc\n")
            result = self.run_ensure_runner(
                folder,
                'useradd() { return 1; }\ninstall() { return 1; }\n'
                'ensure_runner "$CONFIG" "$DATA" || echo handled\necho continued',
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("continued", result.stdout)

    @unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
    def test_an_update_never_gives_the_runner_somebody_elses_account(self):
        exists = 'id() { return 0; }\nensure_runner "$CONFIG" "$DATA"'
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / "app.env").write_text("WORKER_TOKEN=abc\n")
            result = self.run_ensure_runner(folder, exists)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("The user workspace-runner exists, but not from the workbench", result.stderr)
            self.assertEqual([path.name for path in folder.iterdir()], ["app.env"])
            # The one of an installation that already has its runner.
            (folder / "data").mkdir()
            self.assertEqual(self.run_ensure_runner(folder, exists).returncode, 0)

    def test_rollback_to_a_release_without_a_runner_removes_its_unit(self):
        update = self.deploy_text("update.sh")
        switch = update[update.index("switch() {"):update.index("start_runner() {")]
        self.assertIn('if [[ -f $1/deploy/ai-workspace-runner.service ]]', switch)
        self.assertIn("rm -f /etc/systemd/system/ai-workspace-runner.service", switch)
        rollback = update[update.index('switch "$previous"'):update.index('rm -f "$state/failed-revision"')]
        self.assertIn("start_runner", rollback, "A healthy rollback restarts monitoring")
        self.assertLess(rollback.index("healthy"), rollback.index("start_runner"))

    def test_backup_restore_and_checks_include_the_runner(self):
        self.assertIn("var/lib/workspace-runner", self.deploy_text("backup.sh"))
        self.assertIn("/var/lib/workspace-runner/*|", self.deploy_text("backup.sh"),
                      "A backup must not land inside what it backs up")
        restore = self.deploy_text("restore.sh")
        self.assertIn("/var/lib/workspace-runner ", restore)
        self.assertIn("chown -R workspace-runner:workspace-runner", restore)
        self.assertIn("ai-workspace-runner.service", restore)
        self.assertIn('restore.sh" "$1" --replace-data', self.deploy_text("rollback.sh"), "which installs the units")
        self.assertIn("systemctl stop ai-workspace-runner", self.deploy_text("checkpoint.sh"))
        launch_text = (Path(__file__).resolve().parent / "launch.py").read_text()
        self.assertIn("ai-workspace ai-workspace-worker ai-workspace-runner caddy", launch_text)
        install = self.deploy_text("install.sh")
        self.assertIn("ensure_runner", install)
        self.assertLess(install.index("ensure_runner"), install.index('update.sh" --now'))

    def test_updates_never_go_back_and_read_only_whether_settings_exist(self):
        update = self.deploy_text("update.sh")
        for name in ("follow-releases", "manual-updates", "update-requested"):
            uses = [line for line in update.splitlines() if "$data/" + name in line]
            self.assertTrue(uses)
            for line in uses:
                self.assertRegex(line, r"! -e \$data/|^request=")
        self.assertIn("channel=main automatic=true\n", update, "A host without the files behaves as before them")
        check = update.index('merge-base --is-ancestor "$running_revision" "$revision"')
        self.assertLess(check, update.index('mkdir "$release"'))
        self.assertLess(update.index('if [[ -n $manual ]]; then\n    revision='), check, "--source is exempt")


@unittest.skipUnless(os.name != "nt" and shutil.which("bash") and shutil.which("git"), "Installer runs on a Linux host")
class InstallerHost(unittest.TestCase):
    """deploy/install.sh against real repositories, with the host's tools stubbed."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root / "opt/ai-workspace/source"
        self.config = self.root / "etc/ai-workspace"
        self.data = self.root / "var/lib/ai-workspace/workbench"
        self.lock = self.root / "var/lib/ai-workspace-update/lock"
        for folder in (self.root / "run/systemd/system", self.root / "etc/apt/apt.conf.d"):
            folder.mkdir(parents=True)
        (self.root / "etc/os-release").write_text("ID=ubuntu\n")
        self.env = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
                    "HOME": str(self.root), "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
                    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        self.origin = self.repository("origin")

    def git(self, folder, *args):
        return subprocess.run(["git", "-C", str(folder), *args], env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def repository(self, name):
        folder = self.root / name
        shutil.copytree(Path(__file__).resolve().parent.parent / "deploy", folder / "deploy")
        self.git(folder, "init", "-q", "-b", "main")
        self.commit(folder, name)
        return folder

    def commit(self, folder, text):
        (folder / "change").write_text(text)
        self.git(folder, "add", "-A")
        self.git(folder, "commit", "-qm", text)
        return self.git(folder, "rev-parse", "HEAD")

    def prepare(self, *options, repo=None, stubs=""):
        """The installer's command and environment. Each run of the updater adds its options to `updates`."""
        script = (Path(__file__).resolve().parent.parent / "deploy/install.sh").read_text()
        script = script.replace("[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }", ":")
        self.assertEqual(script.count('bash "$deploy_dir/update.sh"'), 2)
        script = script.replace('bash "$deploy_dir/update.sh"', 'updater "$deploy_dir/update.sh"')
        for prefix in ("/etc/ai-workspace", "/etc/apt", "/etc/docker", "/etc/caddy", "/etc/os-release", "/etc/systemd", "/opt/ai-workspace",
                       "/run/systemd/system", "/var/lib/ai-workspace", "/var/lib/workspace", "/var/lib/caddy"):
            script = script.replace(prefix, str(self.root) + prefix)
        # Host tools and accounts are another test's business.
        script = script.replace("host_arch >/dev/null\n", "install_node() { :; }; install_gh() { :; }; build_caddy() { :; }; ensure_runner() { :; }\n")
        installer = self.root / "install.sh"
        installer.write_text(script)
        stub_file = self.root / "stubs.sh"
        stub_file.write_text(READY_HOST + """apt-get() { :; }
cloud-init() { :; }
id() { return 0; }
usermod() { :; }
curl() { :; }
sleep() { :; }
updater() {
    flock -n "$FIXTURE_ROOT/var/lib/ai-workspace-update/lock" true || { echo 'the updater is locked out' >&2; return 1; }
    echo "run ${*:2}" >> "$FIXTURE_ROOT/updates"
}
runuser() { shift 3; "$@"; }
install() { for arg in "$@"; do case "$arg" in "$FIXTURE_ROOT"/*) mkdir -p "$arg" ;; esac; done; }
ssh-keygen() { echo key > "${@: -1}"; echo 'ssh-ed25519 AAAAhost' > "${@: -1}.pub"; }
""" + stubs)
        return dict(args=["bash", str(installer), "--app", "work.example.com", "--preview", "preview.example.com",
                          "--repo", str(repo or self.origin), *options],
                    env=dict(self.env, BASH_ENV=str(stub_file), FIXTURE_ROOT=str(self.root),
                             CLOUDFLARE_API_TOKEN="dns-fixture"), text=True)

    def install(self, *options, repo=None, stubs=""):
        return subprocess.run(**self.prepare(*options, repo=repo, stubs=stubs), capture_output=True)

    def updates(self):
        log = self.root / "updates"
        runs = log.read_text().splitlines() if log.exists() else []
        log.unlink(missing_ok=True)
        return [run.strip() for run in runs]

    def settings(self):
        return sorted(path.name for path in self.data.iterdir()) if self.data.exists() else []

    def running(self, revision="HEAD"):
        """As deploy/update.sh leaves it once a release runs."""
        release = self.root / "opt/ai-workspace/releases/one"
        release.mkdir(parents=True)
        shutil.copytree(self.origin / "deploy", release / "deploy")
        (release / ".revision").write_text(self.git(self.origin, "rev-parse", revision))
        (self.root / "opt/ai-workspace/current").symlink_to(release)
        return release


@unittest.skipUnless(os.name != "nt" and shutil.which("bash") and shutil.which("git"), "Installer runs on a Linux host")
class InstallerUpdateTests(InstallerHost):
    def test_a_new_host_takes_the_latest_release_and_follows_releases(self):
        released = self.git(self.origin, "rev-parse", "HEAD")
        self.git(self.origin, "tag", "v1.9.0")
        self.git(self.origin, "tag", "-a", "v1.10.0", "-m", "release")
        self.commit(self.origin, "not released")
        self.git(self.origin, "tag", "v2.0.0-rc.1")
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git(self.source, "rev-parse", "HEAD"), released, "Its tools must match the release")
        self.assertEqual(self.settings(), ["follow-releases"])
        # An interrupted first install resumes with what it chose.
        self.assertEqual(self.install().returncode, 0)
        self.assertEqual(self.git(self.source, "rev-parse", "HEAD"), released)
        self.assertEqual(self.settings(), ["follow-releases"])

    def test_a_new_host_on_releases_runs_nothing_from_an_unreleased_main(self):
        self.git(self.origin, "tag", "v1.0.0")
        for name in ("lib.sh", "versions.env"):
            with open(self.origin / "deploy" / name, "a") as out:
                out.write('\ntouch "$FIXTURE_ROOT/unreleased"\n')
        self.commit(self.origin, "not released")
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "unreleased").exists())
        # The fixture would show it.
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.assertTrue((self.root / "unreleased").exists())

    def test_the_installer_and_the_updater_select_releases_alike(self):
        deploy = Path(__file__).resolve().parent.parent / "deploy"
        functions = [re.search(r"^latest_release\(\) \{.*?^\}$", (deploy / name).read_text(), re.M | re.S)[0]
                     for name in ("install.sh", "lib.sh")]
        self.assertEqual(*functions)

    def test_the_documented_command_fetches_the_installer_of_a_release_on_main(self):
        docs = (Path(__file__).resolve().parent.parent / "docs/deployment.md").read_text()
        block = next(b for b in re.findall(r"```sh\n(.*?)```", docs, re.S) if "raw.githubusercontent.com" in b)
        self.assertIn('"https://github.com/$repo" "$clone"', block)
        stubs = self.root / "bin"
        stubs.mkdir()
        (stubs / "curl").write_text('#!/bin/sh\necho "$2" > "$FIXTURE_ROOT/fetched"\n')
        (stubs / "sudo").write_text("#!/bin/sh\ncat > /dev/null\n")
        for stub in stubs.iterdir():
            stub.chmod(0o755)

        def fetched():
            (self.root / "fetched").unlink(missing_ok=True)
            result = subprocess.run(
                ["bash", "-c", block.replace('"https://github.com/$repo"', f'"file://{self.origin}"')],
                env=dict(self.env, PATH=f"{stubs}:{os.environ['PATH']}", TMPDIR=str(self.root),
                         FIXTURE_ROOT=str(self.root)), capture_output=True, text=True)
            url = self.root / "fetched"
            return url.read_text().split("/")[5] if url.exists() else result.stderr

        self.git(self.origin, "checkout", "-qb", "side")
        self.commit(self.origin, "not on main")
        self.git(self.origin, "tag", "v9.0.0")
        self.git(self.origin, "checkout", "-q", "main")
        self.assertIn("no release on main yet", fetched())
        released = self.git(self.origin, "rev-parse", "HEAD")
        self.git(self.origin, "tag", "v1.9.0")
        self.git(self.origin, "tag", "-a", "v1.10.0", "-m", "release")
        self.commit(self.origin, "not released")
        self.git(self.origin, "tag", "v2.0.0-rc.1")
        self.assertEqual(fetched(), released)

    def test_running_the_installer_again_installs_only_where_updates_are_automatic(self):
        self.git(self.origin, "tag", "v1.0.0")
        self.assertEqual(self.install("--manual-updates").returncode, 0)
        self.assertEqual(self.updates(), ["run --now"], "A new host needs its first version")
        self.running()
        for options in ((), ("--channel", "main"), ("--manual-updates",)):
            result = self.install(*options)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(self.updates(), ["run"], "Without --now it reports, and installs on request")
        self.assertIn("Update now in Settings", result.stdout)
        (self.data / "manual-updates").unlink()
        self.assertEqual(self.install().returncode, 0)
        self.assertEqual(self.updates(), ["run --now"])

    def test_a_host_moves_and_changes_settings_only_between_updates(self):
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.running()
        fork = self.root / "fork"
        self.git(self.root, "clone", "-q", str(self.origin), str(fork))
        seen = lambda: (self.git(self.source, "remote", "get-url", "origin"), self.settings())
        import fcntl
        with open(self.lock, "w") as running_update:
            fcntl.flock(running_update, fcntl.LOCK_EX)
            installer = subprocess.Popen(**self.prepare("--channel", "release", repo=fork), stdout=subprocess.PIPE)
            for line in installer.stdout:
                if "waiting for it to finish" in line:
                    break
            else:
                self.fail("The installer did not wait for the running update")
            with self.assertRaises(subprocess.TimeoutExpired):
                installer.wait(timeout=0.5)
            self.assertEqual(seen(), (str(self.origin), []))
        installer.communicate(timeout=60)
        self.assertEqual(installer.returncode, 0)
        self.assertEqual(seen(), (str(fork), ["follow-releases"]))
        # It keeps updates out until both have changed: a failure before that changes neither.
        command = self.prepare("--channel", "main", repo=self.origin)
        script = Path(command["args"][1])
        marker = "# An interruption here leaves"
        self.assertEqual(script.read_text().count(marker), 1)
        script.write_text(script.read_text().replace(
            marker, 'flock -n "$FIXTURE_ROOT/var/lib/ai-workspace-update/lock" true || { echo held; exit 7; }\n' + marker))
        stopped = subprocess.run(**command, capture_output=True)
        self.assertEqual((stopped.returncode, "held" in stopped.stdout), (7, True), stopped.stderr)
        self.assertEqual(seen(), (str(fork), ["follow-releases"]))

    def test_a_new_host_can_follow_main_and_update_manually(self):
        result = self.install("--channel", "main", "--manual-updates")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.settings(), ["manual-updates"])
        self.assertEqual(self.git(self.source, "rev-parse", "HEAD"), self.git(self.origin, "rev-parse", "HEAD"))
        self.assertNotEqual(self.install("--channel", "nightly").returncode, 0)

    def test_a_new_host_without_a_release_stops_with_both_ways_on(self):
        result = self.install()
        self.assertEqual(result.returncode, 1)
        for words in ("--channel main", "better choice for a fork", "git fetch upstream --tags", "git push origin --tags"):
            self.assertIn(words, result.stderr)
        self.assertEqual(self.settings(), [])
        self.assertFalse((self.config / "app.env").exists())
        # Following that advice is still a first install.
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.assertTrue((self.config / "app.env").exists())

    def test_an_existing_host_keeps_its_settings_unless_told(self):
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.running()
        self.git(self.origin, "tag", "v1.0.0")
        self.assertEqual(self.install().returncode, 0)
        self.assertEqual(self.settings(), [], "An existing host on main stays there")
        self.assertEqual(self.install("--channel", "release").returncode, 0)
        self.assertEqual(self.settings(), ["follow-releases"])
        self.assertEqual(self.install("--manual-updates").returncode, 0)
        self.assertEqual(self.settings(), ["follow-releases", "manual-updates"])
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.assertEqual(self.settings(), ["manual-updates"])

    def test_an_explicit_repo_moves_a_host_to_a_fork(self):
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        release = self.running()
        fork = self.root / "fork"
        self.git(self.root, "clone", "-q", str(self.origin), str(fork))
        result = self.install(repo=fork)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git(self.source, "remote", "get-url", "origin"), str(fork))
        self.assertIn(f"now follows {fork} instead of {self.origin}", result.stdout)
        # One it cannot read changes nothing, and a private one gets the key to add.
        missing = self.install(repo=self.root / "missing")
        self.assertEqual(missing.returncode, 1)
        self.assertIn("Could not read main", missing.stderr)
        private = self.install(repo="git@github.invalid:owner/fork.git")
        self.assertEqual(private.returncode, 1)
        self.assertIn("ssh-ed25519 AAAAhost", private.stderr)
        self.assertIn("one repository only", private.stderr)
        self.assertEqual(self.git(self.source, "remote", "get-url", "origin"), str(fork))
        # An updater from before this could go back to an older main, so it must update first.
        (release / "deploy/update.sh").write_text("# follows main\n")
        old = self.install()
        self.assertEqual(old.returncode, 1)
        self.assertIn("Update it first", old.stderr)
        self.assertEqual(self.git(self.source, "remote", "get-url", "origin"), str(fork))

    def test_the_spelling_of_an_address_is_not_a_move(self):
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.running()
        for recorded in ("https://github.com/Owner/Repo.git", "git@github.com:owner/repo.git"):
            self.git(self.source, "remote", "set-url", "origin", recorded)
            for given in ("https://github.com/owner/repo", "https://x@github.com/owner/repo/",
                          "git@github.com:owner/repo.git", "ssh://git@github.com/owner/repo",
                          "ssh://git@github.com:22/owner/repo.git"):
                result = self.install(repo=given)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("now follows", result.stdout)
                self.assertEqual(self.git(self.source, "remote", "get-url", "origin"), recorded)


DOCKER_CE = {
    "dockerd": "exit 1",
    "docker": """case "$*" in
version*) echo 28.5.2 ;;
info*RootDir*) echo /var/lib/docker ;;
info*Pools*) echo '172.20.0.0/14 ' ;;
ps*) : ;;
*) exit 1 ;;
esac""",
}


@unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Installer runs on a Linux host")
class PreflightTests(unittest.TestCase):
    """install.sh --check on fake hosts. No command of this computer is reachable but for text tools."""

    TEXT_TOOLS = ("bash", "awk", "grep", "sed", "cut", "tr", "sort", "head", "tail", "cat", "readlink", "printf", "find")
    # Everything a check may ask a host. Anything else, or another argument, is a change or a hazard.
    READS = re.compile(r"""^(
        dpkg\ --print-architecture | dpkg-query\ -W\ -f\ .* | nproc\ | df\ -Pk\ .* | pgrep\ -a\ -x\ dockerd
        | ss\ -H(lntup|ntp\ state\ established) | ip\ -o\ (addr\ show\ scope\ global | route\ show\ default) | getent\ (passwd|group|ahostsv4|ahostsv6)\ \S+
        | systemctl\ show\ --property\ (MainPID\ --value\ \S+ | LoadState\ --property\ ActiveState\ docker\.service
            | ActiveState\ --property\ Listen\ ssh\.socket | Id\ --property\ ActiveState\ [\w.\ -]+)
        | docker\ (version\ --format\ .* | info\ --format\ .* | ps\ --format\ .*)
        | find\ .*\ -print\ -quit | ufw\ (status | show\ added) | nft\ list\ ruleset | iptables-save\ -t\ filter | sshd\ -T
        | firewall-cmd\ (--zone=\w+\ --list-all | --get-active-zones | --get-default-zone)
    )$""", re.X)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "host"
        self.bin = Path(temp.name).resolve() / "bin"
        self.bin.mkdir()
        for answer in ("passwd", "group", "ssh_socket", "connections"):
            self.__dict__.pop(answer, None)
        for folder in ("etc/apt/apt.conf.d", "etc/docker", "run/systemd/system", "var/lib", "opt"):
            (self.root / folder).mkdir(parents=True)
        self.put("etc/os-release", "ID=ubuntu\nID_LIKE=debian\n")
        self.put("etc/apt/apt.conf.d/50unattended-upgrades", '//Unattended-Upgrade::Automatic-Reboot "false";\n//Unattended-Upgrade::Automatic-Reboot-Time "02:00";\n')
        for name in self.TEXT_TOOLS:
            if shutil.which(name):
                (self.bin / name).symlink_to(shutil.which(name))
        script = (Path(__file__).resolve().parent.parent / "deploy/install.sh").read_text()
        script = script.replace("[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }", ":")
        for prefix in ("/etc/ai-workspace", "/etc/apt", "/etc/docker", "/etc/caddy", "/etc/os-release", "/etc/systemd", "/lib/systemd",
                       "/opt/ai-workspace", "/run/systemd", "/var/lib/ai-workspace", "/var/lib/workspace", "/var/lib/caddy", "/usr/local/bin/caddy", "/usr/bin/caddy", "/snap/"):
            script = script.replace(prefix, str(self.root) + prefix)
        self.script = self.root.parent / "install.sh"
        # Which of its lines said something, for the test of what the messages say.
        start = "say() { # label item detail [line below it...]"
        self.assertEqual(script.count(start), 1)
        self.script.write_text(script.replace(start, 'say() { echo "${BASH_LINENO[0]}" >> "$SAID"'))
        # A fresh cloud server: SSH, nothing else.
        self.active, self.pids, self.packages = {"ssh"}, {}, {"ufw"}
        self.listening = [("tcp", "0.0.0.0:22", "sshd", 70), ("udp", "10.0.0.5%eth0:68", "systemd-network", 60),
                          ("udp", "127.0.0.53%lo:53", "systemd-resolve", 61)]
        self.dns = {"work.example.com": "203.0.113.5", "preview.example.com": "203.0.113.5"}
        self.fakes = {
            "dpkg": "echo amd64", "nproc": "echo 4",
            "df": "printf 'Filesystem Blocks Used Available Capacity Mounted\\n/dev/sda 1 1 99999999 1%% /\\n'",
            "ip": "case $2 in route) echo 'default via 203.0.113.1 dev eth0 proto static' ;; *) echo '2: eth0    inet 203.0.113.5/24 scope global eth0' ;; esac",
            "sshd": "echo port 22; echo listenaddress 0.0.0.0:22",
            "ufw": "case \"$*\" in status*) echo 'Status: inactive' ;; *) echo 'Added user rules (see ufw status for running firewall):'; echo '(None)' ;; esac",
            "pgrep": "echo 7 /usr/bin/dockerd -H fd://", "nft": ":", "iptables-save": "echo '*filter'; echo ':INPUT ACCEPT [0:0]'; echo '-A INPUT -p tcp -j f2b-sshd'",
        }

    def put(self, path, text):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def docker_ce(self, pools="172.20.0.0/14 "):
        self.fakes.update(DOCKER_CE)
        self.fakes["docker"] = DOCKER_CE["docker"].replace("172.20.0.0/14 ", pools)
        self.packages |= {"docker-ce", "containerd.io"}
        self.active.add("docker")
        if pools:
            self.daemon_json(pools)

    def daemon_json(self, pools):
        self.put("etc/docker/daemon.json", json.dumps({"default-address-pools": [{"base": pool, "size": 24} for pool in pools.split()]}))

    def tree(self):
        return {str(path): (path.lstat().st_mode, path.lstat().st_mtime_ns, path.read_bytes() if path.is_file() else None)
                for path in [self.root, *self.root.rglob("*")]}

    def run_installer(self, *options, token="dns-fixture", fail_at=0):
        """fail_at: which of all calls to the host's commands fails, saying nothing."""
        on = lambda name: "active" if name in self.active else "inactive"
        unit = f"""shift; case "$*" in
'--property LoadState --property ActiveState docker.service') echo LoadState={"loaded" if self.fakes.get("dockerd") else "not-found"}; echo ActiveState={on("docker")} ;;
'--property ActiveState --property Listen ssh.socket') echo ActiveState={on("ssh.socket")}; echo 'Listen={getattr(self, "ssh_socket", "")}' ;;
'--property Id --property ActiveState '*) for unit in "${{@:5}}"; do echo; echo "Id=$unit"; case $unit in {"".join(f"{name}.service) echo ActiveState=active ;; " for name in self.active)}*) echo ActiveState=inactive ;; esac; done ;;
{"".join(f'"--property MainPID --value {name}") echo {pid} ;; ' for name, pid in self.pids.items())}
*MainPID*) echo 0 ;; *) exit 1 ;; esac"""
        sockets = "".join(f'{kind} {"LISTEN" if kind == "tcp" else "UNCONN"} 0 128 {local} 0.0.0.0:* {owner}\n' for kind, local, owner in (
            (kind, local, f'users:(("{name}",pid={pid},fd=3))' if name else "") for kind, local, name, pid in self.listening))
        groups = "[[ $2 == docker ]] && echo docker:x:999: || exit 2" if self.fakes.get("dockerd") else "exit 2"
        names = "".join(f"*{name}) for a in {answer}; do echo $a STREAM; done ;;\n" for name, answer in self.dns.items())
        packages = {"ca-certificates", "curl", "git", "openssh-client", "python3", "sqlite3", "xz-utils", "unattended-upgrades"} | self.packages
        fakes = {
            "systemctl": unit,
            "ss": f"case \"$1\" in -Hlntup) cat <<'E'\n{sockets}E\n;; *) {getattr(self, 'connections', ':')} ;; esac",
            "dpkg-query": f"echo 'deinstall nftables'; printf 'installed %s\\n' {' '.join(sorted(packages))}",
            "getent": f'case "$1" in passwd) {getattr(self, "passwd", "exit 2")} ;; group) {getattr(self, "group", groups)} ;;\n'
                      f'ahostsv4) case "$2" in {names}[0-9]*.*) echo "$2 STREAM" ;; *) exit 2 ;; esac ;;\nahostsv6) case "$2" in *:*) echo "$2 STREAM" ;; *) exit 2 ;; esac ;; esac',
            **self.fakes,
        }
        before = self.tree()
        with tempfile.TemporaryDirectory() as temp:
            fake, log, said = Path(temp) / "bin", Path(temp) / "calls", Path(temp) / "said"
            fake.mkdir()
            log.write_text("")
            said.write_text("")
            for name, body in fakes.items():
                if body is not None:
                    (fake / name).write_text(f'#!/bin/bash\necho "{name} $*" >> "{log}"\nmapfile -t calls < "{log}"\n'
                                             f'(( ${{#calls[@]}} != {fail_at} )) || exit 9\n{body}\n')
                    (fake / name).chmod(0o755)
            # Without a terminal, as an agent runs it.
            result = subprocess.run(["bash", str(self.script), "--app", "work.example.com", "--preview", "preview.example.com", *options],
                                    env={"PATH": f"{fake}:{self.bin}", "SAID": str(said), **({"CLOUDFLARE_API_TOKEN": token} if token else {})},
                                    capture_output=True, text=True, start_new_session=True, stdin=subprocess.DEVNULL)
            result.calls, result.said = log.read_text().splitlines(), set(map(int, said.read_text().split()))
        self.assertEqual(self.tree(), before, "A check changed the host")
        for call in result.calls:
            self.assertRegex(call, self.READS)
        self.assertNotIn("command not found", result.stderr)
        self.assertEqual(result.stderr, "")
        if "docker" not in self.active:
            self.assertEqual([call for call in result.calls if call.startswith("docker ")], [], "It could start a stopped Docker")
        return result

    def existing_servers(self):
        """Servers that are ready, which between them ask everything there is to ask."""
        self.setUp()
        yield "fresh"
        self.setUp()
        self.docker_ce(pools="")
        self.fakes["docker"] = self.fakes["docker"].replace("info*Pools*) echo ''", "info*Pools*) echo '172.20.0.0/14 '")
        self.fakes["pgrep"] = "echo 7 /usr/bin/dockerd --default-address-pool=base=172.20.0.0/14,size=24"
        self.active.add("ssh.socket")
        self.ssh_socket = "0.0.0.0:2222 (Stream)"
        self.listening.append(("tcp", "0.0.0.0:5432", "docker-proxy", 5))
        yield "its own Docker, and ssh.socket"
        self.setUp()
        self.docker_ce()
        self.ufw("active", "ufw allow 2222/tcp")
        yield "its own Docker, and ufw"
        self.setUp()
        self.active.add("firewalld")
        self.firewalld(zones="docker\n  interfaces: docker0\npublic\n  interfaces: eth0")
        yield "firewalld"
        self.setUp()
        self.docker_ce(pools="")
        self.packages.add("docker.io")
        self.daemon_json("172.20.0.0/14")
        self.put("var/lib/ai-workspace-update/installed", "install\ndocker\ndaemon.json pending\ncaddy\n")
        yield "an interrupted install"
        self.setUp()
        self.finished_before_the_record()
        yield "an installation from before the record"

    def test_a_question_without_an_answer_is_never_a_yes(self):
        """Every call to every command in turn fails once."""
        asked = set()
        for server in self.existing_servers():
            calls = self.run_installer("--check", "--public-ip", "198.51.100.7")
            self.assertIn("Ready: ", calls.stdout, server)
            asked |= {call.split()[0] for call in calls.calls}
            with concurrent.futures.ThreadPoolExecutor(8) as pool:
                results = list(pool.map(lambda call: self.run_installer("--check", "--public-ip", "198.51.100.7", fail_at=call), range(1, len(calls.calls) + 1)))
            for number, result in enumerate(results):
                call = result.calls[number]  # the one that failed
                with self.subTest(server, call=call):
                    self.assertEqual(result.returncode, 1, result.stdout)
                    self.assertNotIn("Ready", result.stdout)
                    self.assertRegex(result.stdout, r"(?m)^NEEDS SETUP  [^:]+: couldn't check, because this failed: " + re.escape(call.strip()))
        self.assertEqual(asked, {"dpkg", "dpkg-query", "nproc", "df", "pgrep", "ss", "ip", "getent", "systemctl", "docker", "ufw", "nft",
                                 "iptables-save", "sshd", "firewall-cmd"}, "Every command a check runs")

    # Commands that delete, remove, stop or disable something.
    REMOVAL = re.compile(r"""(?x)
        \b(userdel|groupdel|deluser|delgroup|gpasswd|rmdir|rm|mv|unlink|shred|truncate|kill|pkill|killall|fuser\ -k)\b
        | \b(apt|apt-get|dpkg|snap|dnf|yum)\ .*(\b(remove|purge|autoremove|disable|stop)\b|\ -(r|P)\b)
        | \bsystemctl\ .*\b(stop|disable|mask|kill)\b | \bservice\ \S+\ stop\b
        | \b(docker|podman|ctr|nerdctl)\ .*\b(rm|rmi|stop|kill|prune|down|delete)\b
        | \bufw\ (--force\ )?(delete|disable|reset|insert|prepend)\b | \bfirewall-cmd\ .*--(remove|delete|panic)
        | \bnft\ (delete|flush|destroy)\b | \biptables\ .*-[DFX]\b | \bsed\ (-\S+\ )*-i""")

    def test_no_message_gives_a_command_that_removes_or_stops_what_is_not_ours(self):
        """Over everything the other tests here set up. A new fixture counts by itself, and a message no fixture leads to fails."""
        results = []
        class Listening(PreflightTests):
            def run_installer(host, *options, **kwargs):
                results.append(super().run_installer(*options, **kwargs))
                return results[-1]
        # These two let every command fail in turn, which leads to one message only.
        slow = {"test_a_question_without_an_answer_is_never_a_yes", "test_whatever_fails_a_stopped_docker_is_never_asked_anything"}
        names = [name for name in dir(PreflightTests) if name.startswith("test_") and name not in slow | {self._testMethodName}]
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda name: Listening(name).debug(), names))
        results.append(self.run_installer("--check", fail_at=1))
        self.docker_ce()
        self.active.discard("docker")
        self.fakes.update(nproc="echo 1", ss=None, df=self.fakes["df"].replace("99999999", "20971520"))
        results.append(self.run_installer("--check"))
        self.fakes["systemctl"] = "echo LoadState=not-found; echo ActiveState=inactive"  # an engine started some other way
        results.append(self.run_installer("--check"))

        for item in {item for result in results for item in re.split(r"\n(?=\S|\n)", result.stdout)}:
            for line in item.splitlines():
                self.assertNotRegex(line, self.REMOVAL, item)
                if re.match(r"\s+(fix|then|otherwise)\b", line) and re.search(r"(?i)\b(remove|delete|stop|give up|give (it|them) up|replace|rename|move)\b", line):
                    self.assertIn("[person]", line, item)
            if "restart docker" in item:
                self.assertIn("stops this server's other containers", item)

        # Every place that warns or stops was heard.
        source, said = self.script.read_text().splitlines(), set().union(*(result.said for result in results))
        places = [number for number, line in enumerate(source, 1) if re.search(r"""\bsay (WARN|'NEEDS SETUP'|"\$(blocker|label)")""", line)]
        self.assertGreater(len(places), 35)
        unheard = ""
        for first in places:
            last = first
            while source[last - 1].endswith("\\"):
                last += 1
            if not said & set(range(first, last + 1)):
                unheard += f"\ninstall.sh:{first}: {source[first - 1].strip()}"
        self.assertEqual(unheard, "", "No fixture here leads to these, so nothing checks what they say")

        # And what it is there to find.
        for old in ("sudo snap remove docker", "sudo apt-get remove podman-docker", "sudo groupdel docker", "sudo userdel workspace", "sudo ufw delete deny 443/tcp", "sudo systemctl disable --now nginx",
                    "sudo firewall-cmd --permanent --zone=public --remove-rich-rule='rule drop'", "docker stop shop", "sudo rm -r /opt/ai-workspace"):
            self.assertRegex(old, self.REMOVAL)

    def test_whatever_fails_a_stopped_docker_is_never_asked_anything(self):
        """docker.socket would start it, with every container that restarts by itself."""
        for record in ("", "install\ndocker\ndaemon.json pending\n", "install\ndocker\ndaemon.json pending\ndaemon.json\n"):
            self.docker_ce()
            self.packages.add("docker.io")
            self.active.discard("docker")
            self.put("var/lib/ai-workspace-update/installed", record)
            self.blocked("Docker: installed but not running", "fix: sudo systemctl start docker")
            count = len(self.run_installer("--check").calls)
            with concurrent.futures.ThreadPoolExecutor(8) as pool:
                for result in pool.map(lambda call: self.run_installer("--check", fail_at=call), range(1, count + 1)):
                    self.assertEqual(result.returncode, 1, result.stdout)  # run_installer looks for docker among the calls

    def check(self, *options, **kwargs):
        result = self.run_installer("--check", *options, **kwargs)
        blocked = [line for line in result.stdout.splitlines() if line.startswith("NEEDS SETUP")]
        self.assertEqual(result.returncode, 1 if blocked else 0, result.stdout)
        return result.stdout, blocked

    def blocked(self, *fragments, options=(), **kwargs):
        """Exactly one blocker, with a fix and a way to verify it, that also stops the install before any change."""
        output, blocked = self.check(*options, **kwargs)
        self.assertEqual(len(blocked), 1, output)
        for fragment in fragments:
            self.assertIn(fragment, output)
        item = output[output.index(blocked[0]):]
        item = re.split(r"\n(?=\S|\n)", item)[0]
        self.assertIn("fix: ", item)
        stopped = self.run_installer(*options, **kwargs)
        self.assertEqual(stopped.returncode, 1)
        self.assertIn("Nothing was changed", stopped.stdout)
        return item

    def ready(self, *fragments, options=()):
        output, blocked = self.check(*options)
        self.assertEqual(blocked, [], output)
        for fragment in fragments:
            self.assertIn(fragment, output)
        return output

    def test_a_fresh_server_is_ready_and_hears_what_will_change(self):
        output = self.ready("WILL CHANGE  Docker: none here", "WILL CHANGE  Docker networks", "reboots at 04:30", "--no-auto-reboot",
                            "allows SSH on 22, 80 and 443", "OK           DNS of *.preview.example.com: points to this server")
        self.assertIn("Ready", output)
        self.assertNotIn("keeps open", output)
        self.assertNotIn("already saved in ufw", output)
        for line in output.splitlines():
            self.assertRegex(line, r"^((OK|WARN|WILL CHANGE|NEEDS SETUP) +\S.*: .+| {13}\S.*|Ready: .*|)$")

    def test_wrong_usage_has_its_own_exit_status(self):
        for options in (["--nonsense"], ["--channel"], ["--channel", "nightly"], ["--public-ip", "example.com"], ["--preview", "work.example.com"]):
            result = subprocess.run(["bash", str(self.script), "--check", "--app", "work.example.com", "--preview", "preview.example.com", *options],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 2, options)
            self.assertTrue(result.stderr)

    def test_unsupported_systems(self):
        self.put("etc/os-release", "ID=fedora\n")
        self.blocked("fedora is not supported")
        self.put("etc/os-release", "ID=debian\n")
        (self.root / "run/systemd/system").rmdir()
        self.blocked("systemd: not running")

    def test_unsupported_architecture_and_a_full_disk(self):
        self.fakes["dpkg"] = "echo armhf"
        self.blocked("armhf is not supported")
        self.fakes["dpkg"] = "echo arm64"
        self.fakes["df"] = self.fakes["df"].replace("99999999", "5000000")
        self.blocked("Free disk: 4 GB")

    def test_the_disk_docker_really_uses_is_measured_too(self):
        self.docker_ce()
        self.fakes["docker"] = self.fakes["docker"].replace("echo /var/lib/docker", "echo /srv/docker")
        sizes = "case $2 in /srv/docker) set -- %s /srv ;; *) set -- 99999999 / ;; esac; printf 'Filesystem Blocks Used Available Capacity Mounted\\n/dev/sda 1 1 %%s 1%%%% %%s\\n' $1 $2"
        self.fakes["df"] = sizes % 5000000
        self.blocked("Free disk: 4 GB on /srv/docker", "verify: df -h /srv/docker")
        self.fakes["df"] = sizes % 99999999
        self.ready("OK           Free disk: 95 GB on /var/lib", "OK           Free disk: 95 GB on /srv/docker", "WARN         Docker data: in /srv/docker")

    def test_every_taken_port_is_named_with_its_owner(self):
        base = list(self.listening)
        for port in (80, 443, 3000, 3002, 3081):
            self.listening = [*base, ("tcp", f"*:{port}", "nginx", 812)]
            item = self.blocked(f"Port {port}: used by nginx (pid 812)")
            self.assertIn(f"sport = :{port}", item)
            # It must not advertise what does not exist.
            self.assertNotIn("--proxy", item)
        # Only loopback matters for 3000 and 3002.
        self.listening = [*base, ("tcp", "10.0.0.5:3000", "grafana", 9)]
        self.ready()

    def test_ports_published_by_containers_are_found_without_a_listener(self):
        self.docker_ce()
        self.fakes["docker"] = self.fakes["docker"].replace("ps*) : ;;", "ps*) echo 'shop 0.0.0.0:443->8443/tcp, [::]:443->8443/tcp' ;;")
        self.blocked("Port 443: used by the container shop")
        self.listening.append(("tcp", "0.0.0.0:443", "docker-proxy", 99))
        self.blocked("Port 443: used by the container shop")
        # Also within a range, and when Docker does not list it any more.
        published = self.fakes["docker"]
        self.fakes["docker"] = published.replace("0.0.0.0:443->8443/tcp, [::]:443->8443/tcp", "9000/tcp, 0.0.0.0:3000-3100->3000-3100/tcp")
        self.listening.pop()
        output, blocked = self.check()
        self.assertEqual([line.split(": ", 1)[1].split(";")[0] for line in blocked], ["used by the container shop"] * 3, output)
        self.fakes["docker"] = published.replace("0.0.0.0:443->8443/tcp, [::]:443->8443/tcp", "443/tcp, 0.0.0.0:1443->443/tcp")
        self.ready()
        self.listening.append(("tcp", "0.0.0.0:443", "docker-proxy", 99))
        self.blocked("Port 443: used by a container's published port")

    def test_an_existing_caddy_is_not_replaced(self):
        for file in ("etc/caddy/Caddyfile", "usr/local/bin/caddy", "usr/bin/caddy", "etc/systemd/system/caddy.service", "lib/systemd/system/caddy.service"):
            self.put(file, "theirs")
            self.blocked("its own Caddy", file)
            (self.root / file).unlink()
        self.put("etc/caddy/Caddyfile", "ours")
        self.put("etc/ai-workspace/caddy.env", "APP_HOST=work.example.com\n")
        self.put("var/lib/ai-workspace-update/installed", "install\ncaddy\n")
        self.ready("the Cloudflare token is already on this server")

    def test_docker_ce_is_used_as_it_is(self):
        self.docker_ce()
        output = self.ready("OK           Docker: version 28.5.2 is used as it is", "OK           Docker networks: new ones come from 172.20.0.0/14")
        self.assertNotIn("docker.io", output)

    def test_unusable_docker_flavours(self):
        def reset():
            for name in ("docker", "dockerd", "containerd"):
                self.fakes[name] = None
            self.active.discard("docker")
            self.packages = {"ufw"}
        self.put("snap/bin/docker", "")
        self.blocked("installed as a snap")
        (self.root / "snap/bin/docker").unlink()
        self.packages.add("podman-docker")
        self.fakes["docker"] = "echo 'podman version 4.9.3'"
        self.blocked("the docker command is Podman")
        reset()
        self.fakes["docker"] = DOCKER_CE["docker"]
        self.blocked("without an engine")
        reset()
        self.packages.add("containerd.io")
        self.blocked("containerd runs here without Docker")
        reset()
        self.docker_ce()
        self.fakes["docker"] = self.fakes["docker"].replace("echo 28.5.2", "echo 19.03.13")
        self.blocked("19.03.13 is too old")
        self.fakes["docker"] = DOCKER_CE["docker"].replace("echo 28.5.2", ":")
        self.blocked("version unknown is too old")
        self.docker_ce()
        self.group = "exit 2"
        self.blocked("the docker group is missing")
        del self.group

    def test_address_pools_outside_the_gateway_range_stop_with_the_lines_to_add(self):
        line = '"default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }]'
        # Docker's defaults run on into 192.168.0.0/16, so unset is not enough.
        self.docker_ce(pools="")
        self.assertIn(line, self.blocked("address pools are not set", "fix: create"))
        self.put("etc/docker/daemon.json", '{ "log-driver": "local" }')
        self.assertIn(line, self.blocked("fix: add this line", "stops this server's other containers", "[person] restart Docker"))
        self.put("etc/docker/daemon.json", '{ "default-address-pools": [\n {"base":"10.10.0.0/16","size":24},\n {"base": "172.20.0.0/14", "size": 24}] }')
        self.docker_ce(pools="10.10.0.0/16 172.20.0.0/14 ")
        self.assertIn(line, self.blocked("set to 10.10.0.0/16 172.20.0.0/14", "fix: [person] replace"))
        for pools in ("172.0.0.0/8 ", "172.32.0.0/16 ", "172.16.0.0/11 "):
            self.docker_ce(pools=pools)
            self.blocked("address pools are set to")
        # Right on disk, but not in effect.
        self.put("etc/docker/daemon.json", '{ "default-address-pools": [{"base":"172.18.0.0/16","size":24}] }')
        self.docker_ce(pools="")
        self.blocked("has not been restarted since")
        self.docker_ce(pools="172.18.0.0/16 fd00::/80 ")
        self.ready()

    def test_address_pools_of_the_next_restart_count_too(self):
        self.docker_ce()
        self.daemon_json("192.168.0.0/16")
        self.blocked("address pools are set to 192.168.0.0/16 from its next restart on", "fix: [person] replace")
        self.daemon_json("172.20.0.0/14 10.0.0.0/8")
        self.blocked("set to 172.20.0.0/14 10.0.0.0/8 from its next restart on")
        self.put("etc/docker/daemon.json", '{ "log-driver": "local" }')
        self.blocked("address pools are not set", "from its next restart on", "fix: add this line")
        # Unless they are on its command line, which stays.
        self.fakes["pgrep"] = "echo 7 /usr/bin/dockerd --default-address-pool=base=172.20.0.0/14,size=24"
        self.ready()

    def test_turning_the_firewall_on_keeps_ssh_and_what_already_runs_reachable(self):
        # Ubuntu's ssh.socket listens on ports sshd -T does not know, and a
        # session can still use a port that is no longer configured.
        self.active.add("ssh.socket")
        self.ssh_socket = "0.0.0.0:2222 (Stream)"
        self.connections = "echo '0 0 203.0.113.5:2200 198.51.100.7:5000 users:((\"sshd\",pid=71,fd=4))'"
        self.listening += [("tcp", "0.0.0.0:25", "master", 5), ("tcp", "[::]:25", "master", 5), ("udp", "0.0.0.0:51820", None, 0),
                           ("tcp", "127.0.0.1:5432", "postgres", 6), ("tcp", "0.0.0.0:8080", "docker-proxy", 7)]
        output = self.ready("allows SSH on 22 2200 2222, 80 and 443", "25/tcp master", "51820/udp a system service")
        for hidden in ("5432", "8080", "68/udp"):
            self.assertNotIn(hidden, output)

    def test_a_new_firewall_keeps_another_program_on_the_workbench_s_loopback_ports(self):
        """They may share 3000 and 3002, as the workbench is on loopback there. Its own listeners need no rule."""
        self.listening += [("tcp", "203.0.113.5:3000", "grafana", 81), ("tcp", "[2001:db8::5]:3002", "metrics", 82)]
        output = self.ready("OK           Port 3000: free", "OK           Port 3002: free", "keeps open what other programs listen on now:")
        self.assertIn("    3000/tcp grafana\n", output)
        self.assertIn("    3002/tcp metrics\n", output)
        self.setUp()
        self.finished_before_the_record()
        self.fakes["ufw"] = "case \"$*\" in status) echo 'Status: inactive' ;; esac"
        output = self.run_installer("--check").stdout
        self.assertIn("turns ufw on", output)
        self.assertNotRegex(output, r"    300[02]/tcp|    3081/tcp")

    def test_an_unknown_ssh_port_never_gets_a_firewall(self):
        self.listening = []
        self.fakes["sshd"] = ":"
        self.blocked("SSH port could not be determined")

    def ufw(self, status, rules):
        self.fakes["ufw"] = f"case \"$*\" in status) echo 'Status: {status}' ;; *) cat <<'E'\nAdded user rules (see 'ufw status' for running firewall):\n{rules}\nE\n;; esac"

    def firewalld(self, services="ssh http https", zones="public (default)\n  interfaces: eth0", ports="", rules="", **others):
        """The default zone "public", and other zones by their services."""
        listing = lambda name, services, ports="", rules="", target="default": (
            f"--zone={name}\\ --list-all) echo '{name} (active)\n  target: {target}\n  services: {services}\n  ports: {ports}\n  rich rules:\n{rules}' ;;\n")
        self.fakes["firewall-cmd"] = (f"case \"$*\" in --get-active-zones) echo '{zones}' ;; --get-default-zone) echo public ;;\n"
                                      + listing("public", services, ports, rules)
                                      + "".join(listing(name, **({"services": zone} if isinstance(zone, str) else zone)) for name, zone in others.items())
                                      + "--zone=*) echo '  services: ssh' ;; *) exit 1 ;; esac")

    GATEWAY_RULE = "ufw allow from 172.16.0.0/12 to any port 3081 proto tcp"

    def test_an_active_ufw_only_gets_what_is_missing(self):
        self.ufw("active", "ufw allow 2222/tcp\nufw allow 443/tcp")
        output = self.ready("ufw is active and stays as it is", "ufw allow 80/tcp", self.GATEWAY_RULE)
        self.assertNotIn("ufw allow 443/tcp", output)
        self.assertNotIn("SSH", output)
        self.ufw("active", "ufw allow 443/tcp\nufw allow 80/tcp\n" + self.GATEWAY_RULE)
        self.ready("OK           Firewall: ufw is active")
        # The worker refuses the internet itself, so no rule for its port is judged.
        self.ufw("active", "ufw allow 443/tcp\nufw allow 80/tcp\nufw allow 3081\n" + self.GATEWAY_RULE)
        self.ready("OK           Firewall: ufw is active")

    def listed(self, *rules, options=()):
        """One warning shows the owner's rules word for word. Nothing suggests to change them, and nothing stops."""
        output = self.ready(options=options)
        self.assertEqual(output.count("WARN         Firewall rules:"), 1, output)
        item = re.split(r"\n(?=\S|\n)", output[output.index("WARN         Firewall rules:"):])[0]
        for rule in rules:
            self.assertIn(f"                 {rule}\n", item)
        for text in ("cannot tell whether they block the workbench's ports: 80 and 443 from outside, 3081 from session containers",
                     "tests 3081 from a container", "nc -zvw5 work.example.com 80; nc -zvw5 work.example.com 443"):
            self.assertIn(text, item)
        firewall = "\n".join(line for part in re.split(r"\n(?=\S|\n)", output) if " Firewall" in part.split(":")[0] for line in part.splitlines())
        self.assertNotRegex(firewall, r"(?i)\b(delete|remove|disable|change|fix|prepend|insert)\b")
        return output

    def test_rules_that_deny_are_shown_and_never_judged(self):
        """The owner's business, whatever they cover: F25, F27, F28 and F29 were all wrong guesses about that."""
        allowed = ["ufw allow 80/tcp", "ufw allow 443/tcp", self.GATEWAY_RULE]
        for rules in (["ufw deny OpenSSH"], ["ufw deny 443/tcp", "ufw deny 3081/tcp"], ["ufw deny 5432"], ["ufw reject 5432/tcp comment 'not for \"them\"'"],
                      ["ufw deny from 0.0.0.0/1 to any port 443", "ufw deny from 198.51.100.7"], ["ufw deny out 25/tcp", "ufw route deny 443/tcp"]):
            for order in (rules + allowed, allowed + rules):
                with self.subTest(order=order):
                    self.ufw("active", "\n".join(order))
                    self.listed(*rules)
        self.ufw("active", "\n".join(allowed) + "\nufw limit 2222/tcp")
        self.assertNotIn("Firewall rules", self.ready("OK           Firewall: ufw is active"))
        self.active.add("firewalld")
        self.ufw("inactive", "")
        zones = "docker\n  interfaces: docker0\npublic (default)\n  interfaces: eth0\nhome\n  interfaces: eth2"
        for rule in ('rule port port="5432" protocol="tcp" reject', 'rule family="ipv4" source address="0.0.0.0/0" service name="https" drop',
                     'rule service name="https" reject type="icmp-port-unreachable"'):
            with self.subTest(rule=rule):
                self.firewalld(zones=zones, rules="\t" + rule)
                self.listed("zone public: " + rule)
                self.firewalld(zones=zones, home={"services": "ssh", "rules": "\t" + rule})
                self.listed("zone home: " + rule)

    def test_a_rule_the_owner_has_is_not_replaced_by_one_of_ours(self):
        """ufw keeps one per port: "ufw allow 443/tcp" turns "ufw deny 443/tcp" into an allow, and drops a log or a comment."""
        for rule in ("deny 443/tcp", "reject 443/tcp", "limit 443/tcp", "deny log 443/tcp", "allow log-all 443/tcp", "deny 443/tcp comment 'mine'"):
            with self.subTest(rule=rule):
                self.ufw("active", "ufw " + rule)
                output = self.ready("ufw allow 80/tcp", self.GATEWAY_RULE)
                self.assertNotIn("ufw allow 443/tcp", output)
                if not rule.startswith("allow"):
                    item = re.split(r"\n(?=\S|\n)", output[output.index("WARN         Firewall: ufw has your own rule"):])[0]
                    self.assertIn(f"                 ufw {rule}\n", item)
                    self.assertIn("so the installer adds none there", item)
                    self.assertIn("For this server that means: ", item)
                    self.assertIn("[person] Whether the rule stays is your decision", item)

    def test_saved_rules_that_deny_leave_ufw_off(self):
        """One of them may be about SSH, and turning ufw on would apply it."""
        self.ufw("inactive", "ufw deny 22/tcp\nufw allow 80/tcp")
        output = self.listed("ufw deny 22/tcp")
        self.assertIn("WARN         Firewall rules: ufw is off, and has saved rules that deny connections", output)
        self.assertIn("so the installer leaves it off", output)
        self.assertIn("For this server that means: it stays without a firewall, as it is now", output)
        self.assertNotIn("turns ufw on", output)

    def test_a_rule_with_a_comment_is_the_owners_rule_all_the_same(self):
        self.ufw("active", f"ufw allow 80/tcp comment 'web'\nufw allow 443/tcp comment 'it'\\''s web'\n{self.GATEWAY_RULE}")
        self.ready("OK           Firewall: ufw is active")

    def test_firewalld_counts_in_the_zones_visitors_arrive_in(self):
        self.active.add("firewalld")
        zones = "docker\n  interfaces: docker0\nexternal\n  interfaces: eth0\npublic (default)\n  interfaces: eth1"
        self.firewalld(zones=zones, external="ssh")
        item = self.blocked("firewalld is active")
        self.assertIn("--permanent --zone=external --add-service=http\n", item)
        self.assertIn("--permanent --zone=external --add-service=https\n", item)
        self.assertNotIn("--zone=public", item)
        self.firewalld(zones=zones, services="ssh", external="http https ssh")
        self.ready("OK           Firewall: firewalld is active")
        self.firewalld(zones=zones, services="ssh", external={"services": "", "target": "ACCEPT"})
        self.ready("OK           Firewall: firewalld is active")
        # An interface with a public address takes visitors too; private ones and those in no zone's list do not change that.
        self.fakes["ip"] = """case $2 in route) echo 'default via 10.0.0.1 dev eth0' ;; *) echo '2: eth0    inet 10.0.0.5/24 scope global eth0'
echo '3: eth1    inet 203.0.113.5/24 scope global eth1'; echo '4: eth2    inet 192.168.1.5/24 scope global eth2'; echo '4: eth2    inet6 fd00::5/64 scope global eth2' ;; esac"""
        zones += "\nhome\n  interfaces: eth2"
        self.firewalld(zones=zones, services="ssh", external="http https")
        item = self.blocked("--zone=public --add-service=https")
        self.assertNotIn("--zone=external", item)
        self.assertNotIn("--zone=home", item)
        self.firewalld(zones=zones, external="http https")
        self.ready("OK           Firewall: firewalld is active")
        # In no zone means in the default one.
        self.firewalld(zones="docker\n  interfaces: docker0", services="ssh")
        self.blocked("--zone=public --add-service=http")

    def test_firewalld_is_not_touched_and_its_rules_are_printed(self):
        self.active.add("firewalld")
        self.firewalld(services="ssh")
        item = self.blocked("firewalld is active, and the installer does not change it")
        wanted = 'rule family="ipv4" source address="172.16.0.0/12" port port="3081" protocol="tcp" accept'
        for rule in ("--add-service=http", "--add-service=https", f"--add-rich-rule='{wanted}'", "--reload", "--no-firewall"):
            self.assertIn(rule, item)
        self.firewalld()
        self.assertNotIn("--add-service", self.blocked("--add-rich-rule="))
        self.firewalld(rules="\t" + wanted)
        self.ready("OK           Firewall: firewalld is active")
        self.firewalld(services="ssh", ports="80/tcp 443/tcp", zones="docker\n  interfaces: docker0\npublic\n  interfaces: eth0")
        self.ready("OK           Firewall: firewalld is active")

    def test_other_packet_filters_need_the_owners_word(self):
        chain = "table inet mine {\n\tchain input {\n\t\ttype filter hook input priority filter; policy %s;\n\t\t%s\n\t}\n}"
        rules = {"policy": chain % ("drop", "tcp dport 22 accept"), "rule": chain % ("accept", "tcp dport 9000 counter packets 0 bytes 0 drop")}
        for text in rules.values():
            self.fakes["nft"] = f"cat <<'E'\n{text}\nE"
            item = self.blocked("the nftables chain inet mine input", "ip saddr 172.16.0.0/12 tcp dport 3081 accept")
            self.assertIn("--no-firewall", item)
            self.ready("WARN         Firewall: left to you", options=["--no-firewall"])
        # Blocking single addresses is not a firewall.
        self.fakes["nft"] = "cat <<'E'\n" + (chain % ("accept", "ip saddr @banned drop")) + "\n" + (
            chain % ("accept", "tcp dport 22 reject")).replace("mine", "f2b-table") + "\nE"
        self.ready("turns ufw on")
        self.fakes["nft"] = None
        self.fakes["iptables-save"] = "echo ':INPUT DROP [0:0]'"
        self.blocked("iptables rule for incoming connections")
        self.fakes["iptables-save"] = ":"
        self.active.add("nftables")
        self.blocked("the nftables service")

    def test_a_firewall_left_to_the_owner_is_not_even_looked_at(self):
        for tool in ("ufw", "nft", "iptables-save", "sshd"):
            self.fakes[tool] = "exit 1"
        self.ready("WARN         Firewall: left to you (--no-firewall)", "TCP 3081 from session containers (172.16.0.0/12)",
                   "tests 3081 from a container", "nc -zvw5 work.example.com 443", options=["--no-firewall"])
        # A choice outlives the run that made it.
        self.put("var/lib/ai-workspace-update/installed", "install\nno-firewall\n")
        self.ready("WARN         Firewall: left to you (--no-firewall)")

    def test_reboots(self):
        self.ready("WILL CHANGE  Security updates: install themselves, without reboots", options=["--no-auto-reboot"])
        own = "etc/apt/apt.conf.d/99own"
        self.put(own, 'Unattended-Upgrade::Automatic-Reboot "false";\n')
        self.ready("rebooting for them stays as this server sets it (false)")
        self.put(own, 'Unattended-Upgrade {\n  Automatic-Reboot "true";\n}\n')
        self.ready("stays as this server sets it (true)")
        self.ready("WARN         Security updates: this server already reboots", options=["--no-auto-reboot"])
        self.put(own, 'APT::Periodic::Unattended-Upgrade "0";\n')
        self.ready("WARN         Security updates: switched off")
        (self.root / own).unlink()
        self.put("etc/apt/apt.conf.d/52ai-workspace-upgrades", 'Unattended-Upgrade::Automatic-Reboot "true";\n')
        self.ready("OK           Security updates: as an earlier install set them")

    def test_dns(self):
        self.dns["work.example.com"] = "198.51.100.7"
        item = self.blocked("DNS of work.example.com: points to 198.51.100.7")
        self.assertIn("add --public-ip 198.51.100.7", item)
        self.assertIn("[person]", item)
        self.ready(options=["--skip-dns-check"])
        self.dns["preview.example.com"] = "198.51.100.7"
        self.ready(options=["--public-ip", "198.51.100.7"])
        # One right address does not make up for a wrong one.
        self.dns = {"work.example.com": "203.0.113.5 198.51.100.7", "preview.example.com": "203.0.113.5"}
        self.blocked("points to 198.51.100.7, which")
        for address in ("104.21.4.9", "172.67.1.1", "2606:4700::6810:1"):
            self.dns = {"work.example.com": "203.0.113.5", "preview.example.com": address}
            item = self.blocked(f"DNS of *.preview.example.com: goes through Cloudflare's proxy ({address})")
            self.assertIn("DNS only", item)
        self.dns = {"work.example.com": "104.15.0.1", "preview.example.com": "203.0.113.5"}
        self.blocked("points to 104.15.0.1")  # just outside Cloudflare's range
        # Records made a moment ago may not resolve yet, which only warns.
        self.dns = {}
        output = self.ready("WARN         DNS of work.example.com: does not resolve yet. Certificates do not wait for it", "work.example.com A 203.0.113.5")
        self.assertEqual(output.count("[person]"), 2)
        self.dns = {"work.example.com": "127.0.1.1", "preview.example.com": "203.0.113.5"}
        self.ready("WARN         DNS of work.example.com: is answered by this server's own /etc/hosts")

    def test_a_missing_token_stops_before_anything_is_installed(self):
        item = self.blocked("a Cloudflare API token is missing", token=None)
        self.assertIn("[person]", item)
        self.assertIn("tokens/verify", item)

    ACCOUNTS = {"workspace": "/var/lib/ai-workspace", "workspace-worker": "/var/lib/workspace-worker",
                "workspace-runner": "/var/lib/workspace-runner", "caddy": "/var/lib/caddy"}

    def accounts(self, kind, *names):
        setattr(self, kind, "case $2 in %sdocker) [[ $1 == group && -n %r ]] && echo docker:x:999: || exit 2 ;; *) exit 2 ;; esac" % (
            "".join(f"{name}) echo {name}:x:1000:1000::{self.ACCOUNTS[name]}:/bin/bash ;; " for name in names), self.fakes.get("dockerd") or ""))

    def finished_before_the_record(self):
        """What the installer and updater of 90d4536, the last before the record, leave once they finished."""
        self.docker_ce()
        for kind in ("passwd", "group"):
            self.accounts(kind, *self.ACCOUNTS)
        deploy = Path(__file__).resolve().parent.parent / "deploy"
        for name in self.ACCOUNTS:
            unit = name.replace("workspace", "ai-workspace", 1) + ".service"
            text = (deploy / unit).read_text()
            self.put(f"opt/ai-workspace/current/deploy/{unit}", text)
            self.put(f"etc/systemd/system/{unit}", text.replace("/opt/ai-workspace/bin/node", "/usr/bin/node"))
        for path, text in {
            "opt/ai-workspace/source/deploy/install.sh": "", "opt/ai-workspace/current/deploy/update.sh": "", "var/lib/ai-workspace-update/lock": "",
            "etc/ai-workspace/app.env": "WORKER_TOKEN=x\nAPP_ORIGIN=https://work.example.com\nPREVIEW_ORIGIN=https://preview.example.com\n",
            "etc/ai-workspace/worker.env": "WORKER_TOKEN=x\n", "etc/ai-workspace/caddy.env": "APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\n",
            "etc/caddy/Caddyfile": "", "usr/local/bin/caddy": "", "var/lib/ai-workspace/workbench/workbench.sqlite": "", "var/lib/workspace-worker/login": "",
            "etc/apt/apt.conf.d/52ai-workspace-upgrades": 'Unattended-Upgrade::Automatic-Reboot "true";\n',
        }.items():
            self.put(path, text)
        self.pids = {"caddy": 10, "ai-workspace": 11, "ai-workspace-worker": 12}
        self.listening += [("tcp", "*:80", "caddy", 10), ("tcp", "*:443", "caddy", 10), ("tcp", "127.0.0.1:3000", "node", 11), ("tcp", "0.0.0.0:3081", "node", 12)]
        self.ufw("active", "ufw allow OpenSSH\nufw allow 80/tcp\nufw allow 443/tcp\n" + self.GATEWAY_RULE)

    def test_an_account_is_ours_only_with_a_record_of_making_it(self):
        """workspace-worker gets control of the server through Docker, so its name and home prove nothing."""
        for name in self.ACCOUNTS:
            for kind, words in (("passwd", f"the user {name} exists"), ("group", f"the group {name} exists")):
                with self.subTest(name, kind=kind):
                    self.setUp()
                    self.accounts(kind, name)
                    self.blocked(words, "prints nothing")
                    # An interrupted install knows its own, and still nobody else's.
                    self.put("opt/ai-workspace/source/deploy/install.sh", "")
                    self.put("var/lib/ai-workspace-update/installed", "install\n")
                    self.blocked(words)
                    self.put("var/lib/ai-workspace-update/installed", f"install\nuser {name}\n")
                    self.ready()

    def test_only_a_finished_installation_from_before_the_record_is_known_without_it(self):
        self.finished_before_the_record()
        self.ready()
        # A later run of this installer records only what it adds itself.
        self.put("var/lib/ai-workspace-update/installed", "no-firewall\n")
        self.ready()
        # What anybody can have without one, or an install that never finished leaves.
        for missing in ("etc/ai-workspace/app.env", "etc/ai-workspace/worker.env", "opt/ai-workspace/current", "etc/systemd/system/ai-workspace-worker.service"):
            with self.subTest(missing):
                self.setUp()
                self.finished_before_the_record()
                path = self.root / missing
                shutil.rmtree(path) if path.is_dir() else path.unlink()
                output, blocked = self.check()
                for words in ("the user workspace-worker exists (id ", "and this installer did not make it", "[person] your choice: rename it", "already here, and not made by this installer"):
                    self.assertIn(words, output)
        # Nor is its worker somebody's whose unit runs as another account.
        for unit, line in (("ai-workspace-worker", "User=workspace-worker"), ("ai-workspace-worker", "Description=AI Workspace"), ("ai-workspace-runner", "User=workspace-runner")):
            self.setUp()
            self.finished_before_the_record()
            file = self.root / f"etc/systemd/system/{unit}.service"
            file.write_text(file.read_text().replace(line, line.split("=")[0] + "=other"))
            self.assertIn(f"the user {unit.removeprefix('ai-')} exists", self.check()[0])

    def test_a_checkout_proves_nothing(self):
        self.accounts("passwd", "workspace-worker")
        self.put("opt/ai-workspace/source/deploy/install.sh", "")
        output, blocked = self.check()
        self.assertEqual(len(blocked), 2, output)
        self.assertIn("the user workspace-worker exists (id ", output)
        self.assertIn("opt/ai-workspace", blocked[1])
        # Nor does the record of only a deploy key, which comes before any check.
        self.put("var/lib/ai-workspace-update/installed", f"directory {self.root}/var/lib/ai-workspace-update\n")
        self.assertEqual(len(self.check()[1]), 2)

    def test_members_of_a_docker_group_from_before_do_not_get_docker(self):
        self.group = "[[ $2 == docker ]] && echo docker:x:999:alice || exit 2"
        self.blocked("there is a docker group, whose members would control this server", "it lists ", "[person] your choice", "look: getent group docker")
        self.put("var/lib/ai-workspace-update/installed", "docker\n")
        self.ready()

    def test_services_of_the_same_name_are_not_replaced(self):
        self.put("etc/systemd/system/ai-workspace-worker.service", "theirs")
        self.blocked("not made by this installer: ", "ai-workspace-worker.service")

    def test_names_that_cannot_work(self):
        self.put("var/lib/ai-workspace-update/installed", "install\n")
        self.put("etc/ai-workspace/app.env", "WORKER_TOKEN=x\nAPP_ORIGIN=https://old.example.com\n")
        self.blocked("already has the workbench with old.example.com")
        # Previews keep their name too, in the application and in Caddy.
        app = "WORKER_TOKEN=x\nAPP_ORIGIN=https://work.example.com\nPREVIEW_ORIGIN=https://%s\n"
        self.put("etc/ai-workspace/app.env", app % "old.example.net")
        self.blocked("already has the workbench with old.example.net", "--app work.example.com --preview old.example.net")
        self.put("etc/ai-workspace/app.env", app % "preview.example.com")
        self.put("etc/ai-workspace/caddy.env", "APP_HOST=work.example.com\nPREVIEW_HOST=old.example.net\n")
        self.blocked("already has the workbench with old.example.net")
        self.put("etc/ai-workspace/caddy.env", "APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\n")
        self.ready()
        (self.root / "etc/ai-workspace/caddy.env").unlink()
        (self.root / "etc/ai-workspace/app.env").unlink()
        self.blocked("every name belongs to a preview", options=["--app", "a.preview.example.com"])

    def test_directories_that_are_somebody_elses_are_never_taken_over(self):
        for path in ("opt/ai-workspace/mine", "etc/ai-workspace/app.env", "var/lib/ai-workspace/mine", "var/lib/workspace-worker/mine",
                     "var/lib/workspace-executions/mine", "var/lib/workspace-repositories/mine", "var/lib/workspace-runner/mine", "var/lib/caddy/mine"):
            with self.subTest(path):
                self.put(path, "")
                self.blocked("already here, and not made by this installer: " + str((self.root / path).parent))
                shutil.rmtree((self.root / path).parent)
        with self.subTest("a directory that cannot be read"):
            (self.root / "opt/ai-workspace").mkdir()
            self.fakes["find"] = f'[[ $1 != *opt/ai-workspace ]] || exit 1'
            self.blocked("already here, and not made by this installer: ")
            del self.fakes["find"]
            self.ready()
            (self.root / "opt/ai-workspace").rmdir()
        # An interrupted install finds its own, and the deploy key may come first.
        self.put("etc/ai-workspace/deploy-key", "")
        self.ready()
        self.put("var/lib/ai-workspace/x", "")
        self.put("var/lib/ai-workspace-update/installed", f"directory {self.root}/var/lib/ai-workspace\n")
        self.ready()

    def test_an_interrupted_docker_setup_is_finished(self):
        self.docker_ce(pools="")
        self.packages.add("docker.io")
        self.put("etc/docker/daemon.json", '{ "default-address-pools": [{ "base": "172.20.0.0/14", "size": 24 }] }')
        record = "install\ndocker\ndaemon.json pending\n"
        self.put("var/lib/ai-workspace-update/installed", record)
        self.ready("WILL CHANGE  Docker networks: restarts Docker, which an interrupted install left")
        # Once restarted, what Docker runs with counts, not what its file says.
        self.put("var/lib/ai-workspace-update/installed", record + "daemon.json\n")
        self.blocked("Docker has not been restarted since")

    def test_a_running_installation_can_run_the_installer_again(self):
        """With what earlier versions left: no record, and things they only warned about."""
        self.finished_before_the_record()
        self.docker_ce(pools="")
        (self.root / "etc/docker/daemon.json").unlink()
        self.dns = {"work.example.com": "198.51.100.7", "preview.example.com": "198.51.100.7"}
        output = self.ready("WARN         Docker networks", "WARN         DNS of work.example.com", "OK           Port 3081")
        self.assertNotIn("WILL CHANGE", output)


@unittest.skipUnless(os.name != "nt" and shutil.which("bash") and shutil.which("git"), "Installer runs on a Linux host")
class ExistingServerTests(InstallerHost):
    """What the install changes on a server that already runs other things, and how it is taken back."""

    LOGGED = """
for tool in apt-get systemctl useradd; do eval "$tool() { if [[ \\$1 == show ]]; then docker_unit \\"\\$@\\"; else echo \\"$tool \\$*\\" >> \\"$FIXTURE_ROOT/calls\\"; fi; }"; done
id() { case $1 in workspace|workspace-worker|caddy) grep -qsx "useradd.* $1" "$FIXTURE_ROOT/calls" ;; *) return 0 ;; esac; }
"""
    NO_FIREWALL = LOGGED + """
ss() { case $1 in -Hlntup) echo 'tcp LISTEN 0 1 0.0.0.0:2222 0.0.0.0:* users:(("sshd",pid=7,fd=3))'; echo 'tcp LISTEN 0 1 0.0.0.0:25 0.0.0.0:* users:(("master",pid=8,fd=3))' ;; esac; }
sshd() { echo 'port 2222'; }
nft() { :; }
iptables-save() { :; }
ufw() {
    case "$*" in
        status*) echo 'Status: inactive' ;;
        'show added') cat "$FIXTURE_ROOT/ufw" 2>/dev/null || true ;;
        allow*) echo "ufw $*" >> "$FIXTURE_ROOT/ufw" ;;
        '--force enable') cp "$FIXTURE_ROOT/ufw" "$FIXTURE_ROOT/ufw-when-enabled" ;;
    esac
}
"""
    # None yet; apt-get brings it.
    NO_DOCKER = """
unset -f docker dockerd
dpkg-query() { printf 'installed %s\\n' ca-certificates curl git openssh-client python3 sqlite3 xz-utils unattended-upgrades; [[ ! -e $FIXTURE_ROOT/docker-installed ]] || echo installed docker.io; }
command() { if [[ $1 == -v && $2 =~ ^(docker|dockerd|containerd)$ ]]; then [[ -e $FIXTURE_ROOT/docker-installed && $2 != containerd ]] && echo "$2"; else builtin command "$@"; fi; }
docker() { case "$*" in version*) echo 28.5.2 ;; info*Pools*) echo '172.20.0.0/14 ' ;; info*RootDir*) echo /var/lib/docker ;; image\ ls*) echo agent-image ;; esac; }
getent() { case "$1 $2" in ahostsv4*) echo '203.0.113.5 STREAM' ;; 'group docker') [[ -e $FIXTURE_ROOT/docker-installed ]] && echo docker:x:999: || return 2 ;; *) return 2 ;; esac; }
apt-get() { echo "apt-get $*" >> "$FIXTURE_ROOT/calls"; [[ $* != *docker.io* ]] || touch "$FIXTURE_ROOT/docker-installed"; }
"""

    def record(self):
        return (self.root / "var/lib/ai-workspace-update/installed").read_text().splitlines()

    def calls(self):
        return (self.root / "calls").read_text()

    def upgrades(self):
        return (self.root / "etc/apt/apt.conf.d/52ai-workspace-upgrades").read_text()

    def test_an_installed_docker_is_neither_replaced_configured_nor_restarted(self):
        result = self.install("--channel", "main", stubs=self.LOGGED)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("apt-get", self.calls(), "Every package was there already")
        self.assertFalse(re.search(r"systemctl .*(restart|enable --now) docker", self.calls()))
        self.assertFalse((self.root / "etc/docker").exists())
        self.assertNotIn("docker", self.record())
        self.assertIn("BUILD_CACHE_LIMIT=off\n", (self.config / "worker.env").read_text(), "Its build cache is its owner's")

    def test_without_docker_it_brings_its_own_once(self):
        stubs = self.LOGGED + self.NO_DOCKER
        result = self.install("--channel", "main", stubs=stubs)
        self.assertEqual(result.returncode, 0, result.stderr)
        install = next(line for line in self.calls().splitlines() if " install " in line)
        self.assertTrue(install.endswith("install -y --no-remove docker.io"), install)
        self.assertIn("172.20.0.0/14", (self.root / "etc/docker/daemon.json").read_text())
        self.assertEqual(self.calls().count("systemctl restart docker"), 1)
        self.assertNotIn("BUILD_CACHE_LIMIT", (self.config / "worker.env").read_text())
        self.assertIn("docker", self.record())
        # The owner may configure it from then on.
        (self.root / "etc/docker/daemon.json").unlink()
        self.assertEqual(self.install("--channel", "main", stubs=stubs).returncode, 0)
        self.assertEqual(self.calls().count("systemctl restart docker"), 1)
        self.assertFalse((self.root / "etc/docker/daemon.json").exists())

    def test_an_install_interrupted_before_dockers_restart_restarts_it_once(self):
        stubs = self.LOGGED + self.NO_DOCKER
        failing = stubs + 'systemctl() { echo "systemctl $*" >> "$FIXTURE_ROOT/calls"; docker_unit "$@"; [[ $* != "restart docker" ]]; }\n'
        self.assertNotEqual(self.install("--channel", "main", stubs=failing).returncode, 0)
        self.assertTrue((self.root / "etc/docker/daemon.json").exists())
        for _ in range(2):
            self.assertEqual(self.install("--channel", "main", stubs=stubs).returncode, 0)
            self.assertEqual(self.calls().count("systemctl restart docker"), 2, "The one that failed, and one more")

    def test_directories_are_recorded_only_when_the_installer_makes_them(self):
        (self.root / "var/lib/workspace-repositories").mkdir(parents=True)
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        made = {line.split(" ", 1)[1] for line in self.record() if line.startswith("directory ")}
        self.assertEqual(made, {str(self.root / path) for path in (
            "opt/ai-workspace", "etc/ai-workspace", "var/lib/ai-workspace", "var/lib/workspace-worker", "var/lib/workspace-executions",
            "var/lib/workspace-runner", "var/lib/ai-workspace-update", "var/lib/caddy")})

    def test_the_deploy_key_may_come_first_and_its_directory_is_recorded(self):
        prepared = self.prepare()
        result = subprocess.run(**{**prepared, "args": prepared["args"][:2] + ["deploy-key"]}, capture_output=True)
        self.assertEqual((result.returncode, result.stdout), (0, "ssh-ed25519 AAAAhost\n"), result.stderr)
        self.assertIn(f"directory {self.config}", self.record())
        self.assertEqual(self.install("--channel", "main").returncode, 0)

    def test_an_interrupted_install_still_knows_its_own_docker(self):
        stubs = self.LOGGED + self.NO_DOCKER
        self.assertEqual(self.install(stubs=stubs).returncode, 1, "It stops for want of a release, after installing Docker")
        self.assertIn("docker", self.record())
        self.assertFalse((self.root / "etc/docker/daemon.json").exists())
        self.assertEqual(self.install("--channel", "main", stubs=stubs).returncode, 0)
        self.assertIn("172.20.0.0/14", (self.root / "etc/docker/daemon.json").read_text())

    def test_a_new_firewall_opens_the_real_ssh_port_and_what_runs_before_it_is_on(self):
        result = self.install("--channel", "main", stubs=self.NO_FIREWALL)
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = ["ufw allow 2222/tcp", "ufw allow 25/tcp", "ufw allow 80/tcp", "ufw allow 443/tcp",
                    "ufw allow from 172.16.0.0/12 to any port 3081 proto tcp"]
        self.assertEqual((self.root / "ufw-when-enabled").read_text().splitlines(), expected)
        self.assertEqual([line for line in self.record() if line.startswith("ufw")], [*expected, "ufw enabled"])

    def test_rules_the_owner_already_had_are_not_recorded_as_ours(self):
        (self.root / "ufw").write_text("ufw allow 2222/tcp comment 'SSH'\nufw allow 443/tcp\n")  # adding one again would drop its comment
        self.assertEqual(self.install("--channel", "main", stubs=self.NO_FIREWALL).returncode, 0)
        self.assertNotIn("ufw allow 443/tcp", self.record())
        self.assertIn("ufw allow 80/tcp", self.record())
        self.assertNotIn("ufw allow 2222/tcp", self.record())
        self.assertEqual((self.root / "ufw").read_text().count("2222"), 1)

    def test_rules_that_deny_are_not_replaced_and_keep_ufw_off(self):
        (self.root / "ufw").write_text("ufw deny 443/tcp\n")
        active = self.NO_FIREWALL.replace("Status: inactive", "Status: active")
        result = self.install("--channel", "main", stubs=active)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "ufw").read_text().splitlines(),
                         ["ufw deny 443/tcp", "ufw allow 80/tcp", "ufw allow from 172.16.0.0/12 to any port 3081 proto tcp"])
        # Shown with the checks, as the rule ours would replace and as one that denies, and where a test from outside may fail for it.
        self.assertEqual(result.stdout.count("    ufw deny 443/tcp\n"), 3)
        self.assertIn("Not tested: whether ports 80 and 443 can be reached from outside", result.stdout)
        self.assertIn("    nc -zvw5 work.example.com 80; nc -zvw5 work.example.com 443\n", result.stdout)
        self.assertNotIn("is running at", result.stdout)
        (self.root / "ufw").write_text("ufw deny 22/tcp\n")
        self.assertEqual(self.install("--channel", "main", stubs=self.NO_FIREWALL).returncode, 0)
        self.assertEqual((self.root / "ufw").read_text(), "ufw deny 22/tcp\n")
        self.assertFalse((self.root / "ufw-when-enabled").exists())

    # Docker's networks and containers as files, whose names are the IDs and which hold the words they were made with.
    # A listing goes by the filters it is given, and by nothing else. GATEWAY is what the test's container does.
    GATEWAY_TEST = NO_FIREWALL.replace("Status: inactive", "Status: active") + """
held() { # net|container, then the words of the listing
    local kind=$1 file word made
    shift
    for file in "$FIXTURE_ROOT/$kind" "$FIXTURE_ROOT/$kind"-*; do
        [[ -e $file ]] || continue
        made=" $(<"$file") "
        for word in "$@"; do
            case $word in
                name=*) [[ $made == *"${word#name=}"* ]] || continue 2 ;;
                label=*) [[ $made == *" --label ${word#label=} "* ]] || continue 2 ;;
            esac
        done
        echo "${file##*/}"
    done
}
docker() {
    case "$*" in
        version*) echo 28.5.2 ;; info*Pools*) echo '172.20.0.0/14 ' ;; info*RootDir*) echo /var/lib/docker ;; 'image ls'*) echo agent-image ;;
        'network create'*) [[ ! -e $FIXTURE_ROOT/net ]] || { echo 'already exists' >&2; return 1; }; NETWORK ; echo "$*" > "$FIXTURE_ROOT/net" ;;
        run*) echo "$*" > "$FIXTURE_ROOT/container"; GATEWAY ;;
        'rm --force'*|'network rm'*)
            [[ $1 == rm || ! -e $FIXTURE_ROOT/busy ]] || { command rm "$FIXTURE_ROOT/busy"; return 1; }
            for id in "${@:3}"; do command rm "$FIXTURE_ROOT/$id"; done ;;
        'ps --all'*) held container "$@" ;;
        'network ls'*) held net "$@" ;;
    esac
}
"""

    def gateway(self, does, network=":", extra=""):
        result = self.install("--channel", "main", stubs=self.GATEWAY_TEST.replace("GATEWAY", does).replace("NETWORK", network) + extra)
        self.assertFalse((self.root / "net").exists(), "The test's network stays")
        self.assertFalse((self.root / "container").exists(), "The test's container stays")
        return result

    def test_session_containers_that_cannot_reach_the_gateway_fail_the_install_until_they_can(self):
        (self.root / "ufw").write_text("ufw deny 3081\nufw deny OpenSSH\n")
        for does, cause in (("echo 'curl: (28) Connection timed out' >&2; return 28", "Likely cause: this server's firewall"),
                            ("echo 'curl: (7) Failed to connect' >&2; return 7", "must let in TCP 3081 from 172.16.0.0/12"),
                            ("echo 'curl: (52) Empty reply from server' >&2; return 52", "WORKER_PEERS must be 172.16.0.0/12"),
                            ("echo 'curl: (6) Could not resolve host' >&2; return 6", "which agents need: curl: (6)")):
            with self.subTest(does):
                result = self.gateway(does)
                self.assertEqual(result.returncode, 1)
                for text in (cause, "a container cannot reach the worker's gateway (port 3081)", "    ufw deny 3081\n    ufw deny OpenSSH\n", does.split("'")[1],
                             "run the installer again with the same options"):
                    self.assertIn(text, result.stderr)
                self.assertNotRegex(result.stdout + result.stderr, "Finish setup|ufw delete")
        (self.root / "ufw").write_text("ufw deny OpenSSH\n")
        result = self.gateway(":")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Tested: a container reaches the worker's gateway", result.stdout)

    def test_the_gateway_test_is_made_as_sessions_are_and_found_by_a_purge(self):
        result = self.gateway('cp "$FIXTURE_ROOT/container" "$FIXTURE_ROOT/net" "$FIXTURE_ROOT/etc/"; '
                              'flock -n "$FIXTURE_ROOT/var/lib/ai-workspace-update/lock" true || echo locked > "$FIXTURE_ROOT/etc/locked"')
        self.assertEqual(result.returncode, 0, result.stderr)
        label = self.gateway_test_names()[1]
        self.assertIn(label, (self.root / "etc/net").read_text())
        container = (self.root / "etc/container").read_text()
        self.assertEqual((self.root / "etc/locked").read_text(), "locked\n", "Another run or an update could take the container away")
        for option in (label, "--rm", "--network workbench-gateway-test-", "--add-host host.docker.internal:host-gateway", "http://host.docker.internal:3081"):
            self.assertIn(option, container)

    def test_only_the_worker_itself_answers_the_gateway_test(self):
        """Docker can give every container a proxy, and this shell may have one: their answer says nothing about the worker."""
        answers = r"""[[ " $* " == *" --noproxy * "* ]] || { echo '403 from the proxy'; return 0; }; echo 'curl: (28) Connection timed out' >&2; return 28"""
        result = self.gateway(answers)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("a container cannot reach the worker's gateway (port 3081)", result.stderr)
        self.assertNotIn("Tested:", result.stdout)
        result = self.gateway(":", extra="curl() { [[ $* != *:3081* || \" $* \" != *\" --noproxy * \"* ]]; }")
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("does not answer on this server itself", result.stderr)

    def test_a_gateway_test_that_docker_does_not_let_go_of_fails_the_install(self):
        kept = "docker() { case \"$*\" in 'network rm'*) echo 'has active endpoints' >&2; return 1 ;; *) fake_docker \"$@\" ;; esac; }\n"
        silent = "docker() { case \"$*\" in 'network ls'*) [[ ! -e $FIXTURE_ROOT/container && ! -e $FIXTURE_ROOT/net ]] || return 1 ;; *) fake_docker \"$@\" ;; esac; }\n"
        for name, extra, does, said in (("busy", kept, ":", "what the test made in Docker could not be removed"),
                                        ("no answer", silent, ":", "what the test made in Docker could not be removed"),
                                        ("busy, and no connection", kept, "echo 'curl: (28) Connection timed out' >&2; return 28", "a container cannot reach the worker's gateway"),
                                        ("busy, and stopped", kept, "kill -TERM $$; command sleep 1", "may still be in Docker")):
            with self.subTest(name):
                stubs = self.GATEWAY_TEST.replace("GATEWAY", does).replace("NETWORK", ":") + 'eval "fake_docker$(declare -f docker | tail -n +2 | sed \'1s/^/() /\')"\n' + extra
                result = self.install("--channel", "main", stubs=stubs)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(said, result.stderr)
                self.assertRegex(result.stderr, r"may still be in Docker, as workbench-gateway-test-\w{12}\. It is the workbench's own")
                self.assertNotIn("Finish setup", result.stdout)
                # The next run starts with what is left, and is done once Docker lets go.
                result = self.install("--channel", "main", stubs=stubs)
                self.assertEqual(result.returncode, 1)
                self.assertIn("what an earlier test left in Docker could not be removed", result.stderr)
                self.assertEqual(self.gateway(":").returncode, 0)

    def gateway_test_names(self):
        """What the installer calls its test's network and container, and the label of this installation."""
        executions = next(line.split("=", 1)[1] for line in (self.config / "worker.env").read_text().splitlines() if line.startswith("EXECUTION_DIR="))
        installation = hashlib.sha256(executions.encode()).hexdigest()[:12]
        return f"workbench-gateway-test-{installation}", f"--label workbench.installation={installation}"

    def test_the_gateway_test_removes_only_what_has_both_its_name_and_this_installations_label(self):
        self.assertEqual(self.gateway(":").returncode, 0)
        name, label = self.gateway_test_names()
        others = {
            # A session's, of this installation.
            "net-session": f"network create {label} workbench-session", "container-session": f"run --name workbench-session {label} agent",
            # Somebody else's, by the name of the test's.
            "net-theirs": f"network create --label theirs=1 {name}", "container-theirs": f"run --name {name} --label workbench.installation=another agent",
        }
        for file, made in others.items():
            (self.root / file).write_text(made)
        kept = lambda: {file: (self.root / file).read_text() for file in others if (self.root / file).exists()}
        # At the end of a test, after an interruption, and where an earlier test left something.
        self.assertEqual(self.gateway(":").returncode, 0)
        self.assertEqual(kept(), others)
        self.assertNotEqual(self.gateway("kill -TERM $$; command sleep 1").returncode, 0)
        self.assertEqual(kept(), others)
        (self.root / "net").write_text(f"network create {label} {name}")
        (self.root / "container").write_text(f"run --name {name} {label}")
        self.assertEqual(self.gateway(":").returncode, 0)
        self.assertEqual(kept(), others)
        # Docker makes no second network of that name.
        result = self.gateway(":", "echo 'network with that name already exists' >&2; return 1")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Docker says: network with that name already exists", result.stderr)
        self.assertEqual(kept(), others)

    def test_a_gateway_test_that_cannot_run_says_so_and_never_passes(self):
        for does, network, extra, said in (
                ("return 125", ":", "", "Docker could not run the test's container. Not tested"),
                (":", "echo 'pools are full' >&2; return 1", "", "Docker could not make a network for the test. Not tested"),
                (":", ":", "curl() { [[ $* != *:3081* ]]; }", "does not answer on this server itself (port 3081). Not tested")):
            with self.subTest(said):
                result = self.gateway(does, network, extra)
                self.assertEqual(result.returncode, 1)
                self.assertIn(said, result.stderr)
                self.assertNotIn("Tested:", result.stdout)

    def test_the_gateway_test_leaves_nothing_behind_when_it_is_stopped_or_was_killed(self):
        self.assertNotEqual(self.gateway("kill -TERM $$; command sleep 1").returncode, 0)
        # Docker may still be attaching the container when it is asked to remove the network.
        self.assertNotEqual(self.gateway('touch "$FIXTURE_ROOT/busy"; kill -TERM $$; command sleep 1').returncode, 0)
        # Or still be making the network when the installer is stopped, so that a first look finds none.
        late = 'sleep() { [[ ! -e $FIXTURE_ROOT/asked ]] || mv "$FIXTURE_ROOT/asked" "$FIXTURE_ROOT/net"; }\n'
        self.assertNotEqual(self.gateway(":", 'echo "$*" > "$FIXTURE_ROOT/asked"; kill -TERM $$; command sleep 1; return 1', late).returncode, 0)
        self.assertFalse((self.root / "asked").exists())
        name, label = self.gateway_test_names()
        (self.root / "net").write_text(f"network create {label} {name}")
        (self.root / "container").write_text(f"run --name {name} {label} --network {name}")
        self.assertEqual(self.gateway(":").returncode, 0)

    def test_a_firewall_left_to_the_owner_is_never_changed_also_not_by_a_later_run(self):
        self.assertEqual(self.install("--channel", "main", "--no-firewall", stubs=self.NO_FIREWALL).returncode, 0)
        self.assertEqual(self.install("--channel", "main", stubs=self.NO_FIREWALL).returncode, 0)
        self.assertFalse((self.root / "ufw").exists())
        self.assertFalse((self.root / "ufw-when-enabled").exists())

    def test_only_a_new_host_needs_the_repository(self):
        without = ("--channel", "main", "--repo", "")
        result = self.install(*without, stubs=self.LOGGED + self.NO_DOCKER)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("Give --repo", result.stderr)
        self.assertFalse((self.root / "calls").exists(), "It stops before its first change")
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        result = self.install(*without)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git(self.source, "remote", "get-url", "origin"), str(self.origin))

    def test_security_updates_with_and_without_the_reboot(self):
        self.assertEqual(self.install("--channel", "main", "--no-auto-reboot").returncode, 0)
        self.assertIn('Unattended-Upgrade "1"', self.upgrades())
        self.assertIn('Automatic-Reboot "false"', self.upgrades())
        self.assertNotIn("04:30", self.upgrades())
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.assertIn('Automatic-Reboot "false"', self.upgrades(), "Leaving the option out keeps the choice")
        (self.root / "etc/apt/apt.conf.d/52ai-workspace-upgrades").unlink()
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.assertIn('Automatic-Reboot-Time "04:30"', self.upgrades())

    def test_a_reboot_setting_of_the_host_stays_in_force(self):
        (self.root / "etc/apt/apt.conf.d/99own").write_text('Unattended-Upgrade::Automatic-Reboot "true";\n')
        self.assertEqual(self.install("--channel", "main").returncode, 0)
        self.assertIn('Unattended-Upgrade "1"', self.upgrades())
        self.assertNotIn("Automatic-Reboot", self.upgrades())

    def test_a_version_that_would_take_over_the_hosts_node_is_refused(self):
        lib = self.origin / "deploy/lib.sh"
        lib.write_text(lib.read_text().replace("tools_dir=/opt", "other=/opt"))
        self.commit(self.origin, "as before the workbench had its own tools")
        self.git(self.origin, "tag", "v1.0.0")
        for options in ((), ("--channel", "main")):
            result = self.install(*options)
            self.assertEqual(result.returncode, 1)
            self.assertIn("would replace this server's Node.js", result.stderr)
        self.assertFalse((self.config / "app.env").exists())

    def test_nothing_of_the_hosts_node_and_gh_is_written(self):
        deploy = Path(__file__).resolve().parent.parent / "deploy"
        for name in ("install.sh", "lib.sh", "update.sh", "restore.sh", "uninstall.sh"):
            for line in (deploy / name).read_text().splitlines():
                if not line.lstrip().startswith("#"):
                    self.assertNotRegex(line, r"(\bln|\brm|\bmv|\binstall) .*(/usr/bin/|/opt/node|/usr/local/bin/gh)", name)
        for unit in ("ai-workspace", "ai-workspace-worker", "ai-workspace-runner"):
            text = (deploy / f"{unit}.service").read_text()
            self.assertIn("ExecStart=/opt/ai-workspace/bin/node ", text)
            self.assertIn("Environment=PATH=/opt/ai-workspace/bin:", text)


@unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "The uninstaller runs on a Linux host")
class UninstallTests(unittest.TestCase):
    """deploy/uninstall.sh on a fake host, with its changes to Docker, ufw and systemd logged."""

    RULES = ["ufw allow 22/tcp", "ufw allow 80/tcp", "ufw allow 443/tcp", "ufw allow from 172.16.0.0/12 to any port 3081 proto tcp"]
    OURS = ("etc/ai-workspace/app.env", "etc/ai-workspace/worker.env", "opt/ai-workspace/current/deploy/update.sh",
            "var/lib/ai-workspace/workbench/workbench.sqlite", "var/lib/workspace-worker/login", "var/lib/workspace-executions/x",
            "var/lib/workspace-runner/vault", "var/lib/workspace-repositories/x")
    DIRECTORIES = ["directory /" + path for path in (
        "opt/ai-workspace", "etc/ai-workspace", "var/lib/ai-workspace", "var/lib/workspace-worker", "var/lib/workspace-executions",
        "var/lib/workspace-runner", "var/lib/workspace-repositories", "var/lib/ai-workspace-update", "var/lib/caddy")]
    INSTALLATION = hashlib.sha256(b"/var/lib/workspace-executions/workbench").hexdigest()[:12]
    UNITS = ("ai-workspace.service", "ai-workspace-worker.service", "ai-workspace-runner.service", "ai-workspace-update.service",
             "ai-workspace-update.timer", "ai-workspace-update.path", "caddy.service")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for path in (*self.OURS, *("etc/systemd/system/" + unit for unit in self.UNITS), "etc/caddy/Caddyfile", "usr/local/bin/caddy",
                     "var/lib/caddy/certificate", "etc/apt/apt.conf.d/52ai-workspace-upgrades"):
            self.put(path, "ours")
        self.put("home/owner/file", "theirs")
        self.put("ufw", "\n".join(self.RULES) + "\n")
        self.put("passwd", "".join(f"{name}:x:999:999::/:/usr/sbin/nologin\n" for name in ("root", "workspace", "workspace-worker", "workspace-runner", "caddy")))
        ours = "workbench.installation=" + self.INSTALLATION
        for resource, state in {"container/c-running": "running " + ours, "container/c-stopped": "stopped " + ours,
                                "container/c-copy": f"running workbench.engine-copy={self.INSTALLATION}", "container/c-theirs": "running shop=1",
                                "network/n-session": "- " + ours, "network/workbench-review-network": "- " + ours, "volume/v-data": "- " + ours, "volume/workbench-cache-p-npm": "- other=1",
                                "volume/v-spare": f"- workbench.engine-spare={self.INSTALLATION}",
                                "image/i-session": "- " + ours, "image/workspace-agent:local": "- agent=1"}.items():
            self.put("docker/" + resource, state + "\n")
        self.record("user workspace", "user workspace-worker", *self.DIRECTORIES, "caddy", *self.RULES, "ufw enabled",
                    "image workspace-agent:local", "file /etc/apt/apt.conf.d/52ai-workspace-upgrades")

    def put(self, path, text):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)

    def record(self, *lines):
        self.put("var/lib/ai-workspace-update/installed", "".join(line.replace(" /", f" {self.root}/") + "\n" for line in lines))

    def run_uninstaller(self, *options, stubs="", failing="", fail_at=0):
        """failing, fail_at: the commands that count, and which of their calls fails without doing anything."""
        script = (Path(__file__).resolve().parent.parent / "deploy/uninstall.sh").read_text()
        script = script.replace("[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }", ":")
        for prefix in ("/etc/ai-workspace", "/etc/systemd", "/etc/caddy", "/etc/docker", "/opt/ai-workspace", "/var/lib/ai-workspace", "/var/lib/workspace-",
                       "/var/lib/caddy", "/usr/local/", "/root/", "/usr/bin/node"):
            script = script.replace(prefix, str(self.root) + prefix)
        # The label is of the host's real path, as the worker computes it.
        script = script.replace(f"-{self.root}/var/lib/workspace-executions/workbench}}", "-/var/lib/workspace-executions/workbench}")
        (self.root / "uninstall.sh").write_text(script)
        (self.root / "stubs.sh").write_text("""
log() { echo "$*" >> "$ROOT/calls"; }
call() { # every faked command goes through here first
    log "$@"
    [[ " $FAILING " == *" $1 "* ]] || return 0
    echo "$*" >> "$ROOT/counted"
    (( $(wc -l < "$ROOT/counted") != FAIL_AT )) || { echo "fixture: $1 fails" >&2; return 1; }
}
systemctl() { call systemctl "$@"; }
getent() { call getent "$@" && cat "$ROOT/passwd"; }
userdel() { call userdel "$@" && sed -i "/^$1:/d" "$ROOT/passwd"; }
ufw() {
    call ufw "$@" || return 1
    case "$*" in
        'show added') echo 'Added user rules (see ufw status for running firewall):'; cat "$ROOT/ufw" ;;
        '--force delete '*) grep -vxF "ufw ${*:3}" "$ROOT/ufw" > "$ROOT/ufw.next" || true; mv "$ROOT/ufw.next" "$ROOT/ufw" ;;
    esac
}
docker() {
    call docker "$@" || return 1
    local kind=$1 verb=$2 file state label arguments="$*"
    if [[ $verb == ls ]]; then
        for file in "$ROOT/docker/$kind"/*; do
            [[ -e $file ]] || continue
            read -r state label < "$file"
            [[ $kind != container || $state == running || " $* " == *' --all '* ]] || continue
            case "$*" in
                *label=*) [[ $label == "${arguments##*label=}" ]] || continue ;;
                *'name=^workbench-') [[ ${file##*/} == workbench-* ]] || continue ;;
                *reference=*) [[ ${file##*/} == "${arguments##*reference=}" ]] || continue ;;
                *--format*'Label "workbench.installation"'*) [[ $label == workbench.installation=* ]] && echo "${label#*=}" || echo; continue ;;
            esac
            echo "${file##*/}"
        done
        return
    fi
    for file in "${@:3}"; do
        [[ -e $ROOT/docker/$kind/$file ]] || continue
        if [[ $verb == stop ]]; then sed -i s/^running/stopped/ "$ROOT/docker/$kind/$file"; else rm "$ROOT/docker/$kind/$file"; fi
    done
}
""" + stubs)
        result = subprocess.run(["bash", str(self.root / "uninstall.sh"), *options], capture_output=True, text=True, start_new_session=True,
                                stdin=subprocess.DEVNULL, env=dict(os.environ, BASH_ENV=str(self.root / "stubs.sh"), ROOT=str(self.root), FAILING=failing, FAIL_AT=str(fail_at)))
        (self.root / "counted").unlink(missing_ok=True)
        calls = self.root / "calls"
        log = calls.read_text().splitlines() if calls.exists() else []
        calls.unlink(missing_ok=True)
        return result, log

    def exists(self, path):
        return (self.root / path).exists()

    def resources(self):
        return sorted(str(path.relative_to(self.root / "docker")) for path in (self.root / "docker").glob("*/*"))

    def test_any_command_that_fails_keeps_the_record_and_a_rerun_finishes(self):
        """Each call to each tool in turn. Not being told something is never an answer."""
        for failing in ("docker", "systemctl ufw getent userdel"):
            for options in ((), ("--purge", "--yes")):
                fail_at = 0
                while True:
                    fail_at += 1
                    self.setUp()
                    result, calls = self.run_uninstaller(*options, failing=failing, fail_at=fail_at)
                    if "fixture: " not in result.stderr:
                        break  # past the last one
                    with self.subTest(failing, options=options, call=fail_at, command=calls[-1]):
                        self.assertNotEqual(result.returncode, 0, result.stdout)
                        self.assertNotIn("The workbench is ", result.stdout)
                        for path in ("var/lib/ai-workspace-update/installed", "etc/ai-workspace/worker.env", "var/lib/ai-workspace/workbench/workbench.sqlite"):
                            self.assertTrue(self.exists(path), path)
                        again, _ = self.run_uninstaller(*options)
                        self.assertEqual(again.returncode, 0, again.stderr)
                        if options:
                            self.assertEqual(self.resources(), ["container/c-theirs", "volume/workbench-cache-p-npm"])
                            self.assertEqual((self.root / "ufw").read_text(), "")
                            self.assertNotIn("workspace-worker", (self.root / "passwd").read_text())
                            self.assertFalse(self.exists("var/lib/ai-workspace-update"))
                        else:
                            self.assertIn("stopped", (self.root / "docker/container/c-running").read_text())
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertGreater(fail_at, 5)

    def test_it_is_stopped_only_once_no_container_runs(self):
        # Docker says yes, and a container runs on.
        stuck = 'eval "real_$(declare -f docker)"; docker() { [[ $* != "container stop"* ]] || return 0; real_docker "$@"; }\n'
        for options in ((), ("--purge", "--yes")):
            result, calls = self.run_uninstaller(*options, stubs=stuck)
            self.assertEqual(result.returncode, 1)
            self.assertIn("still run: c-copy c-running", result.stderr)
            self.assertNotIn("systemctl disable --now --quiet ai-workspace.service", calls)
        # One that ended by itself meanwhile is no reason to fail.
        ended = stuck.replace('|| return 0', '|| { real_docker "$@"; echo "No such container" >&2; return 1; }')
        self.assertEqual(self.run_uninstaller(stubs=ended)[0].returncode, 0)

    def test_without_the_docker_command_nothing_is_reported_gone(self):
        missing = 'command() { [[ $* != "-v docker" ]] && builtin command "$@"; }\n'
        for options in ((), ("--purge", "--yes")):
            result, calls = self.run_uninstaller(*options, stubs=missing)
            self.assertEqual((result.returncode, calls), (1, []))
            self.assertIn("The docker command is missing", result.stderr)
        # An install that stopped before it had Docker never used it.
        shutil.rmtree(self.root / "opt/ai-workspace")
        self.record(*self.DIRECTORIES)
        self.assertEqual(self.run_uninstaller("--purge", "--yes", stubs=missing)[0].returncode, 0)
        self.assertFalse(self.exists("etc/ai-workspace"))

    def test_stopping_keeps_everything(self):
        result, calls = self.run_uninstaller()
        self.assertEqual(result.returncode, 0, result.stderr)
        for unit in ("ai-workspace-update.timer", "ai-workspace-update.path", "ai-workspace-worker.service", "ai-workspace-runner.service",
                     "ai-workspace.service", "caddy.service"):
            self.assertIn(f"systemctl disable --now --quiet {unit}", calls)
        self.assertIn("docker container stop --time 45 c-copy c-running", calls)
        self.assertEqual((self.root / "docker/container/c-theirs").read_text(), "running shop=1\n")
        self.assertFalse([call for call in calls if re.match(r"docker \S+ rm|ufw|userdel", call)])
        for path in (*self.OURS, "etc/caddy/Caddyfile"):
            self.assertTrue(self.exists(path), path)
        self.assertIn("run the installer again", result.stdout)

    def test_purging_needs_a_confirmation(self):
        result, calls = self.run_uninstaller("--purge")
        self.assertEqual((result.returncode, calls), (1, []), "There is no terminal to confirm on")
        self.assertIn("backup.sh", result.stdout)
        self.assertTrue(self.exists(self.OURS[0]))

    def test_purging_removes_what_was_added_and_nothing_else(self):
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        for path in (*self.OURS, *("etc/systemd/system/" + unit for unit in self.UNITS), "etc/caddy", "usr/local/bin/caddy", "var/lib/caddy",
                     "etc/apt/apt.conf.d/52ai-workspace-upgrades", "var/lib/ai-workspace-update"):
            self.assertFalse(self.exists(path), path)
        self.assertTrue(self.exists("home/owner/file"))
        self.assertIn("docker container rm --force --volumes c-copy c-running c-stopped", calls)
        self.assertEqual(self.resources(), ["container/c-theirs", "volume/workbench-cache-p-npm"])
        self.assertIn("docker image rm workspace-agent:local", calls)
        self.assertIn("workbench-cache-p-npm", result.stdout, "Its name alone does not make a volume ours")
        self.assertFalse([call for call in calls if "prune" in call or "restart docker" in call])
        self.assertEqual([call for call in calls if call.startswith("userdel")], ["userdel workspace", "userdel workspace-worker"])
        # Off before its SSH rule goes, so nobody is locked out on the way.
        self.assertLess(calls.index("ufw --force disable"), calls.index("ufw --force delete allow 22/tcp"))
        self.assertIn("Installed packages", result.stdout)
        again, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual((again.returncode, calls), (0, []))
        self.assertIn("not installed here", again.stdout)

    def test_a_firewall_the_owner_relies_on_stays_on_with_ssh_open(self):
        self.put("ufw", "\n".join([*self.RULES, "ufw allow 8443/tcp"]) + "\n")
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call for call in calls if call.startswith("ufw --force")], [
            "ufw --force delete allow 80/tcp", "ufw --force delete allow 443/tcp",
            "ufw --force delete allow from 172.16.0.0/12 to any port 3081 proto tcp"])
        self.assertIn("ufw, still on", result.stdout)

    def test_only_recorded_rules_leave_a_firewall_that_was_the_owners(self):
        self.record("caddy", "ufw allow 80/tcp")
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([call for call in calls if call.startswith("ufw --force")], ["ufw --force delete allow 80/tcp"])
        self.assertTrue(self.exists("var/lib/caddy/certificate"), "That directory was there before")
        self.assertFalse([call for call in calls if call.startswith("userdel")])

    def test_only_directories_the_installer_made_are_deleted(self):
        mine = {"etc/ai-workspace", "var/lib/workspace-repositories", "var/lib/caddy"}
        self.put("var/lib/workspace-repositories/mine", "theirs")
        self.record("caddy", *(line for line in self.DIRECTORIES if line.split(" /")[1] not in mine))
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        for line in self.DIRECTORIES:
            path = line.split(" /")[1]
            self.assertEqual(self.exists(path), path in mine, path)
            self.assertEqual(f"{self.root}/{path}, which is not recorded" in result.stdout, path in mine, path)
        self.assertFalse([call for call in calls if call.startswith("userdel")])
        self.assertIn("The user workspace-worker, which is not recorded", result.stdout)

    def test_without_an_answer_from_docker_the_purge_can_be_run_again(self):
        down = 'systemctl() { log systemctl "$@"; [[ $* != "is-active --quiet docker" ]]; }\n'
        silent = 'docker() { echo "Cannot connect to the Docker daemon" >&2; return 1; }\n'
        for options, stubs, words in ((("--purge", "--yes"), down, "Docker is not running"), ((), down, "Docker is not running"),
                                      (("--purge", "--yes"), silent, "No answer from: docker"), ((), silent, "No answer from: docker")):
            result, calls = self.run_uninstaller(*options, stubs=stubs)
            self.assertEqual(result.returncode, 1, result.stdout)
            self.assertIn(words, result.stderr)
            self.assertFalse([call for call in calls if call.startswith("docker")], "Asking a stopped one would start it")
            for path in (*self.OURS, "var/lib/ai-workspace-update/installed"):
                self.assertTrue(self.exists(path), path)
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("docker volume rm v-data v-spare", calls)

    def test_what_docker_refuses_to_delete_keeps_the_record(self):
        for refused in ("container rm", "network rm", "volume rm", "image rm --force", "image rm workspace-agent:local"):
            self.setUp()
            refusing = f'eval "real_$(declare -f docker)"; docker() {{ [[ $* != "{refused}"* ]] || return 1; real_docker "$@"; }}\n'
            result, _ = self.run_uninstaller("--purge", "--yes", stubs=refusing)
            self.assertEqual(result.returncode, 1, refused)
            self.assertIn("Not finished", result.stderr)
            self.assertTrue(self.exists("var/lib/ai-workspace-update/installed"))
            self.assertTrue(self.exists("etc/ai-workspace/worker.env"), "It says which volumes are ours")
        self.assertEqual(self.run_uninstaller("--purge", "--yes")[0].returncode, 0)
        self.assertFalse(self.exists("var/lib/ai-workspace-update"))

    def test_an_update_that_is_running_cannot_turn_the_timer_back_on(self):
        self.put("var/lib/ai-workspace-update/lock", "")
        updater = subprocess.Popen(["bash", "-c", 'exec 9>"$0/var/lib/ai-workspace-update/lock"; flock 9; echo locked; read -r; '
                                    'echo "update enables the timer" >> "$0/calls"', str(self.root)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(updater.stdout.close)
        self.assertEqual(updater.stdout.readline(), "locked\n")
        timer = threading.Timer(1, lambda: updater.communicate("\n"))
        timer.start()
        result, calls = self.run_uninstaller()
        timer.join()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("waiting for it to finish", result.stdout)
        finished = calls.index("update enables the timer")
        for unit in ("ai-workspace-update.timer", "ai-workspace-update.path"):
            self.assertGreater(calls.index(f"systemctl disable --now --quiet {unit}"), finished)
        self.assertIn("systemctl stop ai-workspace-update.service", calls, "One that waits for the lock does not go on")

    def test_another_workbench_on_the_same_docker_keeps_its_agent_image(self):
        self.put("docker/volume/v-other", "- workbench.installation=bbbbbbbbbbbb\n")
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("docker volume rm v-data v-spare", calls)
        self.assertFalse([call for call in calls if "workspace-agent:local" in call and " rm " in call])
        self.assertIn("which another workbench uses", result.stdout)

    def test_only_copies_the_workbench_made_come_with_a_command_to_remove_them(self):
        """A restore set those aside. A directory that is not on record may be the owner's, whose choice it is."""
        copy = "etc/ai-workspace.before-restore-20260101T000000Z"
        self.put(f"{copy}/app.env", "secret")
        self.record("caddy", *(line for line in self.DIRECTORIES if line != "directory /etc/ai-workspace"))
        result, _ = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.exists(f"{copy}/app.env"))
        self.assertTrue(self.exists("etc/ai-workspace"))
        lines = result.stdout.splitlines()
        self.assertIn(f"  - What restoring a backup set aside, with data and sign-ins: sudo rm -r {self.root}/{copy}", lines)
        [left] = [line for line in lines if line.startswith(f"  - {self.root}/etc/ai-workspace, ")]
        self.assertIn("not recorded as made by the installer, so it may have been there before", left)
        self.assertIn("[person] Your choice: keep it, or give it up", left)
        self.assertEqual([line for line in lines if PreflightTests.REMOVAL.search(line) and copy not in line], [])

    def test_docker_keeps_the_configuration_it_runs_with(self):
        self.put("etc/docker/daemon.json", "{}\n")
        self.record("caddy", "docker", "daemon.json")
        result, _ = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.exists("etc/docker/daemon.json"))
        self.assertIn("docker.io with its ", result.stdout)


class HostnameTests(unittest.TestCase):
    def names(self, **args):
        return launch.hostnames(SimpleNamespace(**{"domain": None, "app": "work", "preview": "preview", **args}))

    def test_labels_below_a_domain_and_whole_hostnames(self):
        self.assertEqual(self.names(domain="Example.com"), ("work.example.com", "preview.example.com"))
        self.assertEqual(self.names(app="ai.team.example.com", preview="preview.ai.team.example.com"),
                         ("ai.team.example.com", "preview.ai.team.example.com"))
        self.assertEqual(self.names(domain="example.com", app="AI.team.example.com."), ("ai.team.example.com", "preview.example.com"))

    def test_names_that_cannot_work_are_refused(self):
        for args, words in (
            ({}, "whole hostname with --app"),
            ({"app": "ai.example.com"}, "whole hostname with --preview"),
            ({"domain": "example.com", "app": "ai.team"}, "not inside example.com"),
            ({"domain": "example.com", "app": "ai.notexample.com"}, "not inside example.com"),
            ({"domain": "example.com", "app": "same", "preview": "same"}, "distinct"),
            ({"app": "work.example.com", "preview": "example.com"}, "belongs to a preview"),
            ({"domain": "localhost"}, "Give a domain"),
            ({"domain": "example.com", "app": "a;b"}, "DNS hostname"),
        ):
            with self.subTest(args), self.assertRaisesRegex(RuntimeError, words):
                self.names(**args)

    def test_receipts_are_found_by_either_spelling(self):
        path = launch.receipt_path(SimpleNamespace(domain="example.com", app="ai.team.example.com"))
        self.assertEqual(path.name, "ai.team.example.com.json")
        self.assertEqual(launch.receipt_path(SimpleNamespace(domain=None, app="ai.team.example.com", receipt=None)), path)
        with self.assertRaisesRegex(RuntimeError, "--receipt"):
            launch.receipt_path(SimpleNamespace(domain=None, app="work", receipt=None))

    def test_the_zone_is_the_longest_one_the_token_sees(self):
        seen = []

        def request(method, url, token, *_):
            seen.append(url.split("name=")[1])
            return {"result": [{"id": "z-" + seen[-1]}] if seen[-1] in zones else []}
        with patch.object(launch, "request", request):
            zones = {"example.com"}
            found = launch.Cloudflare("t", "ai.team.example.com")
            self.assertEqual((found.zone, found.zone_name), ("z-example.com", "example.com"))
            self.assertEqual(seen, ["ai.team.example.com", "team.example.com", "example.com"], "Never the bare top-level domain")
            launch.require_zone(found, "ai.team.example.com", "example.com")
            zones = {"example.com", "team.example.com"}
            self.assertEqual(launch.Cloudflare("t", "ai.team.example.com").zone_name, "team.example.com")
            with self.assertRaisesRegex(RuntimeError, "must be in one zone"):
                launch.require_zone(launch.Cloudflare("t", "ai.team.example.com"), "ai.team.example.com", "preview.example.com")
            zones = set()
            with self.assertRaisesRegex(RuntimeError, "cannot see a zone for ai.example.com"):
                launch.Cloudflare("t", "ai.example.com")


class FakeExistingHost:
    """The owner's server over SSH: answers commands, and remembers them."""

    def __init__(self):
        self.machine, self.status, self.calls, self.files = "machine-1", {}, [], set()
        self.fails = lambda call: False

    def __call__(self, target, identity=None):
        self.target = target
        return self

    def connect(self):
        if self.fails("connect"):
            raise RuntimeError("root@8.8.4.4 refused the connection")
        return self.machine

    def addresses(self):
        return ["8.8.4.4"]

    def exists(self, path):
        return path in self.files

    def run(self, command, stdin=None, capture=False, check=True):
        self.calls.append((command, stdin))
        code = 255 if self.fails(command) else next((status for part, status in self.status.items() if part in command), 0)
        output = "active\nactive\nactive\nactive\nactive\n" if "is-active " in command and "||" in command and "for" not in command else ""
        if "setup-code" in command:
            output = "ABCD-EFGH\n"
        if command == "bash -s -- deploy-key":
            output = "ssh-ed25519 AAAAhost ai-workspace\n"
        if check and code:
            raise subprocess.CalledProcessError(code, command)
        return SimpleNamespace(stdout=output, stderr="", returncode=code)

    def ran(self, part):
        return [command for command, _ in self.calls if part in command]


class HostInstallTests(unittest.TestCase):
    """launch.py install, status and down for a server that stays."""

    NAMES = "--app ai.team.example.com --preview preview.ai.team.example.com --repo https://github.com/owner/fork"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "ai.team.example.com.json"
        self.host, self.dns, self.open_ports, self.exposed = FakeExistingHost(), FakeCloudflare(), {80, 443}, False
        self.key_removed, self.added = [], "asked"

    def removed(self, receipt):
        self.key_removed.append(receipt["deploy_public_key"])

    def launch(self, *arguments, token="dns-fixture", public=True):
        """Through the real command line, for its options and exit status."""
        out, err = io.StringIO(), io.StringIO()
        def environment():
            return patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": token or ""})
        def cloudflare(token, name, installation=None):
            self.dns.installation = installation
            return self.dns
        with contextlib.ExitStack() as stack:
            for context in (
                patch.object(launch, "ExistingHost", self.host), patch.object(launch, "Cloudflare", cloudflare),
                patch.object(launch, "Hetzner", side_effect=AssertionError("Hetzner was asked")),
                patch.object(launch, "reachable", lambda address, port: None if self.open_ports is None else port in self.open_ports),
                patch.object(launch, "gateway_answers", lambda address: self.exposed),
                patch.object(launch, "public_repository", return_value=public), patch.object(launch, "add_deploy_key", return_value=self.added),
                patch.object(launch, "remove_deploy_key", self.removed), patch.object(launch.shutil, "which", return_value=None),
                patch.object(launch.urllib.request, "urlopen", side_effect=OSError), patch.object(launch.webbrowser, "open"),
                patch.object(sys, "argv", ["launch.py", *arguments]), patch.object(sys, "stdin", io.StringIO("")), environment(),
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err),
            ):
                stack.enter_context(context)
            code = launch.main()
        return code, out.getvalue() + err.getvalue()

    def install(self, *options, **kwargs):
        return self.launch("install", "--host", "root@8.8.4.4", "--app", "ai.team.example.com", "--preview", "preview.ai.team.example.com",
                           "--repo", "https://github.com/owner/fork", "--receipt", str(self.path), *options, **kwargs)

    def down(self, *options, **kwargs):
        return self.launch("down", "--receipt", str(self.path), *options, **kwargs)

    def receipt(self):
        return json.loads(self.path.read_text())

    def test_checks_first_then_dns_then_installs(self):
        code, output = self.install("--channel", "main", "--manual-updates", "--no-auto-reboot")
        self.assertEqual(code, 0, output)
        options = self.NAMES + " --channel main --manual-updates --public-ip 8.8.4.4 --no-auto-reboot --skip-dns-check"
        runs = self.host.ran("--app")
        self.assertEqual([run.split("&& ")[-1] for run in runs],
                         ["bash -s -- --check " + options, "bash /root/ai-workspace-install.sh " + options])
        self.assertEqual({(r["type"], r["name"], r["content"], r["proxied"]) for r in self.dns.records_by_id.values()},
                         {("A", "ai.team.example.com", "8.8.4.4", False), ("A", "*.preview.ai.team.example.com", "8.8.4.4", False)})
        # The check reads its script from its input: nothing is left on a server that is not ready.
        check = next(stdin for command, stdin in self.host.calls if "--check" in command)
        self.assertTrue(check.startswith("dns-fixture\n#!/usr/bin/env bash\n"))
        for command, _ in self.host.calls:
            self.assertNotIn("dns-fixture", command)
        receipt = self.receipt()
        self.assertEqual((receipt["kind"], receipt["host"], receipt["machine"], receipt["installed"]), ("host", "root@8.8.4.4", "machine-1", True))
        self.assertNotIn("dns-fixture", json.dumps(receipt))
        self.assertIn("https://ai.team.example.com/setup#code=ABCD-EFGH", output)
        self.assertNotIn("cannot be reached", output)

    def test_a_server_that_is_not_ready_is_left_alone(self):
        self.host.status = {"--check": 1}
        code, output = self.install()
        self.assertEqual(code, 1)
        self.assertIn("NEEDS SETUP above", output)
        self.assertEqual((self.dns.records_by_id, self.path.exists(), len(self.host.ran("ai-workspace-install.sh"))), ({}, False, 0))
        self.host.status = {}
        self.assertEqual(self.install("--check")[0], 0)
        self.assertEqual((self.dns.records_by_id, self.path.exists(), len(self.host.ran("ai-workspace-install.sh"))), ({}, False, 0))

    def test_without_a_token_it_prints_the_records(self):
        code, output = self.install("--public-ip", "8.8.8.8", "--public-ip", "2001:4860:4860:0::8888", token=None)
        self.assertEqual(code, 1)
        for record in ("ai.team.example.com  A  8.8.8.8", "*.preview.ai.team.example.com  AAAA  2001:4860:4860::8888"):
            self.assertIn(record, output)
        self.assertIn("[person]", output)
        self.assertIn("A Cloudflare API token is needed", output)
        self.assertEqual(self.host.ran("ai-workspace-install.sh"), [])
        self.assertNotIn("--skip-dns-check", self.host.ran("--check")[0], "Records it does not make, it looks up")
        # A server that has the token from before needs none here.
        self.host.files.add("/etc/ai-workspace/caddy.env")
        code, output = self.install(token=None)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.dns.calls, [])

    def test_records_that_would_lead_elsewhere_stop_it(self):
        for record, words in (
            ({"type": "A", "name": "ai.team.example.com", "content": "198.51.100.1"}, "already points to 198.51.100.1"),
            ({"type": "A", "name": "ai.team.example.com", "content": "8.8.4.4", "proxied": True}, "Cloudflare's proxy"),
            ({"type": "AAAA", "name": "ai.team.example.com", "content": "2001:db8::1"}, "AAAA ai.team.example.com already points to 2001:db8::1"),
            ({"type": "CNAME", "name": "*.preview.ai.team.example.com", "content": "old.example.net"}, "CNAME *.preview.ai.team.example.com already points to old.example.net"),
        ):
            # Also beside one that is right, and the check already says so.
            for records in ({"theirs": record}, {"right": {"type": "A", "name": record["name"], "content": "8.8.4.4"}, "theirs": record}):
                for options in (["--check"], []):
                    self.dns.records_by_id = dict(records)
                    code, output = self.install(*options)
                    self.assertEqual(code, 1, output)
                    self.assertIn("NEEDS SETUP  DNS at Cloudflare: ", output)
                    self.assertIn(words, output)
                    self.assertEqual(self.host.ran("bash /root/ai-workspace-install.sh"), [])
                    self.assertEqual(self.dns.records_by_id, records)
                    self.assertFalse(self.path.exists())

    def test_the_check_needs_a_zone_it_can_see_for_both_names(self):
        self.dns.zone_name = "ai.team.example.com"
        for options in (["--check"], []):
            code, output = self.install(*options, "--preview", "preview.example.com")
            self.assertEqual(code, 1)
            self.assertIn("must be in one zone", output)
        self.assertEqual(self.dns.records_by_id, {})

    def test_records_follow_the_servers_addresses_and_none_is_left_behind(self):
        both = ("--public-ip", "8.8.8.8", "--public-ip", "8.8.4.4")
        def addresses():
            return sorted((r["name"][:2], r["content"]) for r in self.dns.records_by_id.values())
        for _ in range(2):  # a rerun changes nothing
            self.assertEqual(self.install(*both)[0], 0)
            self.assertEqual(addresses(), [("*.", "8.8.4.4"), ("*.", "8.8.8.8"), ("ai", "8.8.4.4"), ("ai", "8.8.8.8")])
        self.assertEqual(self.install("--public-ip", "8.8.8.8")[0], 0)
        self.assertEqual(addresses(), [("*.", "8.8.8.8"), ("ai", "8.8.8.8")])
        self.assertEqual(self.install("--public-ip", "1.1.1.1")[0], 0)
        self.assertEqual(addresses(), [("*.", "1.1.1.1"), ("ai", "1.1.1.1")])
        # Somebody else's beside ours stops it too.
        self.dns.records_by_id["theirs"] = {"type": "A", "name": "ai.team.example.com", "content": "198.51.100.1"}
        code, output = self.install("--public-ip", "1.1.1.1")
        self.assertEqual(code, 1)
        self.assertIn("already points to 198.51.100.1", output)

    def test_only_a_deploy_key_this_launcher_added_is_removed(self):
        key = "ssh-ed25519 AAAAhost ai-workspace"
        def run(added, present=RuntimeError("no gh"), file=True, **receipt):
            """added: what adding it answers; present: what GitHub then lists, or why it can't."""
            saved, host = dict(receipt), FakeExistingHost()
            if file:
                host.files.add("/etc/ai-workspace/deploy-key")
            lookup = {"side_effect": present} if isinstance(present, Exception) else {"return_value": 7 if present else None}
            with patch.object(launch, "matching_deploy_key", **lookup), patch.object(launch, "add_deploy_key", return_value=added) as add, \
                    patch.object(launch.shutil, "which", return_value="gh"), contextlib.redirect_stdout(io.StringIO()) as output, \
                    contextlib.redirect_stderr(io.StringIO()):
                launch.give_deploy_key(host, self.path, saved, "owner/repo", "ai.example.com")
            self.assertEqual(saved["deploy_public_key"], key)
            self.assertEqual(json.loads(self.path.read_text()), saved)
            ours = bool(saved.get("deploy_key_added"))
            self.assertEqual("`down` will leave it" in output.getvalue(), not ours and add.call_count == 1, "The owner hears of it")
            return ours, add.call_count
        # GitHub's answer to the addition decides, whatever can be looked up.
        for present in (True, False, RuntimeError("gh failed")):
            self.assertEqual(run("added", present), (True, 1))
        self.assertEqual(run("exists", True), (False, 1), "An installation from before uses it")
        self.assertEqual(run("exists"), (False, 1))
        self.assertEqual(run("asked"), (False, 1), "A person added it, or it was there")
        self.assertEqual(run("asked", file=False), (True, 1), "Nobody had a key made just now")
        self.assertEqual(run("exists", True, deploy_key_new=True), (True, 1), "The answer of an earlier attempt was lost")
        self.assertEqual(run("added", deploy_key_reused=True), (False, 0))
        self.assertEqual(run("added", deploy_key_added=True), (True, 0))
        with self.assertRaisesRegex(RuntimeError, "at another repository"):
            run("exists", False)

    def test_down_leaves_a_deploy_key_that_was_there_before(self):
        self.host.files.add("/etc/ai-workspace/deploy-key")
        code, output = self.install(public=False)
        self.assertEqual(code, 0, output)
        self.assertIn("`down` will leave it", output)
        code, output = self.down("--yes")
        self.assertEqual(code, 0, output)
        self.assertIn("[person] The server's deploy key may still have access to git@github.com:owner/fork.git", output)
        self.assertEqual(self.key_removed, [])
        # Explicitly added, it is taken back, also after it was left once.
        self.added = "added"
        self.assertEqual(self.install(public=False)[0], 0)
        self.assertEqual(self.down("--yes")[0], 0)
        self.assertEqual(len(self.key_removed), 1)

    def test_a_gateway_that_answers_the_internet_fails_the_install(self):
        self.exposed = True
        code, output = self.install("--no-firewall")
        self.assertEqual(code, 1)
        self.assertIn("--no-firewall", self.host.ran("--check")[0])
        self.assertIn("gateway on 8.8.4.4:3081 answers this computer", output)
        self.assertIn("WORKER_PEERS must be 172.16.0.0/12", output)
        self.assertTrue(self.receipt()["installed"])
        self.exposed = False
        self.assertEqual(self.install("--no-firewall")[0], 0)

    def test_ports_that_are_closed_from_here_fail_the_install_until_they_are_open(self):
        for ports, closed in ((set(), (80, 443)), ({80}, (443,)), ({443}, (80,))):
            with self.subTest(ports):
                self.open_ports = ports
                code, output = self.install()
                self.assertEqual(code, 1)
                self.assertIn("This computer cannot reach " + ", ".join(f"8.8.4.4 port {port}" for port in closed), output)
                self.assertIn("another machine: " + "; ".join(f"nc -zvw5 8.8.4.4 {port}" for port in closed) + "\n", output)
                self.assertIn("firewall rules, which the installer lists above", output)
                self.assertIn("rerun the same command, which goes on from here", output)
                # For who sits in the server's own network. The code is a secret, so the receipt does not keep it.
                self.assertIn("finish setup in your browser: https://ai.team.example.com/setup#code=ABCD-EFGH", output)
                self.assertNotIn("ABCD-EFGH", self.path.read_text())
        self.open_ports = {80, 443}
        code, output = self.install()
        self.assertEqual(code, 0, output)
        self.assertNotIn("Not tested", output)

    def test_ports_this_computer_cannot_ask_about_are_reported_as_not_tested(self):
        self.open_ports = None
        code, output = self.install()
        self.assertEqual(code, 0, output)
        self.assertIn("Not tested: 8.8.4.4 port 80, 8.8.4.4 port 443", output)
        for error, answer in ((OSError(errno.ENETUNREACH, "no network"), None), (OSError(errno.EHOSTUNREACH, "filtered"), False),
                              (ConnectionRefusedError(errno.ECONNREFUSED, "closed"), False), (TimeoutError("dropped"), False)):
            with patch.object(launch.socket, "create_connection", side_effect=error):
                self.assertIs(launch.reachable("2001:db8::5", 443), answer, error)

    def test_a_gateway_that_hangs_up_does_not_answer(self):
        for reply, answers in ((b"", False), (b"HTTP/1.1 404 Not Found\r\n\r\n", True)):
            with socket.create_server(("127.0.0.1", 0)) as server:
                def serve():
                    connection, _ = server.accept()
                    with connection:
                        if reply:
                            connection.recv(100)
                            connection.sendall(reply)
                thread = threading.Thread(target=serve)
                thread.start()
                connect = socket.create_connection
                with patch.object(launch.socket, "create_connection", lambda address, timeout: connect(server.getsockname(), timeout=timeout)):
                    self.assertIs(launch.gateway_answers("203.0.113.5"), answers)
                thread.join()
        with patch.object(launch.socket, "create_connection", side_effect=ConnectionRefusedError):
            self.assertIs(launch.gateway_answers("203.0.113.5"), False)

    def test_receipts_do_not_cross_kinds_servers_or_names(self):
        self.assertEqual(self.install()[0], 0)
        self.host.machine = "machine-2"
        for attempt in (self.install(), self.down("--yes")):
            self.assertEqual(attempt[0], 1)
            self.assertIn("different server", attempt[1])
        self.assertEqual(self.host.ran("uninstall"), [])
        self.host.machine = "machine-1"
        code, output = self.launch("up", "--app", "ai.team.example.com", "--preview", "preview.ai.team.example.com", "--receipt", str(self.path))
        self.assertEqual(code, 1)
        self.assertIn("use install --host", output)
        code, output = self.launch("install", "--host", "root@8.8.4.4", "--app", "other.example.com", "--preview", "p.example.com",
                                   "--repo", "https://github.com/owner/fork", "--receipt", str(self.path))
        self.assertEqual(code, 1)
        self.assertIn("Moving to another hostname", output)
        self.path.write_text(json.dumps({"app_host": "ai.team.example.com", "preview_host": "preview.ai.team.example.com", "server_id": 9}))
        self.assertIn("made by `up`", self.install()[1])
        self.assertIn("--purge is for installations on your own server", self.down("--purge", "--yes")[1])

    def test_status_works_without_a_cloud(self):
        self.assertEqual(self.install()[0], 0)
        code, output = self.launch("status", "--receipt", str(self.path))
        self.assertEqual(code, 0, output)
        self.assertIn('"ai-workspace-worker": "active"', output)
        self.assertIn('"host": "root@8.8.4.4"', output)
        self.assertIn("Health: unreachable", output)

    def test_down_stops_and_keeps_then_install_resumes(self):
        self.assertEqual(self.install(public=False)[0], 0)
        self.dns.records_by_id["theirs"] = {"type": "A", "name": "shop.example.com", "content": "8.8.4.4"}
        code, output = self.down("--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual(list(self.dns.records_by_id), ["theirs"])
        self.assertEqual(self.key_removed, ["ssh-ed25519 AAAAhost ai-workspace"])
        self.assertEqual(self.host.ran("bash /root/ai-workspace-uninstall.sh"), ["bash /root/ai-workspace-uninstall.sh && rm -f /root/ai-workspace-uninstall.sh"])
        self.assertTrue(self.receipt()["stopped"])
        code, output = self.launch("status", "--receipt", str(self.path))
        self.assertIn('"stopped": true', output)
        self.host.files.add("/etc/ai-workspace/caddy.env")
        code, output = self.install(public=False)
        self.assertEqual(code, 0, output)
        self.assertEqual(len(self.dns.records_by_id), 3)
        self.assertNotIn("stopped", self.receipt())

    def test_purge_is_separate_and_confirmed_and_works_after_down(self):
        self.assertEqual(self.install()[0], 0)
        with patch("builtins.input", return_value="") as asked:
            code, output = self.down("--purge")
        self.assertIn("Delete it and its data", asked.call_args.args[0])
        self.assertIn("backup.sh", output)
        self.assertIn("Cancelled", output)
        self.assertEqual(self.host.ran("uninstall"), [])
        self.assertEqual(self.down("--yes")[0], 0)
        code, output = self.down("--purge", "--yes")
        self.assertEqual(code, 0, output)
        self.assertIn("bash /root/ai-workspace-uninstall.sh --purge --yes && rm -f /root/ai-workspace-uninstall.sh", self.host.ran("--purge"))
        self.assertFalse(self.path.exists())
        self.assertTrue(json.loads(self.path.with_suffix(".removed.json").read_text())["removed"])

    def test_what_may_still_run_keeps_its_names_and_its_access(self):
        for options, step in (((), "services"), (("--purge",), "workbench-and-data")):
            with self.subTest(step):
                self.setUp()
                self.assertEqual(self.install(public=False)[0], 0)
                records, receipt = dict(self.dns.records_by_id), self.receipt()
                self.assertEqual(len(records), 2)
                self.host.status = {"bash /root/ai-workspace-uninstall.sh": 1}
                code, output = self.down("--yes", *options)
                self.assertEqual(code, 1)
                self.assertIn(f"Not finished: {step}", output)
                self.assertIn("Nothing after it was done", output)
                self.assertEqual((self.dns.records_by_id, self.key_removed), (records, []))
                self.assertEqual({key: self.receipt()[key] for key in receipt if key != "step"}, {key: receipt[key] for key in receipt if key != "step"})
                self.assertFalse(self.path.with_suffix(".removed.json").exists())
                self.host.status = {}
                self.assertEqual(self.down("--yes", *options)[0], 0)
                self.assertEqual((self.dns.records_by_id, len(self.key_removed)), ({}, 1))

    def test_stopped_is_asked_again_when_the_rest_had_failed(self):
        self.assertEqual(self.install()[0], 0)
        api = self.dns.api
        for answer in (RuntimeError("network request failed"), {"result": None}, {}):
            self.dns.api = unittest.mock.Mock(**({"side_effect": answer} if isinstance(answer, Exception) else {"return_value": answer}))
            code, output = self.down("--yes")
            self.assertEqual(code, 1)
            self.assertIn("Not finished: dns-records", output)
            self.assertFalse(self.receipt().get("stopped"))
        self.dns.api = api
        self.host.status = {"bash /root/ai-workspace-uninstall.sh": 1}
        self.assertIn("Not finished: services", self.down("--yes")[1], "Somebody started it since")
        self.host.status = {}
        self.assertEqual(self.down("--yes")[0], 0)
        self.assertEqual(self.dns.records_by_id, {})
        self.assertTrue(self.receipt()["stopped"])


    def test_down_stops_at_the_first_failure_and_goes_on_from_there(self):
        """Each call to the server, Cloudflare and GitHub in turn. The access to the repository goes last."""
        order = ["server", "cloudflare", "github"]
        key = "ssh-ed25519 AAAAhost ai-workspace"
        remove_deploy_key = launch.remove_deploy_key

        def down(fail_at, *options):
            calls = []

            def fails(service, call):
                calls.append((service, call))
                return len(calls) == fail_at

            def api(method, path, *args, **kwargs):
                if fails("cloudflare", f"{method} {path}"):
                    raise RuntimeError("network request failed")
                return FakeCloudflare.api(self.dns, method, path, *args, **kwargs)

            def gh(command, **kwargs):
                self.assertEqual(command[:2], ["gh", "api"])
                if fails("github", " ".join(command)):
                    return subprocess.CompletedProcess(command, 1, "", "HTTP 502")
                if "DELETE" in command:
                    self.assertEqual(command[-1], "repos/owner/fork/keys/7")
                    self.keys.clear()
                return subprocess.CompletedProcess(command, 0, json.dumps([[{"id": 7, "key": entry} for entry in self.keys]]), "")

            def removed(receipt):
                with patch.object(launch.subprocess, "run", gh), patch.object(launch.shutil, "which", return_value="gh"):
                    remove_deploy_key(receipt)
            self.host.fails = lambda call: fails("server", call)
            self.dns.api = api
            with patch.object(self, "removed", removed):
                return (*self.down("--yes", *options), calls)
        for options in ((), ("--purge",)):
            fail_at = 0
            while True:
                fail_at += 1
                self.setUp()
                self.assertEqual(self.install(public=False)[0], 0)
                self.keys = [key]
                code, output, calls = down(fail_at, *options)
                if fail_at > len(calls):
                    break  # past the last one
                failed, call = calls[fail_at - 1]
                with self.subTest(options=options, service=failed, call=call):
                    self.assertEqual(code, 1, output)
                    self.assertIn("Nothing after it was done", output)
                    self.assertEqual({service for service, _ in calls[fail_at:]} - {failed}, set(), "A later step ran")
                    self.assertTrue(self.path.exists())
                    self.assertFalse(self.receipt().get("stopped"))
                    self.assertEqual(self.receipt()["deploy_public_key"], key)
                    if failed != "github":
                        self.assertEqual(self.keys, [key])
                    if failed == "server":
                        self.assertEqual(len(self.dns.records_by_id), 2)
                    code, output, again = down(0, *options)
                    self.assertEqual(code, 0, output)
                    self.assertEqual((self.keys, self.dns.records_by_id), ([], {}))
                    # It asks again whether all is stopped, but deletes nothing twice.
                    self.assertEqual(again[0][0], failed if options else "server")
                    self.assertEqual(self.path.exists(), not options)
            self.assertEqual(code, 0, output)
            self.assertEqual([service for service, _ in itertools.groupby(calls, key=lambda call: call[0])], order)
            self.assertGreater(len(calls), 12)


class ExistingHostTests(unittest.TestCase):
    def test_it_uses_the_owners_ssh_and_becomes_root_with_sudo(self):
        calls = []

        def run(command, **kwargs):
            calls.append(command)
            answer = {"id -u": b"1000\n", "sudo -n bash -c 'cat /etc/machine-id'": b"abc\n"}.get(command[-1], b"")
            return subprocess.CompletedProcess(command, 0, answer, b"")
        with patch.object(launch.subprocess, "run", run):
            self.assertEqual(launch.ExistingHost("admin@example.com").connect(), "abc")
        self.assertEqual(calls[0], ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "admin@example.com", "id -u"])

    def test_a_refused_connection_says_what_a_person_does(self):
        refused = subprocess.CompletedProcess([], 255, b"", b"Host key verification failed.\n")
        with patch.object(launch.subprocess, "run", return_value=refused), self.assertRaises(RuntimeError) as error:
            launch.ExistingHost("root@203.0.113.5").connect()
        for words in ("Host key verification failed", "[person] Run ssh root@203.0.113.5", "Verify: ssh -o BatchMode=yes"):
            self.assertIn(words, str(error.exception))

    def test_no_answer_is_not_a_missing_file(self):
        host = launch.ExistingHost("root@203.0.113.5")
        for code, stdout, expected in ((0, b"yes\n", True), (0, b"no\n", False), (255, b"", None), (1, b"", None)):
            with patch.object(launch.subprocess, "run", return_value=SimpleNamespace(returncode=code, stdout=stdout, stderr=b"")):
                if expected is None:
                    with self.assertRaisesRegex(RuntimeError, "did not answer"):
                        host.exists("/etc/ai-workspace/deploy-key")
                else:
                    self.assertIs(host.exists("/etc/ai-workspace/deploy-key"), expected)

    def test_destinations(self):
        for good in ("root@203.0.113.5", "my-server", "ssh://root@example.com:2222", "root@2001:db8::1"):
            launch.ExistingHost(good)
        for bad in ("-oProxyCommand=x", "root@host; id", "", "a b"):
            with self.assertRaises(RuntimeError):
                launch.ExistingHost(bad)


if __name__ == "__main__":
    unittest.main()
