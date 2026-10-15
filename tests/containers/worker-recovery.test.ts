import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Runtime, hash } from "../../server/runtime.ts";
import { command } from "../../server/execution.ts";

test("a replacement worker removes its interrupted engine copy and partial volume without touching another installation", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-copy-recovery-"));
  const runtime = new Runtime({
    root,
    repositoryRoot: root,
    image: "workspace-agent:local",
  });
  const stamp = Date.now().toString(36);
  const own = `workbench-copy-recovery-${stamp}`;
  const other = `workbench-copy-other-${stamp}`;
  try {
    for (const [name, scope] of [
      [own, hash(root).slice(0, 12)],
      [other, "other-installation"],
    ]) {
      await runtime.docker(["volume", "create", name]);
      await runtime.docker([
        "run",
        "-d",
        "--name",
        name,
        "--network",
        "none",
        "--label",
        `workbench.engine-copy=${scope}`,
        "--label",
        `workbench.engine-copy-destination=${name}`,
        "--mount",
        `type=volume,src=${name},dst=/to`,
        "alpine:3.24.1",
        "sh",
        "-c",
        "echo partial > /to/incomplete; exec sleep infinity",
      ]);
    }
    await runtime.recoverEngineCopies();
    assert.notEqual((await command("docker", ["inspect", own])).code, 0);
    assert.notEqual(
      (await command("docker", ["volume", "inspect", own])).code,
      0,
    );
    assert.equal(
      (
        await command("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          other,
        ])
      ).stdout.trim(),
      "true",
    );
    assert.equal(
      (await command("docker", ["volume", "inspect", other])).code,
      0,
    );
  } finally {
    for (const name of [own, other]) {
      await command("docker", ["rm", "-f", name]);
      await command("docker", ["volume", "rm", name]);
    }
    rmSync(root, { recursive: true, force: true });
  }
});
