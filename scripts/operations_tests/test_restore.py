"""deploy/backup.sh and deploy/restore.sh."""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from operations_tests.helpers import ROOT, InstalledHost


@unittest.skipUnless(os.name != "nt" and shutil.which("bash"), "Restoring runs on a Linux host")
class RestoreTests(unittest.TestCase):
    """deploy/restore.sh on a fake host, with real archives. Both the host and the backup can have either thing in front."""

    THEIRS = {"etc/caddy/Caddyfile": "shop.example.com\n", "var/lib/caddy/certificate": "theirs"}
    NESTED = ("var/lib/workspace-repositories/shop/etc/caddy/Caddyfile", "var/lib/workspace-executions/x/var/lib/caddy/data",
              "var/lib/docker/volumes/workbench-data/_data/etc/caddy/Caddyfile", "var/lib/workspace-executions/x/etc/ai-workspace/caddy.env")
    EXTERNAL = "APP_HOST=here.example.com\nPREVIEW_HOST=preview.here.example.com\nPROXY=external\n"
    MANAGED = "APP_HOST=there.example.com\nPREVIEW_HOST=preview.there.example.com\nCLOUDFLARE_API_TOKEN=there\n"
    PATHS = ("/etc/ai-workspace", "/etc/caddy", "/var/lib/ai-workspace", "/var/lib/workspace", "/var/lib/caddy", "/opt/ai-workspace", "/etc/systemd", "/usr/local/bin", "/usr/bin/caddy", "/lib/systemd")
    # Each of these, and each command that changes files, can be the one that fails.
    HOST = """
counted() {
    echo "$*" >> "$FIXTURE_ROOT/counted"
    (( $(wc -l < "$FIXTURE_ROOT/counted") != ${FAIL_AT:-0} )) || { echo "fixture: $* fails" >&2; return 1; }
}
for name in mv cp find install tar; do eval "$name() { counted $name \"\$@\" && command $name \"\$@\"; }"; done
for name in docker systemctl chown install_node install_gh install_units; do eval "$name() { counted $name \"\$@\"; }"; done
sqlite3() { counted sqlite3 && echo ok; }
id() { return 1; }
"""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.host = self.root / "host"
        self.backup = self.root / "backup.tar.gz"

    def put(self, root, files):
        for path, text in files.items():
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text(text)

    def workbench(self, root, front, name):
        deploy = ROOT / "deploy"
        shutil.copytree(deploy, root / "opt/ai-workspace/current/deploy")
        self.put(root, {"etc/ai-workspace/caddy.env": front, "etc/ai-workspace/app.env": name, "etc/ai-workspace/worker.env": f"WORKER_TOKEN={name}\nEXECUTION_DIR=/var/lib/workspace-executions/workbench\n", "var/lib/ai-workspace/backing-volumes.json": "[]",
                        **{f"var/lib/{folder}/name": name for folder in ("workspace-worker", "workspace-runner", "workspace-executions", "workspace-repositories")}})

    def prepare(self, here, there, caddy):
        """A host with this in front, and a backup of another with that; "caddy" is in the places of a Caddy on either."""
        for path in (self.host, self.root / "other"):
            shutil.rmtree(path, ignore_errors=True)
        self.workbench(self.host, here, "here")
        self.put(self.host, self.THEIRS)
        unit = (ROOT / "deploy/caddy.service").read_text()
        self.put(self.host, {"etc/systemd/system/caddy.service": "theirs" if "PROXY=external" in here else unit})
        other = self.root / "other"
        self.workbench(other, there, "there")
        self.put(other, {path: "kept" for path in self.NESTED})
        if caddy:
            self.put(other, {path: "there" for path in self.THEIRS})
        # The release is a link there, with the path of the host.
        (other / "opt/ai-workspace/current").rename(other / "opt/ai-workspace/one")
        (other / "opt/ai-workspace/current").symlink_to("/opt/ai-workspace/one")
        subprocess.run(["tar", "-C", str(other), "-czf", str(self.backup), *(path.name for path in other.iterdir())], check=True)
        digest = hashlib.sha256(self.backup.read_bytes()).hexdigest()
        Path(f"{self.backup}.sha256").write_text(f"{digest}  {self.backup}\n")
        # The script and its library, for this host only, from where no restore moves them.
        scripts = self.root / "scripts"
        shutil.rmtree(scripts, ignore_errors=True)
        shutil.copytree(ROOT / "deploy", scripts)
        for name in ("restore.sh", "lib.sh"):
            text = (scripts / name).read_text().replace("$EUID == 0 && ", "").replace("-C / ", f'-C "{self.host}" ')
            for path in self.PATHS:
                text = text.replace(path, f"{self.host}{path}")
            (scripts / name).write_text(text)
        (scripts / "checkpoint.sh").write_text("#!/bin/sh\n")
        restore = scripts / "restore.sh"
        # The release's files come from the checkout, as its link points outside the fixture.
        restore.write_text(restore.read_text().replace(f"{self.host}/opt/ai-workspace/current/deploy", f"{self.host}/opt/ai-workspace/one/deploy")
                           .replace('source "$script_dir/lib.sh"\n', 'source "$script_dir/lib.sh"\nsource "$FIXTURE_ROOT/stubs.sh"\n'))
        (self.root / "stubs.sh").write_text(self.HOST)

    def restore(self, fail_at=0):
        (self.root / "counted").unlink(missing_ok=True)
        return subprocess.run(["bash", str(self.root / "scripts/restore.sh"), str(self.backup), "--replace-data"], capture_output=True, text=True,
                              env={**os.environ, "FIXTURE_ROOT": str(self.root), "FAIL_AT": str(fail_at), "TMPDIR": str(self.root)})

    def read(self, path):
        return (self.host / path).read_text()

    def theirs(self, about=""):
        """The host is still known as one whose web server is the owner's, and that one is as it was."""
        self.assertIn("PROXY=external\n", self.read("etc/ai-workspace/caddy.env"), about)
        for path, text in self.THEIRS.items():
            self.assertEqual(self.read(path), text, about)

    def test_what_is_in_front_stays_and_every_other_file_comes_along(self):
        for here, there, caddy, wanted in (
                (self.EXTERNAL, self.MANAGED, True, self.MANAGED.replace("CLOUDFLARE_API_TOKEN=there", "PROXY=external")),
                (self.EXTERNAL, self.EXTERNAL.replace("here", "there"), False, self.EXTERNAL.replace("here", "there")),
                (self.MANAGED.replace("there", "here"), self.EXTERNAL.replace("here", "there"), False, self.MANAGED.replace("TOKEN=there", "TOKEN=here")),
                (self.MANAGED.replace("there", "here"), self.MANAGED, True, self.MANAGED)):
            with self.subTest(here=here, there=there):
                self.prepare(here, there, caddy)
                result = self.restore()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.read("etc/ai-workspace/caddy.env"), wanted)
                self.assertEqual((self.host / "etc/ai-workspace/app.env").read_text(), "there")
                for path in self.NESTED:
                    self.assertEqual(self.read(path), "kept", path)
                both = "PROXY" not in here + there
                for path, text in self.THEIRS.items():
                    self.assertEqual(self.read(path), "there" if both else text)
                [aside] = (self.host / "etc").glob("ai-workspace.before-restore-*")
                self.assertEqual({path.name: path.read_text() for path in aside.iterdir()}, {
                    "app.env": "here", "caddy.env": here, "worker.env": "WORKER_TOKEN=here\nEXECUTION_DIR=/var/lib/workspace-executions/workbench\n"})
                self.assertIn("WORKER_TOKEN=there", self.read("etc/ai-workspace/worker.env"))
                if not both:
                    self.assertEqual((self.host / "etc/ai-workspace/caddy.env").stat().st_mode & 0o777, 0o600)

    def test_a_restore_that_stops_anywhere_never_makes_the_owners_web_server_the_workbenchs(self):
        fail_at = 0
        while True:
            fail_at += 1
            self.prepare(self.EXTERNAL, self.MANAGED, True)
            result = self.restore(fail_at)
            calls = (self.root / "counted").read_text().splitlines()
            if len(calls) < fail_at:
                break
            self.theirs(f"failed: {calls[fail_at - 1]}")
            self.assertNotEqual(result.returncode, 0, calls[fail_at - 1])
            # Again, as after a pause in which the first one's copies were put away.
            for copy in self.host.glob("*/*.before-restore-*"), self.host.glob("var/lib/*.before-restore-*"):
                for path in list(copy):
                    shutil.rmtree(path)
            again = self.restore()
            self.assertEqual(again.returncode, 0, again.stderr)
            self.theirs(f"again, after: {calls[fail_at - 1]}")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertGreater(fail_at, 15)


