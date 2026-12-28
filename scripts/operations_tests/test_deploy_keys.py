"""scripts/launch.py: which deploy keys it deletes from GitHub."""
import contextlib
import io
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path
from unittest.mock import patch

from operations_tests.helpers import FakeCloudflare, FakeExistingHost, launch


class DeployKeyProofTests(unittest.TestCase):
    """`down` deletes a deploy key only under the ID that GitHub's answer to the launcher's own call gave, in that
    repository, while it is still that key; it names every other place where it finds the key, or cannot look.
    Through the commands themselves, for a server `up` makes and one of the owner's (`install`), with the real
    calls to `gh` answered by a fake GitHub that takes a key only once, and a person at the prompt."""

    KEY = "ssh-ed25519 AAAAhost ai-workspace"
    OLD, NEW = "owner/old", "someone/fork"

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "work.example.com.json"
        (self.root / "id.pub").write_text("ssh-ed25519 AAAAowner owner")
        (self.root / "id").write_text("private")
        self.github, self.ids, self.unreachable = {self.OLD: {}, self.NEW: {}}, itertools.count(1), set()
        # How the launcher's call adding the key ends after GitHub has it: answered, "lost" (no answer to read) or "interrupted".
        self.answer, self.gh_installed, self.person, self.public = "answered", True, None, False
        self.host, self.dns = FakeExistingHost(), FakeCloudflare()
        self.cloud = unittest.mock.MagicMock()
        self.cloud.find.return_value = None
        self.cloud.ssh_key.return_value = (7, True)
        self.cloud.firewall.return_value = 8
        self.cloud.create_server.return_value = 9
        self.cloud.wait_running.return_value = self.cloud.server.return_value = {
            "id": 9, "status": "running", "backup_window": "daily",
            "public_net": {"ipv4": {"ip": "8.8.4.4", "id": 101}, "ipv6": {"ip": "2001:db8::/64", "id": 102}}}

    def give(self, repository, key=KEY):
        """GitHub takes a key only once, wherever that is; it never reuses an ID."""
        key_id = next(self.ids)
        self.github[repository][key_id] = key
        return key_id

    def has(self, key=KEY):
        return any(same == key for keys in self.github.values() for same in keys.values())

    def gh(self, command, **kwargs):
        if command[:4] == ["gh", "api", "--method", "POST"]:
            repository = command[4].removeprefix("repos/").removesuffix("/keys")
            key = next(field[4:] for field in command if field.startswith("key="))
            self.assertIn("read_only=true", command)
            if self.has(key):
                return subprocess.CompletedProcess(command, 1, '{"message":"Validation Failed","errors":[{"message":"key is already in use"}]}',
                                                   "gh: Validation Failed (HTTP 422)")
            key_id = self.give(repository, key)
            if self.answer == "interrupted":
                raise KeyboardInterrupt  # after GitHub has it, before the launcher hears so
            return subprocess.CompletedProcess(command, 0, "" if self.answer == "lost" else json.dumps({"id": key_id, "key": key}), "")
        if command[:4] == ["gh", "api", "--paginate", "--slurp"]:
            repository = command[4].removeprefix("repos/").removesuffix("/keys")
            if repository in self.unreachable:
                return subprocess.CompletedProcess(command, 1, "", "HTTP 502")
            return subprocess.CompletedProcess(command, 0, json.dumps([[{"id": number, "key": key} for number, key in self.github[repository].items()]]), "")
        self.assertEqual(command[:4], ["gh", "api", "--method", "DELETE"])
        _, owner, name, _, number = command[4].split("/")
        del self.github[f"{owner}/{name}"][int(number)]
        return subprocess.CompletedProcess(command, 0, "", "")

    def asked(self, prompt):
        """A person adds the key by hand where the launcher showed it, unless it is there already."""
        if not self.has():
            self.give(self.person)
        if self.answer == "interrupted":
            raise KeyboardInterrupt
        return ""

    def launch(self, *arguments):
        """The command line, as a person runs it."""
        out = io.StringIO()
        with contextlib.ExitStack() as stack:
            for context in (
                patch.object(launch.subprocess, "run", self.gh),
                patch.object(launch.shutil, "which", lambda name: "gh" if self.gh_installed and name == "gh" else None),
                patch("builtins.input", self.asked),
                patch.object(launch, "public_repository", lambda name: self.public),
                patch.object(launch, "Hetzner", return_value=self.cloud), patch.object(launch, "Host", return_value=self.host),
                patch.object(launch, "ExistingHost", self.host), patch.object(launch, "Cloudflare", return_value=self.dns),
                patch.object(launch, "secret", return_value="x"), patch.object(launch.time, "sleep"),
                patch.object(launch, "reachable", return_value=True), patch.object(launch, "gateway_answers", return_value=False),
                patch.object(launch.urllib.request, "urlopen", side_effect=OSError), patch.object(launch.webbrowser, "open"),
                patch.dict(os.environ, {"CLOUDFLARE_API_TOKEN": "x"}), patch.object(sys, "stdin", io.StringIO("")),
                patch.object(sys, "argv", ["launch.py", *arguments]),
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out),
            ):
                stack.enter_context(context)
            code = launch.main()
        return code, out.getvalue()

    def up(self, kind, repository):
        self.person = repository
        repo_url = f"https://github.com/{repository}" if self.public else f"git@github.com:{repository}.git"
        names = ("--domain", "example.com", "--app", "work", "--preview", "preview", "--repo", repo_url,
                 "--receipt", str(self.path), "--no-browser")
        if kind == "server":
            return self.launch("up", *names, "--ssh-key", str(self.root / "id.pub"))
        return self.launch("install", "--host", "root@8.8.4.4", *names)

    def installed(self, kind, origin="this version"):
        """A server whose key the launcher added at the old repository. origin: what the receipt says of that,
        as this version writes it or as ad67f30 did, after its up finished or was interrupted just before
        it asked GitHub to add the key."""
        code, output = self.up(kind, self.OLD)
        self.assertEqual(code, 0, output)
        [entry] = self.receipt()["deploy_keys"]
        self.assertEqual((entry["repository"], entry["public_key"], entry.get("id")), (self.OLD, self.KEY, 1))
        if origin != "this version":
            receipt = {field: value for field, value in self.receipt().items() if field != "deploy_keys"}
            receipt.update({"deploy_key_new": True, "deploy_public_key": self.KEY})
            if origin == "ad67f30":
                receipt.update({"deploy_key_added": True, "deploy_key_id": 1})
            launch.save(self.path, receipt)

    def receipt(self):
        return launch.load_receipt(self.path)

    def move(self):
        """By hand, as Forks in docs/deployment.md says."""
        receipt = self.receipt()
        receipt["repository"] = f"git@github.com:{self.NEW}.git"
        launch.save(self.path, receipt)

    def move_key(self):
        """A person takes the key away at the old repository and adds it to the new one."""
        self.github[self.OLD].clear()
        return self.give(self.NEW)

    def down(self, *options):
        return self.launch("down", "--receipt", str(self.path), "--yes", *options)

    def named(self, output, repository):
        self.assertRegex(output, rf"\[person\] The server's deploy key \({re.escape(launch.fingerprint(self.KEY))}\) has access to {repository}, "
                                 "and GitHub did not tell the launcher that it added it there, under this ID, so it is left")

    def test_a_key_the_launcher_added_is_deleted_under_its_id(self):
        for kind in ("server", "host"):
            with self.subTest(kind):
                self.setUp()
                self.installed(kind)
                code, output = self.down()
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github, {self.OLD: {}, self.NEW: {}})
                self.assertNotIn("[person]", output)

    def test_a_key_added_by_hand_when_asked_is_left_and_named(self):
        """F12: without gh a person is asked, adds it, and `up` may be interrupted at the prompt."""
        for kind, interrupted, again in itertools.product(("server", "host"), (False, True), (False, True)):
            with self.subTest(kind, interrupted=interrupted, up_again=again):
                self.setUp()
                self.gh_installed, self.answer = False, "interrupted" if interrupted else "answered"
                self.assertEqual(self.up(kind, self.OLD)[0], 130 if interrupted else 0)
                self.assertEqual(list(self.github[self.OLD].values()), [self.KEY], "Added by hand")
                [entry] = self.receipt()["deploy_keys"]
                self.assertNotIn("id", entry)
                self.answer = "answered"
                if again:
                    self.assertEqual(self.up(kind, self.OLD)[0], 0)
                self.gh_installed = True  # `down` can look
                code, output = self.down()
                self.assertEqual(code, 0, output)
                self.assertEqual(list(self.github[self.OLD].values()), [self.KEY])
                self.named(output, self.OLD)

    def test_only_a_key_under_the_id_of_the_launchers_own_call_is_deleted(self):
        """F14: GitHub cannot list keys while `up` runs, so nothing can be looked up after the addition. Its answer
        gave an ID, or was lost or interrupted. Then a person may remove the key and add it again (another ID),
        and another `up` may run. Only the key still under the answered ID is deleted; any other is named."""
        for kind, answer, readded, again in itertools.product(("server", "host"), ("answered", "lost", "interrupted"), (False, True), (False, True)):
            with self.subTest(kind, answer=answer, added_again=readded, up_again=again):
                self.setUp()
                self.answer, self.unreachable = answer, {self.OLD}
                self.assertEqual(self.up(kind, self.OLD)[0], 130 if answer == "interrupted" else 0)
                self.assertEqual(self.github[self.OLD], {1: self.KEY}, "GitHub has it")
                self.assertEqual(self.receipt()["deploy_keys"][0].get("id"), 1 if answer == "answered" else None)
                self.answer = "answered"
                if readded:
                    self.github[self.OLD].clear()
                    self.assertEqual(self.give(self.OLD), 2)
                if again:
                    self.assertEqual(self.up(kind, self.OLD)[0], 0)
                    self.assertEqual(self.receipt()["deploy_keys"][0].get("id"), 1 if answer == "answered" else None)
                self.unreachable = set()
                code, output = self.down()
                self.assertEqual(code, 0, output)
                if answer == "answered" and not readded:
                    self.assertEqual(self.github[self.OLD], {})
                    self.assertNotIn("[person]", output)
                else:
                    self.assertEqual(self.github[self.OLD], {2 if readded else 1: self.KEY})
                    self.named(output, self.OLD)

    def test_a_key_a_person_moved_to_a_fork_is_left_and_named(self):
        """F13 without another `up`; F7 and F11 with one, from receipts of ad67f30."""
        for kind, origin, again in itertools.product(("server", "host"), ("this version", "ad67f30", "ad67f30 interrupted"), (False, True)):
            with self.subTest(kind, origin=origin, up_again=again):
                self.setUp()
                self.installed(kind, origin)
                self.move()
                moved = self.move_key()
                if again:  # On the server that is there: GitHub has its key already.
                    code, said = self.up(kind, self.NEW)
                    self.assertEqual(code, 0, said)
                    self.assertIn("`down` will leave it", said)
                code, output = self.down()
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
                self.named(output, self.NEW)

    def test_a_key_the_launcher_added_is_deleted_in_the_old_repository_after_a_move(self):
        for kind, again in itertools.product(("server", "host"), (False, True)):
            with self.subTest(kind, up_again=again):
                self.setUp()
                self.installed(kind)
                self.move()
                self.github[self.OLD][99] = "ssh-ed25519 AAAAsomebody"
                if again:
                    code, output = self.up(kind, self.NEW)
                    self.assertEqual(code, 1)
                    self.assertIn(f"at another repository than {self.NEW} (it was at {self.OLD})", output)
                code, output = self.down()
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github, {self.OLD: {99: "ssh-ed25519 AAAAsomebody"}, self.NEW: {}})

    def test_a_receipt_from_before_names_its_key_where_it_is(self):
        for kind, origin in itertools.product(("server", "host"), ("ad67f30", "ad67f30 interrupted")):
            with self.subTest(kind, origin=origin):
                self.setUp()
                self.installed(kind, origin)
                code, output = self.down()
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github[self.OLD], {1: self.KEY})
                self.named(output, self.OLD)

    def test_a_repository_that_cannot_be_looked_at_is_named(self):
        for kind in ("server", "host"):
            with self.subTest(kind):
                # Where a key is proven, `down` stops until it can look, or the owner says that the key is gone.
                self.setUp()
                self.installed(kind)
                self.move()
                self.unreachable = {self.OLD, self.NEW}
                code, output = self.down()
                self.assertEqual(code, 1)
                self.assertIn(f"Cannot list deploy keys for {self.OLD}", output)
                self.assertIn(f"Cannot list deploy keys for {self.OLD}", json.dumps(self.receipt()["teardown"]["errors"]))
                code, output = self.down("--deploy-key-removed")
                self.assertEqual(code, 0, output)
                self.assertIn(f"the server's deploy key at {self.OLD}", output)
                # Where none is, it names the repository and goes on.
                self.setUp()
                self.installed(kind)
                self.move()
                self.unreachable = {self.NEW}
                code, output = self.down()
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github[self.OLD], {})
                self.assertIn(f"[person] GitHub could not be asked about {self.NEW}, where the server's deploy key "
                              f"({launch.fingerprint(self.KEY)}) may still have access, so it is left there", output)

    def test_the_spelling_of_the_repository_is_not_a_move(self):
        self.installed("host")
        receipt = self.receipt()
        receipt["repository"] = f"ssh://git@github.com/{self.OLD.upper()}/"
        launch.save(self.path, receipt)
        self.assertEqual(self.launch("install", "--host", "root@8.8.4.4", "--domain", "example.com", "--app", "work", "--preview", "preview",
                                     "--repo", f"git@github.com:{self.OLD.upper()}.git", "--receipt", str(self.path), "--no-browser")[0], 0)
        self.assertEqual(self.down()[0], 0)
        self.assertEqual(self.github[self.OLD], {})

    def test_a_public_installation_moved_by_hand_to_a_private_repository_names_its_key(self):
        for kind, options in (("server", ()), ("host", ()), ("host", ("--purge",))):
            with self.subTest(kind=kind, options=options):
                self.setUp()
                self.public = True
                code, output = self.up(kind, self.OLD)
                self.assertEqual(code, 0, output)
                self.assertFalse(self.receipt().get("deploy_keys"))
                self.assertNotIn("/etc/ai-workspace/deploy-key.pub", self.host.files)
                # Documented manual move to a private repository without another `up`.
                self.host.files.update({"/etc/ai-workspace/deploy-key", "/etc/ai-workspace/deploy-key.pub"})
                moved = self.give(self.NEW)
                self.move()
                code, output = self.down(*options)
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
                self.named(output, self.NEW)
                if "--purge" in options:
                    self.assertNotIn("/etc/ai-workspace/deploy-key.pub", self.host.files)
        # Unreachable GitHub still names the moved private repository and key fingerprint.
        for kind, options in (("server", ()), ("host", ("--purge",))):
            with self.subTest(unreachable=kind, options=options):
                self.setUp()
                self.public = True
                self.assertEqual(self.up(kind, self.OLD)[0], 0)
                self.host.files.update({"/etc/ai-workspace/deploy-key", "/etc/ai-workspace/deploy-key.pub"})
                moved = self.give(self.NEW)
                self.move()
                self.unreachable = {self.NEW}
                code, output = self.down(*options)
                self.assertEqual(code, 0, output)
                self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
                self.assertIn(f"[person] GitHub could not be asked about {self.NEW}, where the server's deploy key "
                              f"({launch.fingerprint(self.KEY)}) may still have access, so it is left there", output)
        # Interrupted host --purge retry remembers the discovered key even after purge deleted the file.
        self.setUp()
        self.public = True
        self.assertEqual(self.up("host", self.OLD)[0], 0)
        self.host.files.update({"/etc/ai-workspace/deploy-key", "/etc/ai-workspace/deploy-key.pub"})
        moved = self.give(self.NEW)
        self.move()
        real_api = self.dns.api
        self.dns.api = unittest.mock.Mock(side_effect=RuntimeError("network request failed"))
        code, output = self.down("--purge")
        self.assertEqual(code, 1, output)
        self.assertIn("Not finished: dns-records", output)
        self.assertNotIn("/etc/ai-workspace/deploy-key.pub", self.host.files)
        self.dns.api = real_api
        code, output = self.down("--purge")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
        self.named(output, self.NEW)

    def test_a_public_installation_without_a_deploy_key_tears_down_cleanly(self):
        for kind, options in (("server", ()), ("host", ()), ("host", ("--purge",))):
            with self.subTest(kind=kind, options=options):
                self.setUp()
                self.public = True
                code, output = self.up(kind, self.OLD)
                self.assertEqual(code, 0, output)
                self.assertNotIn("/etc/ai-workspace/deploy-key.pub", self.host.files)
                self.gh_installed, self.unreachable = False, {self.OLD}
                code, output = self.down(*options)
                self.assertEqual(code, 0, output)
                self.assertNotIn("[person]", output)
                self.assertNotIn("github-key", output)

    def test_a_failed_server_lookup_during_down_still_discovers_and_names_the_moved_key(self):
        with self.subTest("public move with transient cloud.server failure"):
            self.setUp()
            self.public = True
            self.assertEqual(self.up("server", self.OLD)[0], 0)
            self.host.files.update({"/etc/ai-workspace/deploy-key", "/etc/ai-workspace/deploy-key.pub"})
            moved = self.give(self.NEW)
            self.move()
            server = self.cloud.server.return_value
            self.cloud.server.side_effect = [RuntimeError("transient provider error"), server]
            code, output = self.down()
            self.assertEqual(code, 1, output)
            self.assertIn("server", self.receipt()["teardown"]["done"])
            self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
            self.named(output, self.NEW)
            code, output = self.down()
            self.assertEqual(code, 0, output)
            self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
            self.named(output, self.NEW)

        with self.subTest("public move with transient cloud.server failure and unreachable GitHub"):
            self.setUp()
            self.public = True
            self.assertEqual(self.up("server", self.OLD)[0], 0)
            self.host.files.update({"/etc/ai-workspace/deploy-key", "/etc/ai-workspace/deploy-key.pub"})
            moved = self.give(self.NEW)
            self.move()
            server = self.cloud.server.return_value
            self.cloud.server.side_effect = [RuntimeError("transient provider error"), server]
            self.unreachable = {self.NEW}
            expected = (f"[person] GitHub could not be asked about {self.NEW}, where the server's deploy key "
                        f"({launch.fingerprint(self.KEY)}) may still have access, so it is left there")
            code, output = self.down()
            self.assertEqual(code, 1, output)
            self.assertIn(expected, output)
            code, output = self.down()
            self.assertEqual(code, 0, output)
            self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
            self.assertIn(expected, output)

        with self.subTest("deleted proven key stays done while retained key re-names on retry"):
            self.setUp()
            self.installed("server")
            moved = self.give(self.NEW)
            self.move()
            server = self.cloud.server.return_value
            self.cloud.server.side_effect = [RuntimeError("transient provider error"), server]
            code, output = self.down()
            self.assertEqual(code, 1, output)
            teardown = self.receipt()["teardown"]
            self.assertIn(f"github-key:{self.OLD}", teardown["done"])
            self.assertNotIn(f"github-key:{self.NEW}", teardown["done"])
            self.assertEqual(teardown["preserved"], [f"github-key:{self.NEW}"])
            self.named(output, self.NEW)
            # Proven OLD key stays done and is not queried on retry.
            self.unreachable = {self.OLD}
            code, output = self.down()
            self.assertEqual(code, 0, output)
            self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
            self.named(output, self.NEW)

        with self.subTest("--deploy-key-removed acknowledges retained key on retry"):
            self.setUp()
            self.installed("server")
            moved = self.give(self.NEW)
            self.move()
            server = self.cloud.server.return_value
            self.cloud.server.side_effect = [RuntimeError("transient provider error"), server]
            code, output = self.down()
            self.assertEqual(code, 1, output)
            self.unreachable = {self.NEW}
            code, output = self.down("--deploy-key-removed")
            self.assertEqual(code, 0, output)
            self.assertEqual(self.github, {self.OLD: {}, self.NEW: {moved: self.KEY}})
            self.assertIn(f"Not looked up, as --deploy-key-removed says that it is gone: the server's deploy key at {self.NEW}", output)
