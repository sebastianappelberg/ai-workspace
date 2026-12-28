"""What the operations tests share: the scripts under test as modules, and fake hosts and services."""
import importlib.util
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    """A script as a module, also when its file name is not one Python can import."""
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


lifecycle = load("lifecycle", "scripts/hetzner-lifecycle.py")
launch = load("launch", "scripts/launch.py")
check_proxy = load("check_proxy", "deploy/check-proxy.py")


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


def front_door_answer(command, env=None):
    """What a server says of /etc/ai-workspace/caddy.env, or nothing to another question."""
    if "/etc/ai-workspace/caddy.env; then" not in command:
        return ""
    return "no\n" if env is None else "yes\n" + "".join(line + "\n" for line in env.split() if line.startswith(("PROXY=", "TLS=")))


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


class FakeExistingHost:
    """The owner's server over SSH: answers commands, and remembers them."""

    def __init__(self):
        self.machine, self.status, self.calls, self.files = "machine-1", {}, [], set()
        self.caddy_env = None
        self.deploy_key = "ssh-ed25519 AAAAhost ai-workspace"
        self.fails = lambda call: False

    def __call__(self, target, identity=None):
        self.target = target
        return self

    def wait(self):
        pass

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
            output = self.deploy_key + "\n"
            self.files.update({"/etc/ai-workspace/deploy-key", "/etc/ai-workspace/deploy-key.pub"})
        if command == "cat /etc/ai-workspace/deploy-key.pub" and not code:
            if "/etc/ai-workspace/deploy-key.pub" in self.files:
                output = self.deploy_key + "\n"
            else:
                code = 1
        if "ai-workspace-uninstall.sh --purge" in command and not code:
            self.files.discard("/etc/ai-workspace/deploy-key")
            self.files.discard("/etc/ai-workspace/deploy-key.pub")
        if "caddy.env; then" in command and not code:
            output = front_door_answer(command, self.caddy_env)
        if "/api/front-door" in command:
            output = '{"product":"Hosted Agent Workbench","instance":"run-1","host":"127.0.0.1:3000"}'
        if check and code:
            raise subprocess.CalledProcessError(code, command)
        return SimpleNamespace(stdout=output, stderr="", returncode=code)

    def ran(self, part):
        return [command for command, _ in self.calls if part in command]


# Each look at what is there and each read of what it goes by. LOOK: which of them fails.
LOOKS = """
looked() { echo "$*" >> "$LOOKED"; (( $(wc -l < "$LOOKED") != LOOK )) || { echo "fixture: $*: Input/output error" >&2; return 1; }; }
stat() { looked stat "$@" && command stat "$@"; }
cat() { case "$*" in */caddy.service|*/caddy.env) looked cat "$@" || return 1 ;; esac; command cat "$@"; }
grep() { if [[ $1 == -qxF && ${*: -1} == */installed ]]; then looked grep "$@" || return 2; fi; command grep "$@"; }
"""