# Docker with containers and volumes as files, which hold their state and labels.
# It answers as Docker does: an absent label is empty, and a volume in use stays.
FAKE_DOCKER = r"""
import json, os, re, shutil, sys
from pathlib import Path
root = Path(os.environ["FIXTURE_ROOT"])
arguments = sys.argv[1:]
with open(root / "docker-calls", "a+") as log:
    log.write(" ".join(arguments) + "\n")
    log.seek(0)
    if len(log.readlines()) == int(os.environ.get("DOCKER_FAILS_AT") or 0):
        sys.exit("fixture: Docker does not answer")
if arguments[0] in ("ps", "stop", "rm"):
    arguments = ["container", *(["ls"] if arguments[0] == "ps" else arguments[:1]), *arguments[1:]]
kind, verb, *rest = arguments
folder = root / "docker" / kind
data = lambda name: root / "var/lib/docker/volumes" / name / "_data"
options = {"--format": "", "--filter": [], "--label": []}
names, every, quiet = [], False, False
while rest:
    word = rest.pop(0)
    option, found, value = word.partition("=")
    if option in ("--format", "--filter", "--label", "--time"):
        value = value if found else rest.pop(0)
        if option in ("--filter", "--label"): options[option].append(value)
        else: options[option] = value
    elif word.startswith("-"): every, quiet = every or word in ("--all", "-aq"), quiet or word in ("--quiet", "-q", "-aq")
    else: names.append(word)
read = lambda name: json.loads((folder / name).read_text())
if verb == "ls":
    for name in sorted(path.name for path in folder.iterdir()):
        state = read(name)
        if kind == "container" and not state["running"] and not every: continue
        if any(not re.search(value.partition("=")[2].replace("^/", "^"), name) for value in options["--filter"]): continue
        print(re.sub(r"{{(?:\.(Names?|ID)|\.Label \"([^\"]+)\")}}", lambda m: name if m[1] else state["labels"].get(m[2], ""),
                     "{{.Name}}" if quiet or not options["--format"] else options["--format"]))
elif verb == "inspect":
    print(json.dumps([{"Name": name, "Mountpoint": f"/var/lib/docker/volumes/{name}/_data", "Labels": read(name)["labels"] or None} for name in names]))
elif verb == "create":
    if not (folder / names[0]).exists():
        data(names[0]).mkdir(parents=True, exist_ok=True)
        (folder / names[0]).write_text(json.dumps({"labels": dict(label.split("=", 1) for label in options["--label"])}))
elif verb == "stop":
    for name in names: (folder / name).write_text(json.dumps({**read(name), "running": False}))
elif verb == "rm":
    for name in names:
        if kind == "container" and read(name)["running"]: sys.exit(f"{name} is running")
        if kind == "volume": shutil.rmtree(data(name).parent)
        (folder / name).unlink()
"""


