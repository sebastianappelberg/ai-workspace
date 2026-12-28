"""What is in front of the application: the workbench's Caddy, the owner's, or another proxy."""
import concurrent.futures
import io
import itertools
import json
import os
import re
import shutil
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

from operations_tests.helpers import FRONT_DOOR_HOST, LOOKS, ROOT, check_proxy, InstalledHost, InstallerHost


@unittest.skipUnless(os.name != "nt" and shutil.which("bash") and shutil.which("git"), "Installer runs on a Linux host")
class FrontDoorTests(InstallerHost):
    """Each way to have something in front of the application: a first install, switching, and what stops in between."""

    UNIT, CADDYFILE, BINARY = "etc/systemd/system/caddy.service", "etc/caddy/Caddyfile", "usr/local/bin/caddy"
    # systemd as files: a unit is up while run/NAME exists. FAIL names what counts, as a pattern of calls, and which of them fails.
    HOST = FRONT_DOOR_HOST

    def setUp(self):
        super().setUp()
        (self.root / "run").mkdir(exist_ok=True)
        (self.root / "usr/local/bin").mkdir(parents=True)
        shutil.copytree(self.origin / "deploy", self.root / "release/deploy")

    def run_install(self, *options, proxy=":", token="dns-fixture", fail_at=None):
        prepared = self.prepare("--channel", "main", *options, stubs=self.HOST.replace("PROXY", proxy))
        # Its Caddy is built by the real function's place, which is recorded.
        script = Path(prepared["args"][1])
        script.write_text(script.read_text().replace("build_caddy() { :; }", f'build_caddy() {{ counted build_caddy && touch "{self.root}/usr/local/bin/caddy"; }}'))
        for name in ("calls", "counted"):
            (self.root / name).unlink(missing_ok=True)
        prepared["env"].pop("CLOUDFLARE_API_TOKEN")
        prepared["env"].update({**({"CLOUDFLARE_API_TOKEN": token} if token else {}), **({"FAIL_AT": str(fail_at)} if fail_at else {})})
        return subprocess.run(**prepared, capture_output=True, start_new_session=True, stdin=subprocess.DEVNULL)

    def ran(self, *options, **kwargs):
        result = self.run_install(*options, **kwargs)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def written(self):
        return (self.config / "caddy.env").read_text().splitlines()

    def record(self):
        return [line.replace(f"{self.root}", "") for line in (self.root / "var/lib/ai-workspace-update/installed").read_text().splitlines()]

    def calls(self):
        return (self.root / "calls").read_text().splitlines()

    OURS = ["directory /var/lib/caddy", "user caddy"]
    NAMES = ["APP_HOST=work.example.com", "PREVIEW_HOST=preview.example.com"]

    def stands(self, front):
        """That the server is as a first install with this choice leaves it: configuration, record, files and services."""
        self.assertEqual(self.written(), self.NAMES + {
            "cloudflare": ["PROXY=caddy", "TLS=cloudflare", "CLOUDFLARE_API_TOKEN=dns-fixture"],
            "on-demand": ["PROXY=caddy", "TLS=on-demand"], "external": ["PROXY=external"]}[front])
        self.assertEqual((self.config / "caddy.env").stat().st_mode & 0o777, 0o600)
        mine = front != "external"
        self.assertEqual(sorted(line for line in self.record() if "caddy" in line or "pending" in line), self.OURS if mine else [])
        for path in (self.UNIT, self.CADDYFILE, self.BINARY, "var/lib/caddy", "run/caddy"):
            self.assertEqual((self.root / path).exists(), mine, path)
        self.assertEqual("caddy:" in (self.root / "passwd").read_text() if (self.root / "passwd").exists() else False, mine)
        if mine:
            wanted = (self.origin / "deploy" / ("Caddyfile.on-demand" if front == "on-demand" else "Caddyfile")).read_text()
            self.assertEqual((self.root / self.CADDYFILE).read_text(), wanted)
            self.assertEqual((self.root / "run/Caddyfile").read_text(), wanted, "What Caddy runs with")

    OPTIONS = {"cloudflare": ("--proxy", "caddy", "--tls", "cloudflare"), "on-demand": ("--proxy", "caddy", "--tls", "on-demand"), "external": ("--proxy", "external")}

    def test_a_first_install_in_each_mode_and_a_rerun_without_options(self):
        for front, options in (("cloudflare", ()), ("cloudflare", ("--tls", "cloudflare")), ("on-demand", ("--tls", "on-demand")), ("external", ("--proxy", "external"))):
            with self.subTest(options):
                self.setUp()
                output = self.ran(*options)
                self.stands(front)
                self.assertNotIn("dns-fixture", output)
                self.assertEqual("[person] Certificates wait for DNS" in output, front == "on-demand")
                self.assertEqual([call for call in self.calls() if call.startswith("check-proxy")], [
                    "check-proxy --app work.example.com --preview preview.example.com --instance 0a-1b"] if front == "external" else [])
                if front == "external":
                    self.assertFalse([call for call in self.calls() if "caddy" in call])
                self.ran(token=None)
                self.stands(front)

    def test_the_owners_own_caddy_is_not_touched_in_any_step(self):
        """A packaged Caddy has the same unit name, user, configuration and data directory."""
        theirs = ("etc/caddy/Caddyfile", "usr/bin/caddy", "lib/systemd/system/caddy.service", "var/lib/caddy/certificate")
        for path in theirs:
            self.put(path)
        self.put("passwd", "caddy:x:990:990::/var/lib/caddy:/x\n")
        self.ran("--proxy", "external")
        self.ran()
        for path in theirs:
            self.assertEqual((self.root / path).read_text(), "theirs")
        self.assertIn("caddy:x:990", (self.root / "passwd").read_text())
        self.assertFalse([line for line in self.record() if "caddy" in line])
        self.assertFalse([call for call in self.calls() if "caddy" in call])

    def test_every_switch_leaves_what_a_first_install_would(self):
        for before in self.OPTIONS:
            for after in self.OPTIONS:
                with self.subTest(before=before, after=after):
                    self.setUp()
                    self.ran(*self.OPTIONS[before])
                    self.put("etc/ai-workspace/caddy.env", (self.config / "caddy.env").read_text() + "XDG_DATA_HOME=/mine\n")
                    self.ran(*self.OPTIONS[after])
                    self.assertIn("XDG_DATA_HOME=/mine", self.written(), "The owner's own line")
                    self.put("etc/ai-workspace/caddy.env", (self.config / "caddy.env").read_text().replace("XDG_DATA_HOME=/mine\n", ""))
                    self.stands(after)

    def stopped_switches(self, before, after, again):
        """Every command of a switch fails in turn, and the installer runs again: without options, with the same, or with the ones from before."""
        fail_at = 0
        while True:
            fail_at += 1
            self.setUp()
            self.ran(*self.OPTIONS[before])
            result = self.run_install(*self.OPTIONS[after], fail_at=fail_at)
            if "fixture: " not in result.stderr:
                self.assertEqual(result.returncode, 0, result.stderr)
                return fail_at
            failed = (self.root / "counted").read_text().splitlines()[fail_at - 1]
            about = f"{before} to {after}, then {again}; failed: {failed}\n{result.stdout}{result.stderr}"
            if "external" not in (before, after):
                self.assertTrue((self.root / "run/caddy").exists() or "caddy" in failed, about)
            if (self.root / self.CADDYFILE).exists() and (self.root / self.CADDYFILE).read_text() == (self.origin / "deploy/Caddyfile").read_text():
                self.assertIn("CLOUDFLARE_API_TOKEN=dns-fixture", self.written(), "Caddy needs it after a restart of the server: " + about)
            self.ran(*again)
            now = "external" if "PROXY=external" in self.written() else "on-demand" if "TLS=on-demand" in self.written() else "cloudflare"
            self.assertIn(now, (before, after), about)
            if again:
                self.assertEqual(now, after if again == self.OPTIONS[after] else before, about)
            self.stands(now)

    def test_a_switch_that_stops_at_any_command_leaves_a_server_that_works_and_can_go_on(self):
        def case(choice):
            host = FrontDoorTests()
            try:
                return host.stopped_switches(*choice)
            finally:
                host.doCleanups()
        choices = [(before, after, again) for before in self.OPTIONS for after in self.OPTIONS if before != after
                   for again in ((), self.OPTIONS[after], self.OPTIONS[before])]
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            for choice, calls in zip(choices, pool.map(case, choices)):
                self.assertGreater(calls, 8, choice)

    def test_a_caddy_that_does_not_start_fails_the_install_with_its_log(self):
        for options in ((), ("--tls", "on-demand")):
            self.setUp()
            self.put("caddy-breaks")
            result = self.run_install(*options)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Caddy, the web server in front of the workbench, does not run", result.stderr)
            self.assertIn("sudo journalctl -u caddy -n 50", result.stderr)
            self.assertNotIn("Finish setup", result.stdout)
            (self.root / "caddy-breaks").unlink()
            self.ran()
            self.stands("on-demand" if options else "cloudflare")

    def test_a_configuration_that_does_not_start_gives_way_to_the_one_that_did(self):
        self.ran()
        breaks = self.HOST.replace("! -e $FIXTURE_ROOT/caddy-breaks", "! $(<$FIXTURE_ROOT/etc/caddy/Caddyfile) == *on_demand*")
        with patch.object(FrontDoorTests, "HOST", breaks):
            result = self.run_install("--tls", "on-demand")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not start with --tls on-demand, so it runs with --tls cloudflare again", result.stderr)
        self.stands("cloudflare")

    def test_the_owners_web_server_is_judged_by_what_comes_through_it(self):
        for proxy, words in (("echo 'FAILED      https://x: no'; return 1", "does not lead to the workbench as it must"), ("return 3", "nothing answers on port 443")):
            result = self.run_install("--proxy", "external", proxy=proxy)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(words, result.stderr)
            self.assertNotIn("Finish setup", result.stdout)
        # Behind a router that does not lead back, it is asked on this server itself, and that is said.
        output = self.ran(proxy="[[ $* == *--connect* ]] || return 3")
        self.assertIn("Not tested: whether the hostnames lead to your web server", output)
        self.stands("external")
        # One that obtains certificates on demand refuses a name that is no session's.
        output = self.ran(proxy="[[ $* == *--connect* ]] && return 4 || return 3")
        self.assertIn("Not tested: whether the hostnames lead to your web server", output)
        self.assertIn("\nNot tested: the certificate for previews", output)

    def test_a_caddy_from_before_the_record_goes_and_its_user_and_directory_stay(self):
        self.ran()
        # As the installer of 90d4536 left it: no record, and the worker's unit.
        self.put("var/lib/ai-workspace-update/installed", "")
        shutil.copy(self.origin / "deploy/ai-workspace-worker.service", self.root / "etc/systemd/system/")
        self.ran("--proxy", "external")
        self.assertEqual([line for line in self.record() if "caddy" in line], ["left user caddy", "left directory /var/lib/caddy"])
        self.assertFalse((self.root / self.UNIT).exists())
        self.assertTrue((self.root / "var/lib/caddy").exists())
        self.assertIn("caddy:", (self.root / "passwd").read_text())
        self.ran("--proxy", "caddy")
        self.assertTrue((self.root / "run/caddy").exists())
        self.assertNotIn("user caddy", self.record(), "It did not make it")

    def test_an_old_line_about_caddys_directory_does_not_make_one_the_workbenchs(self):
        """The unit comes before the directory and goes after it, so without the unit a line about it says nothing."""
        self.put("var/lib/ai-workspace-update/installed", f"install\ndirectory {self.root}/var/lib/caddy\n")
        self.put("var/lib/caddy/certificate", "theirs")
        result = self.run_install()
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(f"already here, and not made by this installer: {self.root}/var/lib/caddy\n", result.stdout)
        self.assertEqual((self.root / "var/lib/caddy/certificate").read_text(), "theirs")

    def test_what_stayed_after_a_switch_says_nothing_about_what_went(self):
        """Only one of the account and the directory was there before. The other is the owner's, if it is there after a switch."""
        for stayed, made, line, path, text, words in (
                ("var/lib/caddy", "passwd", "left directory /var/lib/caddy", "passwd", "caddy:x:990:990::/srv/shop:/x\n", "the user caddy exists (id 990, home /srv/shop, shell /x)"),
                ("passwd", "var/lib/caddy", "left user caddy", "var/lib/caddy/certificate", "theirs", "already here, and not made by this installer: ")):
            with self.subTest(line):
                self.setUp()
                self.ran()
                # As where the installer found it, which it then does not record.
                record = self.root / "var/lib/ai-workspace-update/installed"
                ours = f"directory {self.root}/var/lib/caddy" if stayed == "var/lib/caddy" else "user caddy"
                record.write_text("".join(entry + "\n" for entry in record.read_text().splitlines() if entry != ours))
                self.ran("--proxy", "external")
                self.assertEqual([entry for entry in self.record() if "caddy" in entry], [line])
                self.assertTrue((self.root / stayed).exists())
                before = record.read_text()
                self.put(path, text)
                result = self.run_install("--proxy", "caddy")
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(words, result.stdout)
                self.assertEqual((self.root / path).read_text(), text)
                self.assertEqual(record.read_text(), before)
                # Without it, what stayed is used again.
                (self.root / path).unlink()
                if (self.root / "var/lib/caddy").exists() and stayed == "passwd":
                    (self.root / "var/lib/caddy").rmdir()
                self.ran("--proxy", "caddy")
                self.assertTrue((self.root / "run/caddy").exists())

    def test_a_record_that_cannot_be_rewritten_stays_whole(self):
        for status in (2, 137):
            with self.subTest(status):
                self.setUp()
                self.ran()
                before = self.record()
                breaks = self.HOST + f"""
grep() {{ if [[ $1 == -vxF ]]; then echo half; return {status}; fi; command grep "$@"; }}
"""
                with patch.object(FrontDoorTests, "HOST", breaks):
                    result = self.run_install("--proxy", "external")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("could not be rewritten, so it stays as it is", result.stderr)
                self.assertLessEqual(set(before), set(self.record()))
                self.assertNotIn("half", self.record())
                self.ran()
                self.stands("external")

    def test_no_look_that_fails_counts_as_not_there(self):
        """Each look at the host fails in turn while the workbench's own Caddy goes. None lets the switch succeed on a guess."""
        def case(look):
            host = FrontDoorTests()
            host.setUp()
            try:
                host.ran()
                log = host.root / "looks"
                with patch.object(host, "HOST", host.HOST + f'LOOKED="{log}"\n' + LOOKS.replace("LOOK ))", f"{look} ))")):
                    result = host.run_install("--proxy", "external")
                looks = log.read_text().splitlines()
                if len(looks) < look:
                    host.assertEqual(result.returncode, 0, result.stderr)
                    return None
                about = f"look {look}: {looks[look - 1]}\n{result.stdout}{result.stderr}"
                host.assertNotEqual(result.returncode, 0, about)
                host.assertNotIn("is gone", result.stdout, about)
                host.ran("--proxy", "external")
                host.stands("external")
                return looks[look - 1]
            finally:
                host.doCleanups()
        seen = []
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            for start in itertools.count(1, 8):
                found = list(pool.map(case, range(start, start + 8)))
                seen += [look for look in found if look]
                if None in found:
                    break
        for words in ("stat", "caddy.service", "caddy.env", "installed"):
            self.assertTrue([look for look in seen if words in look], words)

    def test_a_configuration_the_owner_staged_beside_caddys_stays(self):
        staged = "etc/caddy/Caddyfile.next"
        self.put(staged)
        for options in ((), ("--tls", "on-demand"), ("--proxy", "external"), ("--proxy", "caddy")):
            self.ran(*options)
            self.assertEqual((self.root / staged).read_text(), "theirs", options)
            self.assertFalse((self.config / "Caddyfile.next").exists())

    def test_a_caddy_that_would_not_start_with_the_server_fails_the_install(self):
        refuses = self.HOST.replace("systemctl() {\n", 'systemctl() {\n    [[ "$1 ${*: -1}" != "enable caddy" ]] || return 1\n', 1)
        for options in ((), ("--tls", "on-demand")):
            with self.subTest(options):
                self.setUp()
                self.ran()
                with patch.object(FrontDoorTests, "HOST", refuses):
                    result = self.run_install(*options)
                self.assertTrue((self.root / "run/caddy").exists(), "It runs, which is not enough")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("could not be set to start with this server", result.stderr)
                self.assertIn("sudo systemctl enable caddy", result.stderr)
                self.assertNotIn("Finish setup", result.stdout)
                self.ran()
                self.stands("on-demand" if options else "cloudflare")

    def test_a_choice_that_could_not_be_read_is_never_an_answer(self):
        deploy = ROOT / "deploy"
        file = self.root / "front.env"
        for name in ("install.sh", "lib.sh", "uninstall.sh"):
            function = re.search(r"^front_door\(\) \{.*?^\}$", (deploy / name).read_text(), re.M | re.S)[0]

            def ask(stubs=""):
                return subprocess.run(["bash", "-c", f'set -euo pipefail\nfront_file=unused\n{stubs}\n{function}\nif ! front=$(front_door "$1"); then exit 9; fi; echo "$front"', "-", str(file)],
                                      capture_output=True, text=True)
            for text, front in (("", "cloudflare"), ("APP_HOST=x\n", "cloudflare"), ("PROXY=caddy\nTLS=on-demand\n", "on-demand"),
                                ("APP_HOST=x\nPROXY=external\nXPROXY=caddy", "external"), ("PROXY=caddy\nPROXY=external\n", "external")):
                file.write_text(text)
                self.assertEqual(ask().stdout.strip(), front, text)
            for text in ("PROXY=other\n", "TLS=other\n", "PROXY=external\nTLS=on-demand\n"):
                file.write_text(text)
                self.assertEqual(ask().returncode, 9, text)
            file.write_text("APP_HOST=x\nPROXY=external\n")
            for command in ("cat", "sed", "tail", "grep", "awk"):
                for calls in ("return 1", f'[[ $* != *PROXY* ]] || return 1; command {command} "$@"'):
                    result = ask(f"{command}() {{ {calls}; }}")
                    self.assertIn((result.returncode, result.stdout.strip()), ((0, "external"), (9, "")), f"{name}: {command}")
            file.unlink()
            self.assertEqual(ask().returncode, 9, "Every installation has the file")
            file.mkdir()  # There, and cannot be read: also as root.
            self.assertEqual(ask().returncode, 9, name)
            file.rmdir()