# The host of FrontDoorTests, and most of that of InstalledHost.
FRONT_DOOR_HOST = """
systemctl() {
    local now=false words=() word unit
    if [[ $1 == show ]]; then docker_unit "$@"; return; fi
    echo "systemctl $*" >> "$FIXTURE_ROOT/calls"
    counted "systemctl $*" || return 1
    for word in "${@:2}"; do case $word in --now) now=true ;; -*) ;; *) words+=("${word%.service}") ;; esac; done
    for unit in "${words[@]}"; do
        case $1 in
            is-active) [[ -e $FIXTURE_ROOT/run/$unit ]] || return 3 ;;
            start|restart|enable|reload-or-restart)
                [[ $1 != enable || $now == true ]] || continue
                [[ $unit != caddy || ( -e $FIXTURE_ROOT/etc/systemd/system/caddy.service && ! -e $FIXTURE_ROOT/caddy-breaks ) ]] || { command rm -f "$FIXTURE_ROOT/run/caddy"; return 1; }
                [[ $unit != caddy ]] || cp "$FIXTURE_ROOT/etc/caddy/Caddyfile" "$FIXTURE_ROOT/run/Caddyfile"
                touch "$FIXTURE_ROOT/run/$unit" ;;
            stop|disable) [[ $1 == disable && $now == false ]] || command rm -f "$FIXTURE_ROOT/run/$unit" ;;
        esac
    done
}
counted() {
    [[ -n ${FAIL_AT:-} ]] || return 0
    echo "$*" >> "$FIXTURE_ROOT/counted"
    (( $(wc -l < "$FIXTURE_ROOT/counted") != FAIL_AT )) || { echo "fixture: $* fails" >&2; return 1; }
}
id() { [[ $1 != caddy ]] || grep -qs '^caddy:' "$FIXTURE_ROOT/passwd"; }
getent() { case "$1 $2" in ahostsv4*) echo '203.0.113.5 STREAM' ;; 'group docker') echo docker:x:999: ;; 'passwd caddy') grep -s '^caddy:' "$FIXTURE_ROOT/passwd" || return 2 ;; *) return 2 ;; esac; }
useradd() { counted "useradd $*" && echo "${*: -1}:x:999:999::/:/x" >> "$FIXTURE_ROOT/passwd"; }
userdel() { counted "userdel $*" && sed -i "/^$1:/d" "$FIXTURE_ROOT/passwd"; }
install() {
    local last=${*: -1} from=${*: -2:1}
    if [[ " $* " == *' -d '* ]]; then for word in "$@"; do case $word in "$FIXTURE_ROOT"/*) mkdir -p "$word" ;; esac; done
    else counted "install $last" && cp "$from" "$last"; fi
}
curl() { case "$*" in *front-door*) echo '{"product":"Hosted Agent Workbench","instance":"0a-1b","host":"127.0.0.1:3000"}' ;; esac; }
python3() {
    if [[ $1 != *check-proxy.py ]]; then command python3 "$@"; return; fi
    echo "check-proxy ${*:2}" >> "$FIXTURE_ROOT/calls"
    PROXY
}
# What the updater of the version that runs leaves: its services, and its own Caddy unless there is none.
updater() {
    local current=$FIXTURE_ROOT/opt/ai-workspace/current front
    echo "run ${*:2}" >> "$FIXTURE_ROOT/updates"
    if [[ ! -e $current ]]; then ln -s "$FIXTURE_ROOT/release" "$current"; fi
    counted "updater" || return 1
    front=$(front_door) || return 1
    systemctl start ai-workspace ai-workspace-worker || return 1
    [[ $front != external ]] || return 0
    install_units "$current/deploy/caddy.service" && install_caddyfile "$current" "$front" && systemctl reload-or-restart caddy
}
"""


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
        (self.root / "etc/systemd/system").mkdir(parents=True)
        (self.root / "etc/os-release").write_text("ID=ubuntu\n")
        self.env = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
                    "HOME": str(self.root), "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
                    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}
        # The release has a library that acts on this host only.
        self.origin = self.repository("origin")

    # What the scripts touch, which the fixtures have below a directory of their own.
    PATHS = ("/etc/ai-workspace", "/etc/apt", "/etc/docker", "/etc/caddy", "/etc/os-release", "/etc/systemd", "/opt/ai-workspace",
             "/run/systemd/system", "/var/lib/ai-workspace", "/var/lib/workspace", "/var/lib/caddy", "/usr/local/bin/caddy",
             "/usr/local/lib/caddy", "/usr/bin/caddy", "/lib/systemd")

    def put(self, path, text="theirs"):
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(text)

    def git(self, folder, *args):
        return subprocess.run(["git", "-C", str(folder), *args], env=self.env, check=True,
                              capture_output=True, text=True).stdout.strip()

    def repository(self, name):
        folder = self.root / name
        shutil.copytree(ROOT / "deploy", folder / "deploy")
        library = folder / "deploy/lib.sh"
        library.write_text(self.here(library.read_text()))
        self.git(folder, "init", "-q", "-b", "main")
        self.commit(folder, name)
        return folder

    def here(self, script):
        for prefix in self.PATHS:
            script = script.replace(prefix, str(self.root) + prefix)
        return script

    def commit(self, folder, text):
        (folder / "change").write_text(text)
        self.git(folder, "add", "-A")
        self.git(folder, "commit", "-qm", text)
        return self.git(folder, "rev-parse", "HEAD")

    def prepare(self, *options, repo=None, stubs=""):
        """The installer's command and environment. Each run of the updater adds its options to `updates`."""
        script = (ROOT / "deploy/install.sh").read_text()
        script = script.replace("[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }", ":")
        self.assertEqual(script.count('bash "$deploy_dir/update.sh"'), 2)
        script = script.replace('bash "$deploy_dir/update.sh"', 'updater "$deploy_dir/update.sh"')
        script = self.here(script)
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
install() {
    local arg
    if [[ " $* " != *' -d '* ]]; then cp "${*: -2:1}" "${*: -1}"; return; fi
    for arg in "$@"; do case "$arg" in "$FIXTURE_ROOT"/*) mkdir -p "$arg" ;; esac; done
}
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
class InstalledHost(InstallerHost):
    """The real installer, updater, backup, restore and uninstaller on one fake host, beside a Caddy that can be somebody else's."""

    HOST = FRONT_DOOR_HOST.split("# What the updater of the version that runs leaves")[0].replace(
        "            stop|disable)", '            kill) command rm -f "$FIXTURE_ROOT/run/ai-workspace-worker" ;;\n            stop|disable)').replace("PROXY", ":") + """
fake_tools() { mkdir -p "$FIXTURE_ROOT/opt/ai-workspace/bin"; printf '#!/bin/sh\\n' > "$FIXTURE_ROOT/opt/ai-workspace/bin/npm"; chmod +x "$FIXTURE_ROOT/opt/ai-workspace/bin/npm"; }
chown() { :; }
install() { # the real one, but for owners
    local options=()
    while (( $# )); do case $1 in -o|-g) shift 2 ;; *) options+=("$1"); shift ;; esac; done
    command install "${options[@]}"
}
journalctl() { echo 'it did not start'; }
sqlite3() { case "$*" in *integrity_check*) echo ok ;; *) echo 1 ;; esac; }
runuser() { shift 3; "$@"; }
curl() {
    case "$*" in
        *front-door*) echo '{"product":"Hosted Agent Workbench","instance":"0a-1b","host":"127.0.0.1:3000"}' ;;
        *api/health*) [[ -e $FIXTURE_ROOT/run/ai-workspace && ! -e $(readlink -f "$FIXTURE_ROOT/opt/ai-workspace/current")/UNHEALTHY ]] ;;
    esac
}
eval "other_$(declare -f getent)"
getent() { if [[ $* == passwd ]]; then cat "$FIXTURE_ROOT/passwd" 2>/dev/null || echo root:x:0:0::/root:/x; else other_getent "$@"; fi; }
eval "other_$(declare -f docker)"
docker() {
    local word
    echo "docker $*" >> "$FIXTURE_ROOT/calls"
    if [[ "$1 $2" == 'image rm' ]]; then touch "$FIXTURE_ROOT/run/no-image"; fi
    if [[ "$1 $2" == 'image ls' && -e $FIXTURE_ROOT/run/no-image ]]; then return 0; fi
    [[ $1 == run && $* == *xcaddy* ]] || { other_docker "$@"; return; }
    for word in "$@"; do
        [[ $word != *:/out ]] || { printf '#!/bin/sh\\necho dns.providers.cloudflare\\n' > "${word%:/out}/caddy"; chmod +x "${word%:/out}/caddy"; }
    done
}
"""
    SCRIPTS = ("install.sh", "update.sh", "backup.sh", "checkpoint.sh", "restore.sh", "rollback.sh", "uninstall.sh")
    # In every place of the workbench's own, and in those of a package.
    THEIRS = {"etc/systemd/system/caddy.service": "[Unit]\nDescription=Caddy\n", "etc/caddy/Caddyfile": "shop.example.com\n", "etc/caddy/Caddyfile.next": "staged\n",
              "usr/local/bin/caddy": "theirs", "usr/local/bin/caddy.next": "staged", "usr/local/lib/caddy-build": "caddy v0 cloudflare v0",
              "usr/bin/caddy": "theirs", "lib/systemd/system/caddy.service": "theirs", "var/lib/caddy/certificate": "theirs"}
    STALE = "install\ncaddy\nuser caddy\ndirectory {0}/var/lib/caddy\nleft user caddy\nleft directory {0}/var/lib/caddy\nfront door pending\n"
    NAMES = "APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\n"

    def setUp(self):
        super().setUp()
        for folder in ("usr/local/bin", "usr/local/lib"):
            (self.root / folder).mkdir(parents=True)
        library = self.origin / "deploy/lib.sh"
        library.write_text(library.read_text().replace("install_node() {", "install_node() { fake_tools; return 0").replace("install_gh() {", "install_gh() { return 0"))
        for name in self.SCRIPTS:
            script = self.origin / "deploy" / name
            text = self.here(script.read_text()).replace("-C / ", f"-C {self.root} ").replace("'s#.* -> /##p'", f"'s#.* -> {self.root}/##p'").replace(" /root/", f" {self.root}/root/")
            script.write_text(re.sub(r"\[\[ \$EUID == 0(?: && )?", "[[ 0 == 0 && ", text).replace("&&  ]]", "]]").replace("0 == 0 &&  ", "0 == 0 && "))
        self.commit(self.origin, "for this host")
        (self.root / "run/docker").touch()

    def bash(self, script, *options, stubs="", install=False):
        """One of the scripts the host runs, or the installer under test."""
        prepared = self.prepare("--channel", "main", *options, stubs=self.HOST + stubs)
        if install:
            installer = Path(prepared["args"][1])
            installer.write_text(installer.read_text().replace("build_caddy() { :; }; ", "").replace("updater \"$deploy_dir", "bash \"$deploy_dir"))
        else:
            prepared["args"] = ["bash", str(script), *options]
        (self.root / "calls").unlink(missing_ok=True)
        return subprocess.run(**prepared, capture_output=True, start_new_session=True, stdin=subprocess.DEVNULL)

    def install(self, *options, stubs=""):
        return self.bash(None, *options, stubs=stubs, install=True)

    def run_script(self, name, *options, stubs=""):
        return self.bash(self.root / "opt/ai-workspace/current/deploy" / name, *options, stubs=stubs)

    def ok(self, result):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout

    def place_theirs(self):
        for path, text in self.THEIRS.items():
            self.put(path, text)
        self.put("passwd", "caddy:x:990:990::/var/lib/caddy:/x\n")
        self.put("run/caddy", "")

    def assert_theirs(self, about):
        for path, text in self.THEIRS.items():
            self.assertTrue((self.root / path).is_file(), f"{path} is gone: {about}")
            self.assertEqual((self.root / path).read_bytes(), text.encode(), f"{path}: {about}")
        self.assertEqual((self.root / "passwd").read_text().splitlines()[0], "caddy:x:990:990::/var/lib/caddy:/x", about)
        self.assertTrue((self.root / "run/caddy").exists(), "It was stopped: " + about)
        calls = (self.root / "calls").read_text().splitlines() if (self.root / "calls").exists() else []
        self.assertEqual([call for call in calls if "caddy" in call and not re.match("systemctl (is-active|show)", call)], [], about)

    def broken(self, file, way):
        """Missing, or there with every look and read failing, also for root."""
        (self.root / file).unlink(missing_ok=True)
        if way == "unreadable":
            (self.root / file).symlink_to(Path(file).name)

    def next_version(self, unhealthy=False):
        (self.origin / "UNHEALTHY").unlink(missing_ok=True)
        if unhealthy:
            (self.origin / "UNHEALTHY").touch()
        return self.commit(self.origin, os.urandom(4).hex())

    def current(self):
        return (self.root / "opt/ai-workspace/current/.revision").read_text().strip()