class SharedDockerTests(InstalledHost):
    """Backups and restores where another workbench, such as a local one, uses the same Docker."""

    # Only what these scripts ask of containers and volumes; the rest as the installed host has it.
    DOCKER = """
eval "installed_$(declare -f docker)"
docker() {
    case "$1 $2" in
        'container '*|'volume '*|'ps '*|'stop '*|'rm '*) FIXTURE_ROOT=$FIXTURE_ROOT DOCKER_FAILS_AT=${DOCKER_FAILS_AT:-} command python3 "$FIXTURE_ROOT/docker.py" "$@" ;;
        *) installed_docker "$@" ;;
    esac
}
"""

    def setUp(self):
        super().setUp()
        self.ok(self.install())
        self.put("docker.py", FAKE_DOCKER)
        whole = hashlib.sha256(f"{self.root}/var/lib/workspace-executions/workbench".encode()).hexdigest()
        self.ids = {"ours": whole, "theirs": hashlib.sha256(b"/home/somebody/.local/workbench-runtime").hexdigest()}
        for kind in ("container", "volume"):
            (self.root / "docker" / kind).mkdir(parents=True)
        for whose, whole in self.ids.items():
            # Every kind there is, with the labels the worker gives it.
            for kind, name, labels in (
                ("container", "runtime", {"session": "s", "installation": whole[:12]}), ("container", "exec", {"worker": whole[:16]}),
                ("container", "template-builder", {"engine-template": whole[:12]}), ("container", "engine-copy", {"engine-copy": whole[:12]}),
                ("volume", "data", {"session": "s", "installation": whole[:12]}), ("volume", "cache", {"cache": "p", "installation": whole[:12]}),
                # As before 2026-12-16, when these had their own label only.
                ("volume", "engine-template", {"engine-template": whole[:12]}), ("volume", "engine-spare", {"engine-spare": whole[:12]})):
                self.resource(kind, f"workbench-{whose}-{name}", **labels)
        # Nobody can tell whose these are; the last two are nobody's business.
        self.resource("volume", "workbench-old-data")
        self.resource("volume", "workbench-old-cache", cache="p")
        self.resource("container", "workbench-old-postgres", session="s")
        self.resource("volume", "shop")
        self.resource("container", "shop")

    def resource(self, kind, name, **labels):
        state = {"labels": {f"workbench.{label}": value for label, value in labels.items()}, **({"running": True} if kind == "container" else {})}
        self.put(f"docker/{kind}/{name}", json.dumps(state))
        if kind == "volume":
            self.put(f"var/lib/docker/volumes/{name}/_data/file", name)

    def run_script(self, name, *options, fails_at="", stubs=""):
        (self.root / "docker-calls").unlink(missing_ok=True)
        return super().run_script(name, *options, stubs=self.DOCKER + f"DOCKER_FAILS_AT={fails_at}\n" + stubs)

    def stopped_any(self):
        calls = self.root / "calls"
        return [call for call in (calls.read_text().splitlines() if calls.exists() else []) if " stop" in call]

    def units(self):
        return {path.name for path in (self.root / "run").iterdir()}

    def running(self):
        return {path.name for path in (self.root / "docker/container").iterdir() if json.loads(path.read_text())["running"]}

    def volume_data(self):
        return {path.parent.parent.name: path.read_text() for path in (self.root / "var/lib/docker/volumes").glob("*/_data/file")}

    def archived(self, backup):
        listing = subprocess.run(["tar", "-tzf", str(backup)], capture_output=True, text=True, check=True).stdout
        return set(re.findall(r"^var/lib/docker/volumes/([^/]+)/_data/file$", listing, re.M))

    OURS = {f"workbench-ours-{name}" for name in ("data", "cache", "engine-template", "engine-spare")}
    THEIR_DATA = {f"workbench-theirs-{name}" for name in ("data", "cache", "engine-template", "engine-spare")}
    UNLABELLED = {"workbench-old-data", "workbench-old-cache"}
    THEIR_CONTAINERS = {f"workbench-theirs-{name}" for name in ("runtime", "exec", "template-builder", "engine-copy")} | {"shop"}

    def test_a_backup_takes_this_installations_and_what_has_no_label_and_names_the_rest(self):
        backup = self.root / "backup.tar.gz"
        output = self.ok(self.run_script("backup.sh", str(backup)))
        self.assertEqual(self.archived(backup), self.OURS | self.UNLABELLED)
        self.assertEqual(self.running(), self.THEIR_CONTAINERS)
        said = {line.split(":")[0].split(",")[0]: set(line.split(": ", 1)[1].split()) for line in output.splitlines() if "workbench-" in line}
        self.assertEqual(said["Still running"], self.THEIR_CONTAINERS - {"shop"})
        self.assertEqual(said["NOT included"], self.THEIR_DATA)
        self.assertEqual(said["Included without a label that says whose they are"], self.UNLABELLED)

    def test_a_listing_that_fails_ends_it_and_is_never_none(self):
        backup = self.root / "backup.tar.gz"
        for script, options in (("backup.sh", (str(backup),)), ("restore.sh", (str(self.root / "good.tar.gz"), "--replace-data"))):
            if script == "restore.sh":
                self.ok(self.run_script("backup.sh", str(self.root / "good.tar.gz")))
            saved = self.root.with_name(self.root.name + "-saved")
            subprocess.run(["cp", "-a", str(self.root), str(saved)], check=True)
            for unit in ("ai-workspace", "ai-workspace-worker", "ai-workspace-runner"):
                (self.root / "run" / unit).touch()
            units, everything = self.units(), self.running()
            self.addCleanup(shutil.rmtree, saved, ignore_errors=True)
            fails_at = 0
            while True:
                fails_at += 1
                result = self.run_script(script, *options, fails_at=fails_at)
                calls = (self.root / "docker-calls").read_text().splitlines()
                if len(calls) < fails_at:
                    self.ok(result)
                    break
                failed = calls[fails_at - 1]
                if " ls " in failed:
                    with self.subTest(script, failed=failed, call=fails_at):
                        self.assertNotEqual(result.returncode, 0, result.stdout)
                        self.assertIn("No answer from: docker", result.stderr)
                        if script == "backup.sh":
                            self.assertFalse(backup.exists())
                        self.assertEqual(list(self.root.glob("etc/ai-workspace.before-restore-*")), [], "Nothing was moved yet")
                        if script == "backup.sh":  # Whichever listing it was, everything runs as before.
                            self.assertEqual(self.units(), units)
                            self.assertEqual(self.running(), everything)
                            self.assertFalse([call for call in self.stopped_any() if "docker" in call])
                        elif fails_at == 1:
                            self.assertFalse(self.stopped_any(), "Nothing was stopped yet")
                shutil.rmtree(self.root)
                subprocess.run(["cp", "-a", str(saved), str(self.root)], check=True)
            shutil.rmtree(saved)
            self.assertGreater(fails_at, 3)

    def test_without_its_own_id_nothing_is_stopped_and_the_token_is_not_shown(self):
        worker = self.root / "etc/ai-workspace/worker.env"
        worker.write_text("".join(line for line in worker.read_text().splitlines(True) if not line.startswith("EXECUTION_DIR=")))
        token = re.search("WORKER_TOKEN=(.+)", worker.read_text())[1]
        result = self.run_script("backup.sh", str(self.root / "backup.tar.gz"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("has no EXECUTION_DIR=", result.stderr)
        self.assertNotIn(token, result.stdout + result.stderr)
        self.assertFalse(self.stopped_any())

    def changed_since(self):
        """Everybody's data went on after the backup."""
        for name in self.volume_data():
            self.put(f"var/lib/docker/volumes/{name}/_data/file", "newer")
        for path in (self.root / "docker/container").iterdir():
            path.write_text(json.dumps({**json.loads(path.read_text()), "running": True}))

    def restored(self, backup):
        output = self.ok(self.run_script("restore.sh", str(backup), "--replace-data"))
        data = self.volume_data()
        for name in self.OURS | self.UNLABELLED:
            self.assertEqual(data.get(name), name)
        for name in self.THEIR_DATA:
            self.assertEqual(data.get(name), "newer", "Another workbench's goes on with its own")
        self.assertEqual({path.name for path in (self.root / "docker/container").iterdir()}, self.THEIR_CONTAINERS)
        self.assertEqual(self.running(), self.THEIR_CONTAINERS)
        labels = json.loads((self.root / "docker/volume/workbench-ours-data").read_text())["labels"]
        self.assertEqual(labels, {"workbench.session": "s", "workbench.installation": self.ids["ours"][:12]})
        return output

    def test_a_restore_replaces_only_this_installations(self):
        backup = self.root / "backup.tar.gz"
        self.ok(self.run_script("backup.sh", str(backup)))
        self.changed_since()
        self.assertNotIn("Not restored", self.restored(backup))
        # A second one, as after one that stopped halfway.
        self.changed_since()
        for path in (*self.root.glob("*/*.before-restore-*"), *self.root.glob("var/lib/*.before-restore-*")):
            shutil.rmtree(path)
        self.restored(backup)

    def test_a_backup_from_before_restores_and_leaves_another_workbenchs_data_alone(self):
        """ad67f30 took every workbench-* volume, so its backups can hold somebody else's as well."""
        before = self.root / "before"
        before.mkdir()
        for name in ("lib.sh", "checkpoint.sh", "backup.sh"):
            found = subprocess.run(["git", "-C", str(ROOT), "show", f"ad67f30:deploy/{name}"], capture_output=True, text=True)
            if found.returncode:
                self.skipTest("This clone does not have ad67f30")
            text = self.here(found.stdout).replace("-C / ", f"-C {self.root} ")
            (before / name).write_text(text.replace("$EUID == 0 && ", "").replace("$EUID == 0", "0 == 0"))
            (before / name).chmod(0o755)
        backup = self.root / "backup.tar.gz"
        self.ok(self.bash(before / "backup.sh", str(backup), stubs=self.DOCKER))
        self.assertEqual(self.archived(backup), self.OURS | self.UNLABELLED | self.THEIR_DATA)
        self.changed_since()
        output = self.restored(backup)
        self.assertEqual({line.rsplit(" ", 1)[1] for line in output.splitlines() if line.startswith("Not restored")}, self.THEIR_DATA)
        # Where that workbench is not, all of the backup comes back, as before.
        for path in (*self.root.glob("*/*.before-restore-*"), *self.root.glob("var/lib/*.before-restore-*"), self.root / "docker", self.root / "var/lib/docker"):
            shutil.rmtree(path)
        for kind in ("container", "volume"):
            (self.root / "docker" / kind).mkdir(parents=True)
        self.ok(self.run_script("restore.sh", str(backup), "--replace-data"))
        self.assertEqual(self.volume_data(), {name: name for name in self.OURS | self.UNLABELLED | self.THEIR_DATA})

    def test_the_labels_are_the_ones_the_uninstaller_goes_by(self):
        deploy = ROOT / "deploy"
        [line] = re.findall(r"for label in (installation .+); do", (deploy / "lib.sh").read_text())
        [other] = re.findall(r'for label in ("installation=.+); do', (deploy / "uninstall.sh").read_text())
        self.assertEqual(line.split(), re.findall(r'"([a-z-]+)=', other))