@unittest.skipUnless(os.name != "nt" and shutil.which("bash") and shutil.which("git"), "Installer runs on a Linux host")
class OwnersCaddyTests(InstalledHost):
    """Nothing the scripts do changes a Caddy that is somebody else's."""

    def test_the_fixture_runs_the_real_scripts(self):
        """A host with the workbench's own Caddy goes through all of them, and the purge takes what was added."""
        self.ok(self.install())
        unit = (self.origin / "deploy/caddy.service").read_text()
        self.assertEqual((self.root / "etc/systemd/system/caddy.service").read_text(), unit)
        self.assertTrue((self.root / "run/caddy").exists())
        self.assertNotIn("caddy", (self.root / "var/lib/ai-workspace-update/installed").read_text().splitlines(), "Nothing needs that line")
        self.assertTrue((self.root / "var/lib/ai-workspace-update/caddy-build").read_text().startswith("caddy v"))
        self.assertFalse((self.root / "usr/local/lib/caddy-build").exists())
        revision = self.next_version()
        self.ok(self.run_script("update.sh"))
        self.assertEqual(self.current(), revision)
        self.assertFalse([call for call in (self.root / "calls").read_text().splitlines() if "xcaddy" in call or call == "systemctl restart caddy"], "The same Caddy goes on")
        self.next_version(unhealthy=True)
        self.assertEqual(self.run_script("update.sh").returncode, 1)
        self.assertEqual(self.current(), revision)
        self.ok(self.run_script("backup.sh", str(self.root / "own.tar.gz")))
        self.ok(self.run_script("rollback.sh", str(self.root / "own.tar.gz")))
        self.assertEqual((self.root / "etc/systemd/system/caddy.service").read_text(), unit)
        self.ok(self.run_script("uninstall.sh", "--purge", "--yes"))
        for path in ("etc/systemd/system/caddy.service", "etc/caddy", "usr/local/bin/caddy", "var/lib/caddy", "etc/ai-workspace"):
            self.assertFalse((self.root / path).exists(), path)

    def test_a_build_replaces_no_file_beside_the_binary(self):
        """F12: what is staged at a fixed name there, and build data, are not the workbench's; its own old marker is still read."""
        for path in ("usr/local/bin/caddy.next", "usr/local/lib/caddy-build"):
            self.put(path, "theirs")
        self.ok(self.install())
        built = (self.root / "var/lib/ai-workspace-update/caddy-build").read_text()
        for path in ("usr/local/bin/caddy.next", "usr/local/lib/caddy-build"):
            self.assertEqual((self.root / path).read_text(), "theirs")
        self.assertEqual(sorted(path.name for path in (self.root / "usr/local/bin").iterdir()), ["caddy", "caddy.next"], "Nothing else stays")
        # As 15d27bb leaves it: only the old marker. Nothing is built, and Caddy goes on.
        (self.root / "var/lib/ai-workspace-update/caddy-build").unlink()
        self.put("usr/local/lib/caddy-build", built)
        self.next_version()
        self.ok(self.run_script("update.sh"))
        calls = (self.root / "calls").read_text()
        self.assertNotIn("xcaddy", calls)
        self.assertNotIn("systemctl restart caddy", calls)
        self.assertIn("systemctl reload-or-restart caddy", calls)
        self.assertEqual((self.root / "usr/local/lib/caddy-build").read_text(), built)
        # That version built another one since, so its marker is the newer one.
        self.put("var/lib/ai-workspace-update/caddy-build", built)
        os.utime(self.root / "var/lib/ai-workspace-update/caddy-build", (1, 1))
        self.put("usr/local/lib/caddy-build", "caddy v1.0.0 cloudflare v1.0.0\n")
        self.next_version()
        self.ok(self.run_script("update.sh"))
        calls = (self.root / "calls").read_text()
        self.assertIn("xcaddy", calls)
        self.assertIn("systemctl restart caddy", calls)

    # Docker whose images are files in run/images, with the Go tag's ID in run/go-tag.
    GO = """
eval "built_$(declare -f docker)"
docker() {
    local run=$FIXTURE_ROOT/run last=${*: -1} id
    is() { [[ -e $run/is-$1 ]]; }
    theirs() { echo sha256:theirs > "$run/go-tag"; touch "$run/images/sha256:theirs"; }
    case "$1 $2" in
        'image inspect')
            [[ $last == golang* || $last == sha256:* ]] || { built_docker "$@"; return; }
            ! is silent || { echo 'Cannot connect to the Docker daemon' >&2; return 1; }
            if [[ $* == *RepoTags* ]]; then
                id=; [[ $(cat "$run/go-tag") != "$last" ]] || id="\\"$(cat "$run/go-name")\\""
                ! is shared || id+=',"mine:1"'
                ! is untagged || id='"mine:1"'
                echo "[$id] [\\"golang@sha256:digest\\"]"
                return
            fi
            case $last in golang@sha256:digest) id=sha256:go ;; golang:*) id=$(cat "$run/go-tag" 2>/dev/null) ;; *) id=$last ;; esac
            [[ -n $id && -e $run/images/$id ]] || { echo "Error response from daemon: No such image: $last" >&2; return 1; }
            echo "$id" ;;
        'image ls')
            [[ $* == 'image ls --all --quiet --no-trunc' ]] || { built_docker "$@"; return; }
            ls "$run/images" ;;
        'image rm')
            [[ $last == golang* || $last == sha256:* ]] || { built_docker "$@"; return; }
            echo "docker $*" >> "$FIXTURE_ROOT/calls"
            ! is used || { echo 'conflict: image is in use' >&2; return 1; }
            [[ $last == sha256:* ]] || last=$(cat "$run/go-tag")
            command rm "$run/images/$last" ;;
        pull*)
            ! is unpullable || { echo 'toomanyrequests' >&2; return 1; }
            ! is supplied || { theirs; printf 'Digest: sha256:theirs\nStatus: Image is up to date for %s\n' "$last"; return; }
            echo "$last" > "$run/go-name"; echo sha256:go > "$run/go-tag"; touch "$run/images/sha256:go"
            printf 'Digest: sha256:digest\nStatus: Downloaded newer image for %s\n' "$last"
            ! is moved || theirs ;;
        run*)
            [[ $* == *xcaddy* ]] || { built_docker "$@"; return; }
            ! is replaced || theirs
            ! is failing || { echo "docker $*" >> "$FIXTURE_ROOT/calls"; return 125; }
            built_docker "$@" ;;
        *) built_docker "$@" ;;
    esac
}
"""

    def test_the_go_image_goes_after_the_caddy_build_unless_it_was_there(self):
        """In the installer, where a failure ends it, and in the updater, which goes on with the current Caddy."""
        images, tag, marker = self.root / "run/images", self.root / "run/go-tag", self.root / "var/lib/ai-workspace-update/caddy-build"
        def install():
            return self.install(stubs=self.GO)
        def update():
            self.next_version()
            return self.run_script("update.sh", stubs=self.GO)
        ours, theirs = "sha256:go", "sha256:theirs"
        # What happens; images there before and after; whether ours is removed by its ID; whether it builds.
        cases = [
            ("", [], [], True, True),
            ("failing", [], [], True, False),
            ("unpullable", [], [], False, False),
            ("used", [], [ours], True, True),
            # Someone else's: there before, also by another name, or supplied meanwhile.
            ("tagged", [ours], [ours], False, True),
            ("", [ours], [ours], False, True),
            ("silent", [ours], [ours], False, True),
            ("supplied", [], [theirs], False, True),
            ("supplied failing", [], [theirs], False, False),
            # Theirs took the tag, right after the pull or during the build.
            ("moved", [], [ours, theirs], False, True),
            ("replaced", [], [ours, theirs], False, True),
            ("replaced failing", [], [ours, theirs], False, False),
            # They gave ours a tag of their own, beside the pulled one or alone.
            ("shared", [], [ours], False, True),
            ("untagged failing", [], [ours], False, False),
        ]
        for run in (install, update):
            for state, before, after, removes, builds in cases:
                with self.subTest(run=run.__name__, state=state, before=before):
                    shutil.rmtree(images, ignore_errors=True)
                    images.mkdir()
                    for path in (marker, tag, *(self.root / "run").glob("is-*")):
                        path.unlink(missing_ok=True)
                    for name in before:
                        (images / name).touch()
                    for word in state.split():
                        (self.root / "run" / f"is-{word}").touch()
                    if state == "tagged":
                        tag.write_text(ours + "\n")
                    result = run()
                    output = result.stdout + result.stderr
                    calls = (self.root / "calls").read_text().splitlines()
                    self.assertEqual([call for call in calls if call.startswith("docker image rm") and ("golang" in call or "sha256:" in call)],
                                     [f"docker image rm {ours}"] if removes else [], output)
                    self.assertEqual(sorted(path.name for path in images.iterdir()), after, output)
                    self.assertEqual(marker.exists(), builds, output)
                    self.assertEqual("The Caddy build failed" in output, not builds, output)
                    self.assertEqual("could not be removed" in output, state == "used", output)
                    self.assertEqual(result.returncode == 0, builds or run is update, output)

    def test_a_failed_look_while_switching_leaves_nothing_that_turns_on_the_owners_caddy(self):
        """F9, as the review reproduced it: the record cannot be found while the switch forgets, and the installer runs again beside the owner's Caddy."""
        self.ok(self.install())
        record = self.root / "var/lib/ai-workspace-update/installed"
        # Between the last file but one of the workbench's Caddy and the reload after its unit.
        failing = """
rmdir() { command rmdir "$@"; if [[ $1 == */etc/caddy ]]; then mv "RECORD" "RECORD.aside"; ln -s installed "RECORD"; fi; }
eval "real_$(declare -f systemctl)"
systemctl() { if [[ $1 == daemon-reload && -L RECORD ]]; then command rm -f "RECORD"; mv "RECORD.aside" "RECORD"; fi; real_systemctl "$@"; }
""".replace("RECORD", str(record))
        self.ok(self.install("--proxy", "external", stubs=failing))
        self.assertFalse((self.root / "etc/systemd/system/caddy.service").exists())
        self.place_theirs()
        for options in (("--proxy", "external"), ()):
            self.ok(self.install(*options))
            self.assert_theirs(f"installing again {options}\n{record.read_text()}")
        self.ok(self.run_script("uninstall.sh", "--purge", "--yes"))
        self.assert_theirs("purging")

    def test_a_caddy_env_that_cannot_be_found_is_never_a_mode(self):
        """F11: the updater of a host behind the owner's web server, and everything else that goes by that file."""
        self.ok(self.install("--proxy", "external"))
        self.place_theirs()
        before = self.current()
        self.ok(self.run_script("backup.sh", str(self.root / "external.tar.gz")))
        for unit in ("ai-workspace", "ai-workspace-worker"):
            self.put(f"run/{unit}", "")
        for way in ("missing", "unreadable"):
            self.broken("etc/ai-workspace/caddy.env", way)
            self.next_version()
            runs = [lambda: self.run_script("update.sh"), lambda: self.run_script("backup.sh", str(self.root / "no.tar.gz")), lambda: self.run_script("checkpoint.sh"),
                    lambda: self.run_script("restore.sh", str(self.root / "external.tar.gz"), "--replace-data"), lambda: self.run_script("uninstall.sh", "--purge", "--yes"),
                    lambda: self.run_script("uninstall.sh"), lambda: self.install(), lambda: self.install("--proxy", "external"), lambda: self.install("--proxy", "caddy")]
            for number, run in enumerate(runs):
                with self.subTest(way, run=number):
                    result = run()
                    self.assert_theirs(f"caddy.env {way}, {number}")
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn("caddy.env could not be read", result.stdout + result.stderr)
                    self.assertEqual(self.current(), before)
                    self.assertTrue((self.root / "run/ai-workspace").exists(), "Nothing was stopped")
                    self.assertFalse(list(self.root.glob("*/*.before-restore-*")))
        notice = json.loads((self.root / "var/lib/ai-workspace/host-update.json").read_text())
        self.assertIn(f"{self.root}/etc/ai-workspace/caddy.env is missing, cannot be read", notice["message"])

    def test_build_data_from_before_stays_whatever_it_looks_like(self):
        """F12: a file in the format of the old marker may be the owner's all the same."""
        for leave in (lambda: self.install("--proxy", "external"), lambda: self.run_script("uninstall.sh", "--purge", "--yes")):
            self.setUp()
            self.ok(self.install())
            self.put("usr/local/lib/caddy-build", "caddy v0 cloudflare v0")
            before = (self.root / "usr/local/lib/caddy-build").stat()
            self.ok(leave())
            self.assertFalse((self.root / "etc/systemd/system/caddy.service").exists(), "The workbench's Caddy went")
            self.assertEqual((self.root / "usr/local/lib/caddy-build").read_text(), "caddy v0 cloudflare v0")
            after = (self.root / "usr/local/lib/caddy-build").stat()
            self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))

    def test_a_read_that_fails_halfway_prints_nothing_it_read(self):
        """F13: caddy.env holds a token. What came before the error is in no output, notice or log."""
        token = "made-up-token-0123456789"
        # The whole file is read, and then the read fails. For grep 1 would be an answer.
        failing = """
TOOL() {
    if [[ ${!#} != */caddy.env || ${!#} == */caddy.env.* ]]; then command TOOL "$@"; return; fi
    echo CLOUDFLARE_API_TOKEN=TOKEN; echo "TOOL: ${!#}: Input/output error" >&2; return 2
}
"""
        self.ok(self.install())
        self.ok(self.run_script("backup.sh", str(self.root / "own.tar.gz")))
        self.next_version()
        switch = {"to external": lambda stubs: self.install("--proxy", "external", stubs=stubs), "to on-demand": lambda stubs: self.install("--tls", "on-demand", stubs=stubs)}
        runs = {"cat": {"check": lambda stubs: self.install("--check", stubs=stubs), "install": lambda stubs: self.install(stubs=stubs), **switch,
                        "update": lambda stubs: self.run_script("update.sh", stubs=stubs), "update --source": lambda stubs: self.run_script("update.sh", "--source", str(self.origin), stubs=stubs),
                        "backup": lambda stubs: self.run_script("backup.sh", str(self.root / "no.tar.gz"), stubs=stubs), "checkpoint": lambda stubs: self.run_script("checkpoint.sh", stubs=stubs),
                        "restore": lambda stubs: self.run_script("restore.sh", str(self.root / "own.tar.gz"), "--replace-data", stubs=stubs),
                        "stop": lambda stubs: self.run_script("uninstall.sh", stubs=stubs), "purge": lambda stubs: self.run_script("uninstall.sh", "--purge", "--yes", stubs=stubs)},
                "grep": switch}
        notice = self.root / "var/lib/ai-workspace/host-update.json"
        for tool, scripts in runs.items():
            for name, run in scripts.items():
                with self.subTest(name, tool=tool):
                    notice.unlink(missing_ok=True)
                    result = run(failing.replace("TOOL", tool).replace("TOKEN=TOKEN", "TOKEN=" + token))
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertNotIn(token, result.stdout + result.stderr)
                    self.assertIn("caddy.env could not be read", result.stdout + result.stderr)
                    self.assertIn(f"{tool}: {self.root}/etc/ai-workspace/caddy.env: Input/output error", result.stdout + result.stderr, "Why it failed")
                    if name.startswith("update"):
                        self.assertIn("Input/output error", json.loads(notice.read_text())["log"])
                    found = subprocess.run(["grep", "-rlF", token, str(self.root), "--exclude=stubs.sh"], capture_output=True, text=True).stdout
                    self.assertEqual(found, "", "Neither a notice nor a log has it")

    def everything(self):
        """Every file of the host but what a run of the updater says about itself."""
        own = {self.root / path for path in ("calls", "stubs.sh", "install.sh", "var/lib/ai-workspace/host-update.json", "var/lib/ai-workspace-update/front.log", "var/lib/ai-workspace-update/lock")}
        return {str(path): (path.lstat().st_ino, path.lstat().st_mtime_ns, os.readlink(path) if path.is_symlink() else path.read_bytes() if path.is_file() else None)
                for path in self.root.rglob("*") if path not in own and (path.is_symlink() or not path.is_dir())}

    def test_an_updater_without_caddy_env_stops_before_everything_else(self):
        """F14: also while updates are paused. The request goes first, or the unit that watches it starts the updater again and again."""
        notice = self.root / "var/lib/ai-workspace/host-update.json"
        request, paused, file = (self.root / path for path in ("var/lib/ai-workspace/workbench/update-requested", "var/lib/ai-workspace/workbench/updates-paused", "etc/ai-workspace/caddy.env"))
        self.ok(self.install())
        # What an updater that goes on would set up before it looks whether updates are paused.
        unit = self.root / "etc/systemd/system/ai-workspace-update.path"
        unit.unlink(missing_ok=True)
        good, running = file.read_bytes(), self.current()
        self.next_version()
        said = lambda: json.loads(notice.read_text())
        for way, is_paused, requested, options in itertools.product(("missing", "unreadable"), (False, True), (False, True), ((), ("--source", str(self.origin)))):
            with self.subTest(way, paused=is_paused, requested=requested, options=options):
                notice.unlink(missing_ok=True)
                paused.unlink(missing_ok=True)
                if is_paused:
                    paused.touch()
                self.broken("etc/ai-workspace/caddy.env", way)
                before = self.everything()
                if requested:
                    request.touch()
                result = self.run_script("update.sh", *options)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("caddy.env could not be read", result.stderr)
                self.assertEqual((said()["status"], said()["step"], said()["revision"]), ("failed", "host", running))
                self.assertIn(str(file), said()["message"])
                # A checkout that somebody deploys by hand is not what a press asks for.
                self.assertEqual(request.exists(), requested and bool(options))
                request.unlink(missing_ok=True)
                self.assertEqual(self.everything(), before)
                self.assertFalse((self.root / "calls").exists() and (self.root / "calls").read_text(), "No service or container was touched")
                # The timer does not say it again. A press is answered.
                first = notice.read_bytes(), notice.stat().st_ino
                self.assertEqual(self.run_script("update.sh", *options).returncode, 1)
                self.assertEqual((notice.read_bytes(), notice.stat().st_ino), first)
                request.touch()
                self.assertEqual(self.run_script("update.sh").returncode, 1)
                self.assertNotEqual(said()["at"], json.loads(first[0])["at"])
                self.assertFalse(request.exists())
                file.unlink(missing_ok=True)
        # Once it is back the notice goes, also while updates are paused, and only once.
        file.write_bytes(good)
        paused.touch()
        self.assertIn("Updates are paused.", self.ok(self.run_script("update.sh")))
        self.assertEqual((said()["status"], self.current()), ("current", running))
        self.assertIn("caddy.env is back", said()["message"])
        first = notice.read_bytes()
        self.ok(self.run_script("update.sh"))
        self.assertEqual(notice.read_bytes(), first)
        # As before: a pause only answers a press, and the button's unit is set up.
        self.assertTrue(unit.exists())
        request.touch()
        self.ok(self.run_script("update.sh"))
        self.assertEqual((said()["status"], request.exists(), self.current()), ("skipped", False, running))
        self.assertIn("Updates are paused, so the workbench stays on", said()["message"])
        paused.unlink()
        self.ok(self.run_script("update.sh"))
        self.assertNotEqual(self.current(), running)
        self.assertEqual(said()["status"], "updated")

    def test_nothing_changes_a_caddy_that_is_somebody_elses(self):
        """Whatever caddy.env and the record say: a stale record, none, or one that cannot be read."""
        def case(choice):
            here, record = choice
            host = OwnersCaddyTests()
            host.setUp()
            try:
                return host.beside_theirs(here, record)
            finally:
                host.doCleanups()
        choices = list(itertools.product(("external", "caddy", None), ("stale", "missing", "unreadable")))
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            for choice, (changed, done) in zip(choices, pool.map(case, choices)):
                with self.subTest(choice):
                    self.assertEqual(changed, [])
                    # With a record that can be read, a host behind their web server works as ever.
                    if choice[0] == "external" and choice[1] == "stale":
                        self.assertEqual({name for name, code in done.items() if code}, {"to on-demand", "to caddy", "roll back"})

    def beside_theirs(self, here, record):
        """What every script changed of theirs, and how each ended."""
        if here:
            self.ok(self.install())
            self.ok(self.run_script("backup.sh", str(self.root / "managed.tar.gz")))
            self.ok(self.install("--proxy", "external"))
            self.ok(self.run_script("backup.sh", str(self.root / "external.tar.gz")))
            for unit in ("ai-workspace", "ai-workspace-worker"):
                self.put(f"run/{unit}", "")
            # Or the owner put theirs in the place of the workbench's, whose caddy.env still says it has one.
            self.put("etc/ai-workspace/caddy.env", self.NAMES + ("PROXY=external\n" if here == "external" else "PROXY=caddy\nTLS=cloudflare\nCLOUDFLARE_API_TOKEN=x\n"))
        self.place_theirs()
        self.put("var/lib/ai-workspace-update/installed", self.STALE.format(self.root))
        if record != "stale":
            self.broken("var/lib/ai-workspace-update/installed", record)
        saved = self.root.with_name(self.root.name + "-saved")
        subprocess.run(["cp", "-a", str(self.root), str(saved)], check=True)
        self.addCleanup(shutil.rmtree, saved, True)
        archive = lambda name: str(self.root / f"{name}.tar.gz")
        runs = {"install": lambda: self.install(), "to external": lambda: self.install("--proxy", "external"),
                "to caddy": lambda: self.install("--proxy", "caddy"), "to on-demand": lambda: self.install("--proxy", "caddy", "--tls", "on-demand")}
        if here:
            def update(unhealthy):
                self.next_version(unhealthy)
                return self.run_script("update.sh", "--now")
            runs.update({"update": lambda: update(False), "roll back": lambda: update(True), "backup": lambda: self.run_script("backup.sh", archive("new")),
                         "restore external": lambda: self.run_script("restore.sh", archive("external"), "--replace-data"),
                         "restore managed": lambda: self.run_script("restore.sh", archive("managed"), "--replace-data"),
                         "rollback.sh": lambda: self.run_script("rollback.sh", archive("managed")), "stop": lambda: self.run_script("uninstall.sh"),
                         "purge": lambda: self.run_script("uninstall.sh", "--purge", "--yes")})
        else:
            runs["purge"] = lambda: self.bash(self.origin / "deploy/uninstall.sh", "--purge", "--yes")
        changed, done = [], {}
        for name, run in runs.items():
            result = run()
            done[name] = result.returncode
            try:
                self.assert_theirs(name)
            except AssertionError as error:
                changed.append(str(error).splitlines()[-1][:300])
            shutil.rmtree(self.root)
            subprocess.run(["cp", "-a", str(saved), str(self.root)], check=True)
        return changed, done


