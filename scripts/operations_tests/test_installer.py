"""deploy/install.sh: releases, servers that already run other things, and what it shares with other scripts."""
import hashlib
import os
import re
import shutil
import subprocess
import unittest
from pathlib import Path

from operations_tests.helpers import ROOT, InstallerHost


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
        deploy = ROOT / "deploy"
        functions = [re.search(r"^latest_release\(\) \{.*?^\}$", (deploy / name).read_text(), re.M | re.S)[0]
                     for name in ("install.sh", "lib.sh")]
        self.assertEqual(*functions)

    def test_the_documented_command_fetches_the_installer_of_a_release_on_main(self):
        docs = (ROOT / "docs/deployment.md").read_text()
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
                self.assertRegex(result.stderr, r"may still be in Docker, as workbench-gateway-test-\w{12}\. The next run of the installer removes what carries")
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
        lib.write_text(lib.read_text().replace("\ntools_dir=", "\nother="))
        self.commit(self.origin, "as before the workbench had its own tools")
        self.git(self.origin, "tag", "v1.0.0")
        for options in ((), ("--channel", "main")):
            result = self.install(*options)
            self.assertEqual(result.returncode, 1)
            self.assertIn("would replace this server's Node.js", result.stderr)
        self.assertFalse((self.config / "app.env").exists())

    def test_nothing_of_the_hosts_node_and_gh_is_written(self):
        deploy = ROOT / "deploy"
        for name in ("install.sh", "lib.sh", "update.sh", "restore.sh", "uninstall.sh"):
            for line in (deploy / name).read_text().splitlines():
                if not line.lstrip().startswith("#"):
                    self.assertNotRegex(line, r"(\bln|\brm|\bmv|\binstall) .*(/usr/bin/|/opt/node|/usr/local/bin/gh)", name)
        for unit in ("ai-workspace", "ai-workspace-worker", "ai-workspace-runner"):
            text = (deploy / f"{unit}.service").read_text()
            self.assertIn("ExecStart=/opt/ai-workspace/bin/node ", text)
            self.assertIn("Environment=PATH=/opt/ai-workspace/bin:", text)


class SharedFunctionTests(unittest.TestCase):
    def test_the_copies_in_the_scripts_that_run_alone_are_the_same(self):
        deploy = ROOT / "deploy"
        text = (deploy / "lib.sh").read_text()
        shared = text[text.index("# Whether something is at a path: 0 it is"):text.index("# end of the copies")]
        other = shared.index("# The first sign of a Caddy that is not the workbench's")
        self.assertIn(shared, (deploy / "install.sh").read_text())
        self.assertIn(shared[:other], (deploy / "uninstall.sh").read_text())

    def test_every_version_of_the_unit_is_known_as_the_workbenchs(self):
        """Its description is what says whose a Caddy is, so it can never change without a thought for hosts that have it."""
        root = ROOT
        line = "Description=Caddy, the AI Workspace's TLS front end"
        self.assertIn(line, (root / "deploy/caddy.service").read_text().splitlines())
        for name in ("lib.sh", "install.sh", "uninstall.sh"):
            self.assertIn(f'"{line}"', (root / "deploy" / name).read_text())
        for revision in ("23b1b98", "90d4536", "15d27bb"):
            found = subprocess.run(["git", "-C", str(root), "show", f"{revision}:deploy/caddy.service"], capture_output=True, text=True)
            if found.returncode == 0:  # A shallow clone has none of them.
                self.assertIn(line, found.stdout.splitlines(), revision)
