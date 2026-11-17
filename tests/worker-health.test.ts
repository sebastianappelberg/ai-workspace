import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempDisposableSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { recordWorkerExit, workerHealth } from "../server/worker-health.ts";

test("worker diagnostics retain the latest exit and report the actual running Node", () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-worker-health-"),
  );
  const root = rootDir.path;
  assert.equal(workerHealth(root).runtime.node, process.version);
  assert.equal(workerHealth(root).lastExit, undefined);
  recordWorkerExit(root, "3221226505");
  const health = workerHealth(root);
  assert.equal(health.lastExit?.reason, "3221226505");
  assert.equal(health.lastExit?.runtime.node, process.version);
  recordWorkerExit(root, "1");
  assert.equal(workerHealth(root).lastExit?.reason, "1");
  writeFileSync(resolve(root, "worker-exit.json"), "{partial");
  assert.equal(workerHealth(root).lastExit, undefined);
});
