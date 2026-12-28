"""scripts/launch.py: install, status and down on a server of the owner's."""
import contextlib
import errno
import io
import itertools
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
import unittest.mock
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from operations_tests.helpers import FakeCloudflare, FakeExistingHost, launch


class HostInstallTests(unittest.TestCase):
    """launch.py install, status and down for a server that stays."""

    NAMES = "--app ai.team.example.com --preview preview.ai.team.example.com --repo https://github.com/owner/fork"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "ai.team.example.com.json"
        self.host, self.dns, self.open_ports, self.exposed = FakeExistingHost(), FakeCloudflare(), {80, 443}, False
        # GitHub's deploy keys at owner/fork by ID, and what adding one does: "added" (by the launcher's call) or "asked" (of a person).
        self.github, self.ids, self.key_removed, self.added = {}, itertools.count(7), [], "asked"

    def add(self, repository, key, app_host):
        self.assertEqual(repository, "owner/fork")
        if key in self.github.values():
            return "exists", None
        key_id = next(self.ids)
        self.github[key_id] = key
        return (self.added, key_id) if self.added == "added" else (self.added, None)

    def list_keys(self, repository):
        self.assertEqual(repository, "owner/fork")
        return [{"id": key_id, "key": key} for key_id, key in self.github.items()]

    def removed(self, repository, key_id):
        self.assertEqual(repository, "owner/fork")
        self.key_removed.append(self.github.pop(key_id))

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
                patch.object(launch, "public_repository", return_value=public), patch.object(launch, "add_deploy_key", lambda *a: self.add(*a)),
                patch.object(launch, "github_keys", lambda *a: self.list_keys(*a)),
                patch.object(launch, "remove_deploy_key", lambda *a: self.removed(*a)), patch.object(launch.shutil, "which", return_value=None),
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
        self.host.caddy_env = "APP_HOST=x\nCLOUDFLARE_API_TOKEN=t\n"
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

    def test_only_the_id_githubs_answer_gave_proves_the_launcher_added_the_key(self):
        key = "ssh-ed25519 AAAAhost ai-workspace"
        def run(result, present=RuntimeError("no gh"), **entry):
            """result: what adding it answers, with an ID or None; present: what GitHub then lists, or why it can't."""
            saved, host = {"deploy_keys": [{"repository": "owner/repo", "public_key": key, **entry}] if entry else []}, FakeExistingHost()
            def add(repository, public_key, app_host):
                [saving] = [e for e in json.loads(self.path.read_text())["deploy_keys"] if e["repository"] == repository]
                self.assertEqual((saving["public_key"], "id" in saving), (key, False), "Saved before GitHub is asked, with no proof")
                return result
            lookup = {"side_effect": present} if isinstance(present, Exception) else {"return_value": 3 if present else None}
            with patch.object(launch, "matching_deploy_key", **lookup), patch.object(launch, "add_deploy_key", side_effect=add) as adding, \
                    patch.object(launch.shutil, "which", return_value="gh"), contextlib.redirect_stdout(io.StringIO()) as output, \
                    contextlib.redirect_stderr(io.StringIO()):
                launch.give_deploy_key(host, self.path, saved, "owner/repo", "ai.example.com")
            self.assertEqual(json.loads(self.path.read_text()), saved)
            [left] = saved["deploy_keys"]
            self.assertEqual("`down` will leave it" in output.getvalue(), "id" not in left and adding.call_count == 1, "The owner hears of it")
            return left.get("id"), adding.call_count
        # Only the ID in the answer to the launcher's own call, whatever can be looked up afterwards.
        for present in (True, False, RuntimeError("gh failed")):
            self.assertEqual(run(("added", 5), present), (5, 1))
            self.assertEqual(run(("lost", None), present), (None, 1), "Added, but the answer could not be read")
        self.assertEqual(run(("exists", None), True), (None, 1), "There already, maybe from an interrupted call")
        self.assertEqual(run(("exists", None)), (None, 1))
        self.assertEqual(run(("asked", None)), (None, 1), "A person added it")
        self.assertEqual(run(("added", 5), public_key=key), (5, 1), "Saved before a call that may have been interrupted: it is made again")
        self.assertEqual(run(("exists", None), True, public_key=key), (None, 1), "That call had added it")
        self.assertEqual(run(("added", 6), id=5), (5, 0), "GitHub answered once; not asked again")
        self.assertEqual(run(("added", 6), answer="asked"), (None, 0), "A person was asked once; not asked again")
        self.assertEqual(run(("added", 6), answer="exists"), (None, 0))
        with self.assertRaisesRegex(RuntimeError, "at another repository"):
            run(("exists", None), False)

    def test_add_deploy_key_takes_the_id_from_githubs_answer_to_its_own_call(self):
        def gh(code, stdout="", stderr=""):
            return patch.object(launch.subprocess, "run", return_value=subprocess.CompletedProcess([], code, stdout, stderr))
        cases = ((gh(0, '{"id": 42, "key": "ssh-ed25519 AAAAk", "read_only": true}'), ("added", 42)),
                 (gh(0, ""), ("lost", None)), (gh(0, '{"id": "42"}'), ("lost", None)), (gh(0, '[{"id": 42}]'), ("lost", None)),
                 (gh(1, '{"message":"Validation Failed","errors":[{"message":"key is already in use"}]}', "gh: Validation Failed (HTTP 422)"),
                  ("exists", None)),
                 (gh(1, "", "HTTP 403"), ("asked", None)))
        for runs, expected in cases:
            with self.subTest(expected), runs as run, patch.object(launch.shutil, "which", return_value="gh"), \
                    patch("builtins.input", return_value="") as asked, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(launch.add_deploy_key("owner/repo", "ssh-ed25519 AAAAk c", "ai.example.com"), expected)
            self.assertEqual(run.call_args.args[0], ["gh", "api", "--method", "POST", "repos/owner/repo/keys", "-f", "title=AI Workspace ai.example.com",
                                                     "-f", "key=ssh-ed25519 AAAAk c", "-F", "read_only=true"])
            self.assertEqual(asked.called, expected[0] == "asked")
        with patch.object(launch.shutil, "which", return_value=None), patch("builtins.input", return_value="") as asked, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(launch.add_deploy_key("owner/repo", "ssh-ed25519 AAAAk c", "ai.example.com"), ("asked", None))

    def test_down_leaves_a_deploy_key_that_was_there_before(self):
        self.github[3] = "ssh-ed25519 AAAAhost ai-workspace"
        code, output = self.install(public=False)
        self.assertEqual(code, 0, output)
        self.assertIn("`down` will leave it", output)
        code, output = self.down("--yes")
        self.assertEqual(code, 0, output)
        self.assertIn(f"[person] The server's deploy key ({launch.fingerprint('ssh-ed25519 AAAAhost')}) has access to owner/fork", output)
        self.assertEqual(self.key_removed, [])
        # Once a person took it away, the launcher's own addition is taken back.
        self.github.clear()
        self.added = "added"
        self.assertEqual(self.install(public=False)[0], 0)
        self.assertEqual(self.down("--yes")[0], 0)
        self.assertEqual((self.key_removed, self.github), (["ssh-ed25519 AAAAhost ai-workspace"], {}))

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

    def external(self, **answers):
        """Runs `install --proxy external` with what deploy/check-proxy.py returns."""
        def check(command, **kwargs):
            self.assertEqual(command[1:], [str(launch.ROOT / "deploy/check-proxy.py"), "--app", "ai.team.example.com",
                                           "--preview", "preview.ai.team.example.com", "--instance", "run-1"])
            return SimpleNamespace(returncode=answers.get("proxy", 0))
        with patch.object(launch.subprocess, "run", side_effect=check) as ran:
            code, output = self.install(*answers.get("options", ("--proxy", "external")), token=answers.get("token"))
        return code, output, ran.call_count

    def test_certificates_on_demand_need_no_token_and_say_that_dns_comes_first(self):
        # A token that happens to be set here makes the records, and does not go to the server.
        code, output = self.install("--tls", "on-demand")
        self.assertEqual(code, 0, output)
        self.assertEqual(len(self.dns.records_by_id), 2)
        for command, stdin in self.host.calls:
            self.assertNotIn("dns-fixture", command + (stdin or ""))
        self.assertIn("--tls on-demand", self.host.ran("--check")[0])
        self.assertIn("--tls on-demand", self.host.ran("bash /root/ai-workspace-install.sh")[0])
        self.assertIn("[person] Certificates wait for DNS", output)
        self.assertIn("Verify: curl -fsS https://ai.team.example.com/api/health", output)
        self.assertEqual(self.receipt()["front_door"], "on-demand")
        self.setUp()
        code, output = self.install("--tls", "on-demand", token=None)
        self.assertEqual(code, 0, output)
        self.assertNotIn("token is needed", output)
        self.assertEqual(self.dns.calls, [])

    def test_behind_the_owners_web_server_their_proxy_is_tested_from_here(self):
        self.open_ports = {443}  # what it does on port 80 is theirs to decide
        code, output, tests = self.external()
        self.assertEqual((code, tests), (0, 1), output)
        self.assertIn("--proxy external", self.host.ran("bash /root/ai-workspace-install.sh")[0])
        self.assertNotIn("token", output)
        self.assertNotIn("certificates", output.lower())
        self.assertEqual([call for call in self.host.ran("for service in") if "caddy" in call], [])
        self.assertEqual(self.receipt()["front_door"], "external")
        # Through it the workbench cannot be reached: the install is not done, and the same command goes on.
        code, output, _ = self.external(proxy=1)
        self.assertEqual(code, 1)
        self.assertIn('docs/deployment.md, "Behind your own web server"', output)
        self.assertIn("check-proxy.py --app ai.team.example.com --preview preview.ai.team.example.com\n", output)
        self.assertIn("https://ai.team.example.com/setup#code=ABCD-EFGH", output)
        # This computer could not ask: said so, and not a failure.
        code, output, _ = self.external(proxy=3)
        self.assertEqual(code, 0, output)
        self.assertIn("NOT TESTED", output)
        code, output, _ = self.external(proxy=4)
        self.assertEqual(code, 0, output)
        self.assertIn("Not tested: the certificate for previews", output)

    def test_a_rerun_follows_what_the_server_has(self):
        for env, options, front, token in (
            ("PROXY=external", (), "external", False), ("PROXY=caddy TLS=on-demand", (), "on-demand", False), ("APP_HOST=x", (), "cloudflare", True),
            ("PROXY=external", ("--proxy", "caddy"), "cloudflare", True), ("PROXY=external", ("--proxy", "caddy", "--tls", "on-demand"), "on-demand", False),
            ("PROXY=caddy TLS=on-demand", ("--tls", "cloudflare"), "cloudflare", True), ("PROXY=caddy TLS=cloudflare", ("--proxy", "external"), "external", False)):
            with self.subTest(env=env, options=options):
                self.setUp()
                self.host.caddy_env = env
                code, output, tests = self.external(options=options, token="dns-fixture")
                self.assertEqual((code, tests), (0, 1 if front == "external" else 0), output)
                self.assertEqual(self.receipt()["front_door"], front)
                self.assertEqual(any("dns-fixture" in (stdin or "") for _, stdin in self.host.calls), token)
                for command in (self.host.ran("--check")[0], self.host.ran("bash /root/ai-workspace-install.sh")[0]):
                    self.assertEqual([option for option in ("--proxy caddy", "--proxy external", "--tls cloudflare", "--tls on-demand") if option in command],
                                     [f"{name} {value}" for name, value in zip(options[::2], options[1::2])], "Only what was asked for")

    def test_contradictions_stop_before_anything_is_done(self):
        for env, options, words in ((None, ("--proxy", "external", "--tls", "on-demand"), "leave --tls out"),
                                    ("PROXY=external", ("--tls", "on-demand"), "add --proxy caddy")):
            self.host.caddy_env = env
            code, output = self.install(*options)
            self.assertEqual(code, 1)
            self.assertIn(words, output)
        self.assertEqual((self.host.ran("--app"), self.dns.calls, self.path.exists()), ([], [], False))

    def test_a_server_that_does_not_answer_what_is_in_front_is_not_taken_for_a_new_one(self):
        self.host.status = {"caddy.env; then": 255}
        code, output = self.install()
        self.assertEqual(code, 1)
        self.assertIn("did not answer what is in front of the workbench", output)
        self.assertEqual((self.host.ran("--app"), self.path.exists()), ([], False))

    def test_an_interrupted_first_install_remembers_what_was_asked(self):
        self.host.status = {"bash /root/ai-workspace-install.sh": 1}
        self.assertEqual(self.external()[0], 1)
        self.host.status = {}
        self.host.calls.clear()
        code, output, tests = self.external(options=())
        self.assertEqual((code, tests), (0, 1), output)
        self.assertIn("--proxy external", self.host.ran("bash /root/ai-workspace-install.sh")[0])

    def test_status_asks_the_server_what_is_in_front(self):
        self.assertEqual(self.install()[0], 0)
        self.host.caddy_env = "PROXY=external"  # switched there
        code, output = self.launch("status", "--receipt", str(self.path))
        self.assertEqual(code, 0, output)
        self.assertIn('"front_door": "external"', output)
        self.assertNotIn("caddy", output)
        self.host.fails = lambda call: "caddy.env" in call
        code, output = self.launch("status", "--receipt", str(self.path))
        self.assertIn('"error": "The server did not answer', output)

    def test_status_works_without_a_cloud(self):
        self.assertEqual(self.install()[0], 0)
        code, output = self.launch("status", "--receipt", str(self.path))
        self.assertEqual(code, 0, output)
        self.assertIn('"ai-workspace-worker": "active"', output)
        self.assertIn('"host": "root@8.8.4.4"', output)
        self.assertIn("Health: unreachable", output)

    def test_down_stops_and_keeps_then_install_resumes(self):
        self.added = "added"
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
                self.added = "added"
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
        github_keys, remove_deploy_key = launch.github_keys, launch.remove_deploy_key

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

            def through_gh(real):
                def call(*args):
                    with patch.object(launch.subprocess, "run", gh), patch.object(launch.shutil, "which", return_value="gh"):
                        return real(*args)
                return call
            self.host.fails = lambda call: fails("server", call)
            self.dns.api = api
            with patch.object(self, "list_keys", through_gh(github_keys)), patch.object(self, "removed", through_gh(remove_deploy_key)):
                return (*self.down("--yes", *options), calls)
        for options in ((), ("--purge",)):
            fail_at = 0
            while True:
                fail_at += 1
                self.setUp()
                self.added = "added"  # So it is the launcher's to take back.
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
                    self.assertEqual(self.receipt()["deploy_keys"][0]["public_key"], key)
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
