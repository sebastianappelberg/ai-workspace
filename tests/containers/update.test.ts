import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { command } from "../../server/execution.ts";

// deploy/update.sh as root against stubbed systemd, npm and health checks
// (tests/containers/update-host.sh), in the agent image for its tools.
async function scenario(script: string, root: string, extra: string[] = []) {
  cpSync("deploy", resolve(root, "deploy"), { recursive: true });
  const mounts = {
    [resolve(root, "deploy")]: "/deploy",
    [resolve("tests/containers/update-host.sh")]: "/update-host.sh",
    [resolve("tests/containers", script)]: "/scenario.sh",
  };
  for (const [source, target] of Object.entries(mounts))
    if (source !== resolve(root, "deploy"))
      cpSync(source, resolve(root, target.slice(1)));
  const result = await command(
    "docker",
    [
      "run",
      "--rm",
      "--user",
      "root",
      ...[...Object.values(mounts), ...extra].flatMap((target) => [
        "--mount",
        `type=bind,src=${resolve(root, target.slice(1))},dst=${target},readonly`,
      ]),
      process.env.AGENT_IMAGE || "workspace-agent:local",
      "bash",
      "/scenario.sh",
    ],
    { timeout: 300_000 },
  );
  assert.equal(
    result.code,
    0,
    `${result.stdout.slice(-3000)}\n${result.stderr.slice(-3000)}`,
  );
  assert.match(result.stdout, /PASS/);
}

test("the hosted updater follows main or releases, never goes back, keeps failed builds out and rolls back unhealthy releases with their data", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-update-"));
  await scenario("update-scenario.sh", rootDir.path);
});

test("the workbench's own Node.js and gh are installed, upgraded, rolled back, pruned and restored without touching the owner's", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-host-tools-"),
  );
  await scenario("host-tools-scenario.sh", rootDir.path);
});

/** A scenario that starts from the deploy directory of an earlier revision. */
async function from(
  revision: string,
  script: string,
  root: string,
  t: TestContext,
) {
  const archive = resolve(root, "before.tar");
  const fetched = await command("git", [
    "archive",
    "--prefix=before/",
    `--output=${archive}`,
    `${revision}:deploy`,
  ]);
  if (fetched.code)
    return t.skip(`This clone does not have ${revision}: ${fetched.stderr}`);
  const unpacked = await command("tar", ["-xf", archive, "-C", root]);
  assert.equal(unpacked.code, 0, unpacked.stderr);
  await scenario(script, root, ["/before"]);
}

// The last revision whose hosts all have the workbench's own Caddy, with Cloudflare.
test("a host from before --tls and --proxy is handed over with its Caddy unchanged, and updates and restores keep what is in front of each host", async (t) => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-front-door-"),
  );
  await from(
    "15d27bb4a78e1a7c0578dc8ab1f3478debe4a13b",
    "front-door-scenario.sh",
    rootDir.path,
    t,
  );
});

// The revision the owner's hosts run before this one, whose backups took every
// workbench-* volume and whose updater knows nothing of labels.
test("a host on ad67f30 updates itself to backups by labels, and backups of both kinds restore", async (t) => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-labels-"));
  await from(
    "ad67f3004aa077f911195c88e18c7f1d30c7c517",
    "labels-scenario.sh",
    rootDir.path,
    t,
  );
});
