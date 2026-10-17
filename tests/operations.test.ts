// The owner's long environment operations: claimed by the worker under a
// lease, one per session, ahead of turns, and failed if the worker stops.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";

const owner = "owner";
function setup() {
  const domain = new Domain(new Store()),
    store = domain.store;
  const model = {
    harness: "codex" as const,
    model: "m",
    effort: "high" as const,
  };
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: { codex: model, claude: { ...model, harness: "claude" } },
    review: model,
  });
  const project = domain.createProject(owner, "Project");
  const session = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Start",
    requestId: "start",
  });
  const s = () => store.require("sessions", session.id);
  return { domain, store, session, s };
}

test("an operation is claimed before turns, holds its session, and reports into the environment", () => {
  const f = setup();
  const op = f.domain.operations.request(f.s(), "prepare");
  assert.equal(
    f.store.require("environments", f.session.id).status,
    "preparing",
  );
  // One operation at a time, and the session's turn waits for it.
  assert.throws(
    () => f.domain.operations.request(f.s(), "refresh"),
    /being prepared/,
  );
  assert.equal(f.domain.claim(), null);
  const work = f.domain.claimWork()!;
  assert.equal(work.kind, "operation");
  assert.equal(work.kind === "operation" && work.job.operation.id, op.id);
  const lease = work.kind === "operation" ? work.job.operation.leaseToken! : "";
  assert.throws(
    () => f.domain.operations.complete(op.id, "stale", { status: "succeeded" }),
    /lease is no longer valid/,
  );
  f.domain.operations.heartbeat(op.id, lease);
  f.domain.operations.complete(op.id, lease, {
    status: "succeeded",
    environment: { status: "ready", services: [] },
  });
  const environment = f.store.require("environments", f.session.id);
  assert.equal(environment.status, "ready");
  assert.deepEqual(environment.operation, {
    id: op.id,
    kind: "prepare",
    status: "succeeded",
  });
  // A completed operation cannot be reported again.
  assert.throws(
    () => f.domain.operations.complete(op.id, lease, { status: "failed" }),
    /lease is no longer valid/,
  );
  assert.equal(f.domain.claimWork()?.kind, "turn");
});

test("operations wait for the writers they need, and fail when their worker stops", () => {
  const f = setup();
  const turn = f.domain.claim()!;
  // Preparing and resetting are refused while an agent works; saving data is not.
  assert.throws(
    () => f.domain.operations.request(f.s(), "prepare"),
    /Stop active work/,
  );
  assert.throws(
    () => f.domain.operations.request(f.s(), "reset-data"),
    /Pause active work/,
  );
  const save = f.domain.operations.request(f.s(), "save-data");
  f.domain.complete(turn.execution.id, turn.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const work = f.domain.claimWork()!;
  assert.equal(work.kind === "operation" && work.job.operation.id, save.id);
  // Its worker stopped renewing it.
  f.store.put("operations", {
    ...f.store.require("operations", save.id),
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  f.domain.recover();
  assert.equal(f.store.require("operations", save.id).status, "failed");
  const environment = f.store.require("environments", f.session.id);
  assert.equal(environment.operation?.status, "failed");
  assert.match(environment.operation!.error!, /worker stopped/);
  // A failed save keeps the environment as it was.
  assert.notEqual(environment.status, "failed");
  assert.ok(f.domain.operations.request(f.s(), "save-data"));
});

test("a failed preparation reports its error on the environment", () => {
  const f = setup();
  const op = f.domain.operations.request(f.s(), "prepare");
  const work = f.domain.claimWork()!;
  const lease = work.kind === "operation" ? work.job.operation.leaseToken! : "";
  f.domain.operations.complete(op.id, lease, {
    status: "failed",
    error: "Environment setup failed: npm ci exited 1",
  });
  const environment = f.store.require("environments", f.session.id);
  assert.equal(environment.status, "failed");
  assert.match(environment.error!, /npm ci exited 1/);
});
