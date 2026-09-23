import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, isolationArgs } from "../../server/execution.ts";
import {
  gitCredentialSetup,
  gitCredentialCleanup,
} from "../../server/repository-clone.ts";

test("Git reads credentials through the interpreter on Docker's noexec temporary filesystem", async () => {
  const script = `${gitCredentialSetup}
grep -q ' /tmp .*noexec' /proc/mounts
reply="$(printf 'protocol=https\\nhost=github.com\\nusername=x-access-token\\n\\n' | git_with_credentials credential fill)"
case "$reply" in *password=synthetic-credential*) ;; *) exit 1 ;; esac
${gitCredentialCleanup}
test ! -e /tmp/askpass
printf 'Credential helper verified on noexec /tmp.\\n'
`;
  const result = await command(
    "docker",
    [
      "run",
      "--rm",
      "--read-only",
      "--network=none",
      "--tmpfs",
      "/tmp:rw,nosuid,noexec,size=64m",
      "-e",
      "DELIVERY_TOKEN=synthetic-credential",
      "-e",
      "GIT_CONFIG_NOSYSTEM=1",
      "-e",
      "GIT_CONFIG_GLOBAL=/dev/null",
      process.env.AGENT_IMAGE || "workspace-agent:local",
      "sh",
      "-eu",
      "-c",
      script,
    ],
    { timeout: 60_000 },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /verified on noexec/);
  assert.ok(!result.stdout.includes("synthetic-credential"));
});

test("agent container can read its selected checkout despite host ownership mapping", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-git-owner-"));
  const repo = join(root, "repo");
  const home = join(root, "home");
  const context = join(root, "context");
  mkdirSync(repo);
  mkdirSync(home);
  mkdirSync(context);
  try {
    const init = await command("git", ["init", "-b", "main", repo]);
    assert.equal(init.code, 0, init.stderr);
    const result = await command("docker", [
      "run",
      "--rm",
      ...isolationArgs(
        { root, repositoryRoot: root, image: "workspace-agent:local" },
        repo,
        home,
        context,
        false,
      ),
      process.env.AGENT_IMAGE || "workspace-agent:local",
      "git",
      "status",
      "--porcelain",
    ]);
    assert.equal(result.code, 0, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