class ProxyAnswerTests(unittest.TestCase):
    class Stream(io.BytesIO):
        """Refuses a read that would take more than an answer is worth."""
        def read(self, size=-1):
            assert 0 <= size <= check_proxy.LIMIT, size
            return super().read(size)

    def answer(self, headers, body):
        return check_proxy.answer(self.Stream(b"HTTP/1.1 200 OK\r\n" + headers + b"\r\n" + body), False)

    def test_no_announced_length_decides_how_much_is_read(self):
        chunked = b"Transfer-Encoding: chunked\r\n"
        self.assertEqual(self.answer(chunked, b"4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n"), (200, b'{"a":1}'))
        self.assertEqual(self.answer(b"Content-Length: 2\r\n", b"{}more"), (200, b"{}"))
        for size in (b"7fffffffffffffff", b"2000", b"-1"):
            status, body = self.answer(chunked, size + b"\r\n" + b"x" * 20000)
            self.assertLessEqual(len(body), check_proxy.LIMIT)
        self.assertLessEqual(len(self.answer(chunked, b"1000\r\n" + b"x" * 4096 + b"\r\n" + b"ffffffff\r\n" + b"y" * 20000)[1]), check_proxy.LIMIT)
        for length in (b"99999999999", b"-1"):
            self.assertLessEqual(len(self.answer(b"Content-Length: " + length + b"\r\n", b"x" * 20000)[1]), check_proxy.LIMIT)
