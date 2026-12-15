#!/usr/bin/env python3
"""Local-only checks: no cloud requests, SSH, Docker, or service mutations."""
import re
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import shutil
import shlex
import sys
import tempfile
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


class FakeCloudflare(launch.Cloudflare):
    """Cloudflare's DNS API over a dictionary of records."""

    def __init__(self, records=None):
        self.zone = "zone"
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
                           " --app work.example.com --preview preview.example.com --repo https://github.com/owner/repo",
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
        self.assertEqual(installs(), [plain + " --channel main --manual-updates", plain])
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
            return SimpleNamespace(stdout=key if command.endswith("cat /etc/ai-workspace/deploy-key.pub") else "", returncode=0)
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
        (deploy / "lib.sh").write_text("host_arch() { echo amd64; }\ninstall_node() { :; }\ninstall_gh() { :; }\n")
        config = self.root / "etc/ai-workspace"
        config.mkdir(parents=True)
        token = "a" * 64
        app = "WORKER_TOKEN=" + token + "\nCUSTOM_SETTING=preserved\n"
        (config / "app.env").write_text(app)
        (self.root / "etc/os-release").write_text("ID=ubuntu\n")
        (self.root / "run/systemd/system").mkdir(parents=True)
        bootstrap = self.root / "uploaded-install.sh"
        bootstrap.write_text(script)
        stubs = self.root / "host-stubs.sh"
        stubs.write_text('''apt-get() { :; }
cloud-init() { :; }
id() { return 0; }
usermod() { :; }
systemctl() { :; }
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
                script = "set -euo pipefail\napp_host=work.example.com\npreview_host=preview.example.com\n" + block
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
        self.assertIn("ai-workspace-runner.service", self.deploy_text("rollback.sh"))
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
class InstallerUpdateTests(unittest.TestCase):
    """deploy/install.sh against real repositories, with the host's tools stubbed."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root / "opt/ai-workspace/source"
        self.config = self.root / "etc/ai-workspace"
        self.data = self.root / "var/lib/ai-workspace/workbench"
        self.lock = self.root / "var/lib/ai-workspace-update/lock"
        for folder in (self.config, self.data, self.root / "run/systemd/system", self.root / "etc/apt/apt.conf.d"):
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

    def prepare(self, *options, repo=None):
        """The installer's command and environment. Each run of the updater adds its options to `updates`."""
        script = (Path(__file__).resolve().parent.parent / "deploy/install.sh").read_text()
        script = script.replace("[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }", ":")
        self.assertEqual(script.count('bash "$deploy_dir/update.sh"'), 2)
        script = script.replace('bash "$deploy_dir/update.sh"', 'updater "$deploy_dir/update.sh"')
        for prefix in ("/etc/ai-workspace", "/etc/apt", "/etc/docker", "/etc/caddy", "/etc/os-release", "/opt/ai-workspace",
                       "/run/systemd/system", "/var/lib/ai-workspace", "/var/lib/workspace", "/var/lib/caddy"):
            script = script.replace(prefix, str(self.root) + prefix)
        # Host tools and accounts are another test's business.
        script = script.replace("host_arch >/dev/null\n", "install_node() { :; }; install_gh() { :; }; build_caddy() { :; }; ensure_runner() { :; }\n")
        installer = self.root / "install.sh"
        installer.write_text(script)
        stubs = self.root / "stubs.sh"
        stubs.write_text("""apt-get() { :; }
cloud-init() { :; }
id() { return 0; }
usermod() { :; }
systemctl() { :; }
docker() { :; }
ufw() { :; }
curl() { :; }
sleep() { :; }
updater() {
    flock -n "$FIXTURE_ROOT/var/lib/ai-workspace-update/lock" true || { echo 'the updater is locked out' >&2; return 1; }
    echo "run ${*:2}" >> "$FIXTURE_ROOT/updates"
}
runuser() { shift 3; "$@"; }
install() { for arg in "$@"; do case "$arg" in "$FIXTURE_ROOT"/*) mkdir -p "$arg" ;; esac; done; }
ssh-keygen() { echo key > "${@: -1}"; echo 'ssh-ed25519 AAAAhost' > "${@: -1}.pub"; }
""")
        return dict(args=["bash", str(installer), "--app", "work.example.com", "--preview", "preview.example.com",
                          "--repo", str(repo or self.origin), *options],
                    env=dict(self.env, BASH_ENV=str(stubs), FIXTURE_ROOT=str(self.root),
                             CLOUDFLARE_API_TOKEN="dns-fixture"), text=True)

    def install(self, *options, repo=None):
        return subprocess.run(**self.prepare(*options, repo=repo), capture_output=True)

    def updates(self):
        log = self.root / "updates"
        runs = log.read_text().splitlines() if log.exists() else []
        log.unlink(missing_ok=True)
        return [run.strip() for run in runs]

    def settings(self):
        return sorted(path.name for path in self.data.iterdir())

    def running(self, revision="HEAD"):
        """As deploy/update.sh leaves it once a release runs."""
        release = self.root / "opt/ai-workspace/releases/one"
        release.mkdir(parents=True)
        shutil.copytree(self.origin / "deploy", release / "deploy")
        (release / ".revision").write_text(self.git(self.origin, "rev-parse", revision))
        (self.root / "opt/ai-workspace/current").symlink_to(release)
        return release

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


if __name__ == "__main__":
    unittest.main()
