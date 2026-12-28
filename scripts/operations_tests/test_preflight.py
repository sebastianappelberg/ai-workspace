"""deploy/install.sh --check."""
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from operations_tests.helpers import ROOT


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

    TEXT_TOOLS = ("bash", "awk", "grep", "sed", "cut", "tr", "sort", "head", "tail", "cat", "readlink", "printf", "find", "stat")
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
        script = (ROOT / "deploy/install.sh").read_text()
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
        self.setUp()
        self.behind_the_owners_web_server()
        yield "behind a web server of the owner's"
        self.setUp()
        self.docker_ce()
        self.put("etc/ai-workspace/caddy.env", "APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\nPROXY=caddy\nTLS=on-demand\n")
        self.put("var/lib/ai-workspace-update/installed", "install\nuser caddy\n")
        self.own_caddy()
        self.pids = {"caddy": 10}
        self.listening.append(("tcp", "*:443", "caddy", 10))
        yield "certificates on demand"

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

    def test_choices_that_contradict_each_other_are_wrong_usage(self):
        for options in (("--tls", "dns"), ("--proxy", "nginx"), ("--tls",), ("--tls", "on-demand", "--proxy", "external")):
            result = subprocess.run(["bash", str(self.script), "--app", "work.example.com", "--preview", "preview.example.com", *options], capture_output=True, text=True)
            self.assertEqual((result.returncode, result.stdout), (2, ""), result.stderr)
            self.assertTrue(result.stderr)
        self.behind_the_owners_web_server()
        result = subprocess.run(["bash", str(self.script), "--app", "work.example.com", "--preview", "preview.example.com", "--tls", "on-demand"], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stdout), (2, ""))
        self.assertIn("--proxy caddy", result.stderr)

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
            # A web server may stay where it is. Nothing else can share its port.
            self.assertEqual("--proxy external" in item, port in (80, 443))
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
        # Its unit says so, and never the record.
        self.put("var/lib/ai-workspace-update/installed", "install\ncaddy\n")
        self.blocked("its own Caddy", "etc/caddy/Caddyfile")
        self.own_caddy()
        self.assertNotIn("WILL CHANGE  Web server", self.ready("the Cloudflare token is already on this server"))

    def own_caddy(self):
        self.put("etc/systemd/system/caddy.service", (ROOT / "deploy/caddy.service").read_text())

    def test_a_unit_that_cannot_be_read_is_nobodys(self):
        for before in (self.finished_before_the_record, self.behind_the_owners_web_server, lambda: None):
            self.setUp()
            before()
            unit = self.root / "etc/systemd/system/caddy.service"
            unit.parent.mkdir(parents=True, exist_ok=True)
            unit.unlink(missing_ok=True)
            unit.symlink_to(unit.name)
            for options in ((), ("--proxy", "external"), ("--proxy", "caddy")):
                self.blocked("couldn't check whose Caddy is on this server", "caddy.service", options=options)

    def behind_the_owners_web_server(self):
        """Installed with --proxy external on a server whose own Caddy has everything the workbench's would."""
        self.docker_ce()
        for file in ("etc/caddy/Caddyfile", "usr/bin/caddy", "lib/systemd/system/caddy.service", "var/lib/caddy/certificate"):
            self.put(file, "theirs")
        for kind in ("passwd", "group"):
            self.accounts(kind, "caddy")
        self.pids = {"caddy": 10}
        self.listening += [("tcp", "*:80", "caddy", 10), ("tcp", "*:443", "caddy", 10)]
        self.put("etc/ai-workspace/caddy.env", "APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\nPROXY=external\n")
        self.put("var/lib/ai-workspace-update/installed", "install\n")

    def test_a_web_server_of_the_owners_stays_and_nothing_of_caddy_is_checked(self):
        self.behind_the_owners_web_server()
        output = self.ready("OK           Web server: yours stays as it is (--proxy external): caddy (pid 10) has port 443", "OK           Certificates: your web server's own")
        for words in ("Port 80", "Port 443", "the user caddy", "token", "/var/lib/caddy"):
            self.assertNotIn(words, output)
        self.put("var/lib/ai-workspace-update/installed", "install\ncaddy\n")
        self.assertEqual(self.ready(), output, "A stale line changes nothing")
        self.own_caddy()
        self.ready("WILL CHANGE  Web server: yours stays as it is (--proxy external); what an unfinished switch left")
        (self.root / "etc/systemd/system/caddy.service").unlink()
        # Asked for on a server without the workbench.
        for file in ("etc/ai-workspace/caddy.env", "var/lib/ai-workspace-update/installed"):
            (self.root / file).unlink()
        self.assertIn("its own Caddy", self.blocked("--proxy external"))
        self.assertEqual(self.run_installer("--check", "--proxy", "external", token=None).returncode, 0)
        self.setUp()
        self.ready("WARN         Web server: yours is to lead to the workbench", "nothing listens on port 443 yet", options=["--proxy", "external"])
        # How visitors get to it is the owner's business: a tunnel, a load balancer, Cloudflare's proxy with a certificate of theirs.
        self.dns = {"work.example.com": "104.21.4.9", "preview.example.com": "198.51.100.7"}
        self.ready("WARN         DNS of work.example.com: goes through Cloudflare's proxy", "WARN         DNS of *.preview.example.com: points to 198.51.100.7", options=["--proxy", "external"])

    def test_certificates_on_demand_need_dns_and_no_token(self):
        output, blocked = self.check("--tls", "on-demand", token=None)
        self.assertEqual(blocked, [], output)
        self.assertIn("OK           Certificates: Caddy obtains one for each hostname by itself, without a token. DNS must lead here first", output)
        self.dns = {}
        self.ready("does not resolve yet. Certificates wait for it: ", "add where its DNS is managed", options=["--tls", "on-demand"])
        # It is the workbench's own Caddy all the same.
        self.listening.append(("tcp", "*:443", "nginx", 812))
        self.blocked("Port 443: used by nginx (pid 812)", options=["--tls", "on-demand"])

    def test_switching_says_what_it_does_before_it_does(self):
        self.finished_before_the_record()
        for options, words in (
            ((), "OK           Certificates: the Cloudflare token is already on this server"),
            (("--tls", "cloudflare"), "OK           Certificates: the Cloudflare token is already on this server"),
            (("--tls", "on-demand"), "WILL CHANGE  Certificates: Caddy stops using the Cloudflare token, which is deleted"),
            (("--proxy", "external"), "WILL CHANGE  Web server: the workbench's own Caddy goes, with its certificates"),
        ):
            output = self.ready(words, options=options)
            self.assertEqual(output.count("WILL CHANGE"), "WILL" in words, output)
        # Back again, where the owner's web server has the ports.
        self.setUp()
        self.behind_the_owners_web_server()
        self.assertIn("its own Caddy", self.blocked(options=["--proxy", "caddy"]))
        # A version from before cannot switch, and can go on.
        self.setUp()
        self.finished_before_the_record()
        self.put("opt/ai-workspace/current/deploy/lib.sh", "tools_dir=x\n")
        self.ready()
        self.blocked("the version this server runs is from before", "update.sh --now", options=["--tls", "on-demand"])

    def test_a_choice_this_version_does_not_know_is_not_guessed(self):
        for text in ("PROXY=traefik\n", "PROXY=caddy\nTLS=route53\n", "PROXY=external\nTLS=on-demand\n"):
            self.put("etc/ai-workspace/caddy.env", "APP_HOST=work.example.com\nPREVIEW_HOST=preview.example.com\n" + text)
            self.put("var/lib/ai-workspace-update/installed", "install\ncaddy\n")
            self.blocked("which this version does not know")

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
        deploy = ROOT / "deploy"
        for name in self.ACCOUNTS:
            unit = name.replace("workspace", "ai-workspace", 1) + ".service"
            text = (deploy / unit).read_text()
            self.put(f"opt/ai-workspace/current/deploy/{unit}", text)
            self.put("opt/ai-workspace/current/deploy/lib.sh", (deploy / "lib.sh").read_text())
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
