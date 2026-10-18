#!/usr/bin/env python3
"""Local-only checks: no cloud requests, SSH, Docker, or service mutations."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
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
        self.records_by_id = dict(records or {})
        self.calls = []

    def api(self, method, path, data=None):
        self.calls.append((method, path))
        record_id = path.rsplit("/", 1)[-1]
        if method == "GET" and "?type=" in path:
            kind = path.split("type=")[1].split("&")[0]
            name = path.split("name=")[1]
            return {"result": [dict(r, id=i) for i, r in self.records_by_id.items()
                               if r["type"] == kind and r["name"] == name]}
        if method == "GET":
            if record_id not in self.records_by_id:
                raise RuntimeError("HTTP 404")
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
        self.assertEqual(cloudflare.upsert("work.example.com", "A", "203.0.113.5", {"other"}), "other")
        self.assertEqual(cloudflare.records_by_id["other"]["content"], "203.0.113.5")
        self.assertFalse(cloudflare.records_by_id["other"]["proxied"])
        created = cloudflare.upsert("*.preview.example.com", "A", "203.0.113.5", set())
        self.assertEqual(cloudflare.upsert("*.preview.example.com", "A", "203.0.113.5", set()), created)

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
            receipt.write_text(json.dumps({"server_id": 12, "domain": "example.com"}))
            with patch.object(launch, "request") as request, patch.object(launch, "secret") as secret:
                with self.assertRaisesRegex(RuntimeError, "--confirm 12"):
                    launch.down(SimpleNamespace(receipt=str(receipt), confirm="yes"))
                request.assert_not_called()
                secret.assert_not_called()

    def test_up_records_each_resource_and_keeps_the_dns_token_off_command_lines(self):
        with tempfile.TemporaryDirectory() as temp:
            key = Path(temp) / "id_ed25519.pub"
            key.write_text("ssh-ed25519 AAAAfixture owner@laptop")
            receipt_path = Path(temp) / "receipt.json"
            hetzner = unittest.mock.MagicMock()
            hetzner.ssh_key.return_value = (7, True)
            hetzner.firewall.return_value = 8
            hetzner.create_server.return_value = 9
            hetzner.server.return_value = {"id": 9, "public_net": {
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


if __name__ == "__main__":
    unittest.main()
