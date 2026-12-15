import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { command } from "../../server/execution.ts";

// deploy/update.sh as root against stubbed systemd, npm and health checks
// (tests/containers/update-scenario.sh), in the agent image for its tools.
test("the hosted updater follows main or releases, never goes back, keeps failed builds out and rolls back unhealthy releases with their data", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-update-"));
  const root = rootDir.path;
  cpSync("deploy", resolve(root, "deploy"), { recursive: true });
  cpSync("tests/containers/update-scenario.sh", resolve(root, "scenario.sh"));
  const result = await command(
    "docker",
    [
      "run",
      "--rm",
      "--user",
      "root",
      "--mount",
      `type=bind,src=${resolve(root, "deploy")},dst=/deploy,readonly`,
      "--mount",
      `type=bind,src=${resolve(root, "scenario.sh")},dst=/scenario.sh,readonly`,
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
});
