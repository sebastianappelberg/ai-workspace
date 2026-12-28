"""deploy/uninstall.sh."""
import hashlib
import itertools
import os
import re
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

from operations_tests.helpers import LOOKS, ROOT
from operations_tests.test_preflight import PreflightTests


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
        self.own_caddy()
        self.put("etc/ai-workspace/caddy.env", "APP_HOST=x\nPREVIEW_HOST=y\nCLOUDFLARE_API_TOKEN=z\n")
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

    def own_caddy(self):
        self.put("etc/systemd/system/caddy.service", (ROOT / "deploy/caddy.service").read_text())

    def record(self, *lines):
        self.put("var/lib/ai-workspace-update/installed", "".join(line.replace(" /", f" {self.root}/") + "\n" for line in lines))

    def run_uninstaller(self, *options, stubs="", failing="", fail_at=0):
        """failing, fail_at: the commands that count, and which of their calls fails without doing anything."""
        script = (ROOT / "deploy/uninstall.sh").read_text()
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

    CADDY = {"etc/systemd/system/caddy.service": "[Unit]\nDescription=Caddy\n", "etc/caddy/Caddyfile": "shop.example.com\n", "usr/local/bin/caddy": "theirs",
             "usr/local/lib/caddy-build": "theirs", "var/lib/caddy/certificate": "theirs"}

    def test_behind_the_owners_web_server_their_caddy_is_neither_stopped_nor_removed(self):
        """Also one that is in the workbench's own places, or that they made from its unit, under a description of their own."""
        ours = (ROOT / "deploy/caddy.service").read_text().replace("Caddy, the AI Workspace's TLS front end", "The shop's Caddy, from the AI Workspace's")
        for unit in (self.CADDY["etc/systemd/system/caddy.service"], ours):
            for options in ((), ("--purge", "--yes")):
                with self.subTest(options=options, unit=unit[:30]):
                    self.setUp()
                    for path, text in self.CADDY.items():
                        self.put(path, text)
                    self.put("etc/systemd/system/caddy.service", unit)
                    self.put("etc/ai-workspace/caddy.env", "APP_HOST=x\nPREVIEW_HOST=y\nPROXY=external\n")
                    self.record("install", "user workspace", "user workspace-worker", *self.DIRECTORIES[:-1], *self.RULES)
                    result, calls = self.run_uninstaller(*options)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    for path, text in self.CADDY.items():
                        self.assertEqual((self.root / path).read_text(), unit if path.endswith(".service") else text, path)
                    self.assertFalse([call for call in calls if "caddy" in call.lower()])
                    self.assertNotIn("caddy", result.stdout.lower())
                    self.assertIn("caddy:", (self.root / "passwd").read_text())
                    self.assertEqual(self.exists("etc/ai-workspace"), not options)

    def test_no_look_that_fails_lets_a_purge_report_success(self):
        for look in itertools.count(1):
            self.setUp()
            self.put("etc/caddy/Caddyfile.next", "theirs")
            log = self.root / "looks"
            result, _ = self.run_uninstaller("--purge", "--yes", stubs=f'LOOKED="{log}"\n' + LOOKS.replace("LOOK ))", f"{look} ))"))
            looks = log.read_text().splitlines()
            if len(looks) < look:
                break
            self.assertEqual(result.returncode, 1, f"{looks[look - 1]}: {result.stdout}{result.stderr}")
            self.assertTrue(self.exists("var/lib/ai-workspace-update/installed"), looks[look - 1])
            result, _ = self.run_uninstaller("--purge", "--yes")
            self.assertEqual(result.returncode, 0, result.stderr)
            for path in ("usr/local/bin/caddy", "var/lib/caddy", "etc/systemd/system/caddy.service", "opt/ai-workspace", "etc/ai-workspace"):
                self.assertFalse(self.exists(path), path)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertGreater(look, 25)
        self.assertEqual((self.root / "etc/caddy/Caddyfile.next").read_text(), "theirs")

    def test_a_switch_that_stopped_halfway_still_knows_whose_caddy_it_is(self):
        # caddy.env says external already, and the unit says whose the rest is.
        self.put("etc/ai-workspace/caddy.env", "PROXY=external\n")
        self.record("install", *self.DIRECTORIES, "user caddy", "front door pending")
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("systemctl disable --now --quiet caddy.service", calls)
        self.assertIn("userdel caddy", calls)
        for path in self.CADDY:
            self.assertFalse(self.exists(path), path)
        # What a Caddy of the workbench's left because it was not recorded is named, and stays.
        self.setUp()
        (self.root / "etc/systemd/system/caddy.service").unlink()
        self.record(*self.DIRECTORIES[:-1], "left user caddy", "left directory /var/lib/caddy")
        result, calls = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.exists("var/lib/caddy/certificate"))
        self.assertIn("The user caddy, which is not recorded", result.stdout)
        self.assertIn("/var/lib/caddy, which is not recorded", result.stdout)

    def test_an_installation_without_its_caddy_env_is_not_touched(self):
        for options in ((), ("--purge", "--yes")):
            for way in ("missing", "unreadable"):
                with self.subTest(options=options, way=way):
                    self.setUp()
                    file = self.root / "etc/ai-workspace/caddy.env"
                    file.unlink()
                    if way == "unreadable":
                        file.symlink_to(file.name)
                    result, calls = self.run_uninstaller(*options)
                    self.assertEqual((result.returncode, calls), (1, []), result.stdout)
                    self.assertIn("caddy.env could not be read", result.stderr)
                    self.assertTrue(self.exists("usr/local/bin/caddy") and self.exists("var/lib/ai-workspace/workbench/workbench.sqlite"))
        # A purge that got that far before can go on.
        self.setUp()
        shutil.rmtree(self.root / "etc/ai-workspace")
        with open(self.root / "var/lib/ai-workspace-update/installed", "a") as record:
            record.write("purging\n")
        result, _ = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.exists("opt/ai-workspace"))

    def test_docker_keeps_the_configuration_it_runs_with(self):
        self.put("etc/docker/daemon.json", "{}\n")
        self.record("caddy", "docker", "daemon.json")
        result, _ = self.run_uninstaller("--purge", "--yes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.exists("etc/docker/daemon.json"))
        self.assertIn("docker.io with its ", result.stdout)
