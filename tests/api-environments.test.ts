import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store } from "../server/store.ts";
import { definitionHash } from "../server/follow-machine.ts";
import { Domain } from "../server/domain.ts";
import {
  defaultDefinition,
  type EnvironmentDefinition,
} from "../shared/types.ts";
import { setup } from "./api-fixture.ts";

test("environment schemas reject injected mounts, infrastructure variables and duplicate services", async (t) => {
  const { request, project } = setup(t);
  for (const definition of [
    { ...defaultDefinition(), variables: { WORKER_TOKEN: "bad" } },
    {
      ...defaultDefinition(),
      services: [
        {
          name: "db",
          image: "postgres",
          port: 5432,
          environment: {},
          volumes: ["postgres:/var/lib/postgresql/data"],
        },
      ],
    },
    {
      ...defaultDefinition(),
      services: [
        { name: "runtime", image: "postgres", port: 5432, environment: {} },
      ],
    },
    {
      ...defaultDefinition(),
      build: { dockerfile: "../../Dockerfile", context: "." },
    },
    {
      ...defaultDefinition(),
      services: [
        {
          name: "bad",
          image: "redis",
          port: 6379,
          environment: {},
          mount: "/var/run/docker.sock",
        },
      ],
    },
  ])
    assert.equal(
      (await request(`/api/projects/${project.id}`, "PATCH", { definition }))
        .status,
      400,
    );
});

test("only a leased writable agent turn saves an environment definition to its project", async (t) => {
  const { request, domain, session, project, store } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const definition = {
    ...defaultDefinition(),
    start: "vite --host 0.0.0.0",
    variables: { DEV_AUTH: "true" },
  };
  const save = (id: string, leaseToken: string) =>
    request(
      `/api/worker/executions/${id}/project-definition`,
      "POST",
      { leaseToken, definition },
      worker,
    );
  const discuss = domain.claim()!;
  assert.equal(discuss.execution.editable, false);
  assert.equal(
    (await save(discuss.execution.id, discuss.execution.leaseToken!)).status,
    409,
  );
  domain.complete(discuss.execution.id, discuss.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  domain.message(session.id, "local-owner", {
    content: "Change the start command",
    attachments: [],
    requestId: "edit",
    mode: "build",
  });
  const edit = domain.claim()!;
  assert.equal(edit.execution.editable, true);
  assert.equal((await save(edit.execution.id, "stale")).status, 409);
  assert.notEqual(
    store.require("projects", project.id).definition.start,
    definition.start,
  );
  assert.equal(
    (await save(edit.execution.id, edit.execution.leaseToken!)).status,
    200,
  );
  assert.deepEqual(
    store.require("projects", project.id).definition,
    definition,
  );
  // The saved definition counts as tuned, so later Build turns leave it.
  assert.equal(store.require("projects", project.id).tuned?.by, "agent");
  assert.equal(
    store.require("projects", project.id).tuned?.sessionId,
    session.id,
  );
  const evidence = (environment: unknown) =>
    request(
      `/api/worker/executions/${edit.execution.id}/evidence`,
      "POST",
      { leaseToken: edit.execution.leaseToken, environment },
      worker,
    );
  await evidence({ status: "failed", services: [], error: "Preview failed" });
  assert.equal(
    store.require("environments", session.id).error,
    "Preview failed",
  );
  await evidence({ status: "ready", services: [] });
  assert.equal(store.require("environments", session.id).error, undefined);
});

test("explicit preview refresh reaches the worker and rejects active execution", async (t) => {
  const { request, domain, session, calls, runOperations } = setup(t);
  const job = domain.claim()!;
  assert.equal(
    (await request(`/api/sessions/${session.id}/environment/refresh`, "POST"))
      .status,
    409,
  );
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(
    (await request(`/api/sessions/${session.id}/environment/refresh`, "POST"))
      .status,
    202,
  );
  // It runs once, in the background, as an operation the worker claims.
  assert.equal(
    (await request(`/api/sessions/${session.id}/environment/refresh`, "POST"))
      .status,
    409,
  );
  await runOperations();
  assert.equal(calls.at(-1)!.op, "refresh");
  assert.equal(calls.at(-1)!.input.force, true);
});

test("prepare waits for agent and delivery writers but stays available under manual control", async (t) => {
  const { request, store, session } = setup(t);
  const path = `/api/sessions/${session.id}/environment/prepare`;
  const claimed = store.require("sessions", session.id);
  for (const writer of ["agent", "delivery"] as const) {
    store.put("sessions", { ...claimed, writer });
    assert.equal((await request(path, "POST")).status, 409);
  }
  store.put("sessions", { ...claimed, writer: null, activeExecutionId: "x" });
  assert.equal((await request(path, "POST")).status, 409);
  assert.equal(store.require("environments", session.id).status, "new");
  store.put("sessions", {
    ...claimed,
    writer: "owner",
    activeExecutionId: undefined,
  });
  assert.equal((await request(path, "POST")).status, 202);
  assert.equal(store.require("environments", session.id).status, "preparing");
});

test("a caller names its prepare operation once, so a lost answer leaves it recognisable", async (t) => {
  const { request, store, session, runOperations } = setup(t);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: null,
    activeExecutionId: undefined,
  });
  const id = "3f0c2c1e-6a53-4c0f-9a70-0d8d2f6b7a11";
  const prepare = (operation: string) =>
    request(
      `/api/sessions/${session.id}/environment/prepare?operation=${operation}`,
      "POST",
    );
  assert.equal((await prepare("not-an-id")).status, 400);
  assert.equal((await prepare(id)).status, 202);
  await runOperations();
  const { operation } = store.require("environments", session.id);
  assert.deepEqual(operation, { id, kind: "prepare", status: "succeeded" });
  // Reusing the name never replaces the recorded operation.
  assert.equal((await prepare(id)).status, 409);
  assert.equal(store.require("operations", id).status, "succeeded");
});

test("project data and the container engine are owner settings agents cannot change", async (t) => {
  const { request, domain, session, project, store, calls, runOperations } =
    setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        allowContainerEngine: true,
        data: { promoteOnMerge: true },
      })
    ).status,
    200,
  );
  assert.equal(
    store.require("projects", project.id).allowContainerEngine,
    true,
  );
  // An agent's environment definition cannot carry owner settings.
  domain.message(session.id, "local-owner", {
    content: "Change the environment",
    attachments: [],
    requestId: "edit",
    mode: "build",
  });
  const first = domain.claim()!;
  domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const edit = domain.claim()!;
  await request(`/api/projects/${project.id}`, "PATCH", {
    allowContainerEngine: false,
    data: { promoteOnMerge: false },
  });
  for (const body of [
    {
      definition: { ...defaultDefinition(), allowContainerEngine: true },
    },
    {
      definition: { ...defaultDefinition(), engine: true },
      allowContainerEngine: true,
      data: { promoteOnMerge: true },
    },
  ])
    await request(
      `/api/worker/executions/${edit.execution.id}/project-definition`,
      "POST",
      { leaseToken: edit.execution.leaseToken, ...body },
      worker,
    );
  const after = store.require("projects", project.id);
  assert.equal(after.allowContainerEngine, false);
  assert.equal(after.data?.promoteOnMerge, false);
  // Saving records the worker's immutable snapshot on the project.
  const saved = await request(
    `/api/sessions/${session.id}/data/save-default`,
    "POST",
  );
  assert.equal(saved.status, 202);
  await runOperations();
  assert.deepEqual(store.require("projects", project.id).data, {
    promoteOnMerge: false,
    snapshot: "snap1",
    volumes: ["home"],
    savedAt: "2026-10-01T00:00:00.000Z",
    savedFrom: session.id,
  });
  // The worker may only promote merged data while the owner opts in.
  const promote = () =>
    request(
      `/api/worker/projects/${project.id}/data`,
      "POST",
      {
        snapshot: "snap2",
        volumes: ["home"],
        savedAt: "2026-10-02T00:00:00.000Z",
        savedFrom: session.id,
      },
      worker,
    );
  assert.equal((await promote()).status, 409);
  await request(`/api/projects/${project.id}`, "PATCH", {
    data: { promoteOnMerge: true },
  });
  assert.equal((await promote()).status, 200);
  assert.equal(store.require("projects", project.id).data?.snapshot, "snap2");
  // Reset waits for the agent, then recreates the data and prepares again.
  assert.equal(
    (await request(`/api/sessions/${session.id}/data/reset`, "POST")).status,
    409,
  );
  domain.complete(edit.execution.id, edit.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  calls.length = 0;
  assert.equal(
    (await request(`/api/sessions/${session.id}/data/reset`, "POST")).status,
    202,
  );
  // One operation resets the data and prepares the environment again.
  await runOperations();
  assert.deepEqual(
    calls.map((c) => c.op),
    ["reset-data"],
  );
  assert.equal(store.require("environments", session.id).status, "ready");
});

test("preview readiness is reported separately and only the current worker start can update it", async (t) => {
  const { store, session, request, domain } = setup(t);
  const environment = store.require("environments", session.id);
  store.put("environments", {
    ...environment,
    status: "ready",
    generation: 2,
    services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
    preview: { status: "starting", attempt: "current" },
  });
  const report = (attempt: string, generation = 2, authorization = true) =>
    request(
      `/api/worker/environments/${session.id}/preview`,
      "POST",
      { generation, preview: { status: "ready", attempt } },
      authorization ? { Authorization: "Bearer worker-test-secret" } : {},
    );
  assert.equal((await report("current", 2, false)).status, 401);
  assert.equal((await report("old")).status, 200);
  assert.equal(
    store.require("environments", session.id).preview?.status,
    "starting",
  );
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/preview`, "POST", {
        port: 5173,
      })
    ).status,
    409,
  );
  await report("current", 1);
  assert.equal(
    store.require("environments", session.id).preview?.status,
    "starting",
  );
  await report("current");
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/preview`, "POST", {
        port: 5173,
      })
    ).status,
    200,
  );
  store.put("environments", {
    ...store.require("environments", session.id),
    preview: {
      status: "failed",
      attempt: "current",
      error: "Preview process exited",
    },
  });
  const diagnostics = domain.sessionDiagnostics(session.id, "local-owner");
  assert.equal(diagnostics.environments[0].status, "ready");
  assert.equal(
    diagnostics.environments[0].preview?.error,
    "Preview process exited",
  );
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "sleeping",
  });
  await report("current");
  assert.equal(
    store.require("environments", session.id).preview?.status,
    "failed",
  );
  store.close();
});

test("owner edits settle a project's definition and re-tuning hands it back to the next Build turn", async (t) => {
  const { request, store, project } = setup(t);
  assert.equal(store.require("projects", project.id).tuned, undefined);
  // Saving other settings with the same definition does not settle it.
  await request(`/api/projects/${project.id}`, "PATCH", {
    instructions: "Keep scope",
    definition: { ...defaultDefinition() },
  });
  assert.equal(store.require("projects", project.id).tuned, undefined);
  await request(`/api/projects/${project.id}`, "PATCH", {
    definition: { ...defaultDefinition(), start: "npm run dev" },
  });
  assert.equal(store.require("projects", project.id).tuned?.by, "owner");
  const retuned = await request(`/api/projects/${project.id}/retune`, "POST");
  assert.equal(retuned.status, 200);
  assert.equal(store.require("projects", project.id).tuned, undefined);
  assert.equal(
    store.require("projects", project.id).definition.start,
    "npm run dev",
  );
});

test("an owner's save reaches the project only once it proves itself; a failure starts a fix turn and a flagged save is recorded", async (t) => {
  const {
    request,
    domain,
    session,
    project,
    store,
    worker,
    calls,
    runOperations,
  } = setup(t);
  try {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    const original = store.require("projects", project.id).definition;
    let proof: Record<string, unknown> = { passed: true };
    let settle!: () => void;
    let proving = Promise.resolve();
    const operate = worker.operate;
    worker.operate = async (op) => {
      if (op.kind !== "prove") return operate(op);
      await proving;
      const definition = op.input.definition as EnvironmentDefinition;
      return {
        status: "succeeded",
        environment: {
          status: "ready",
          services: [],
          definition,
          revision: "b".repeat(40),
        },
        result: { definition, ...proof },
      };
    };
    const save = (start: string, extra: object = {}) =>
      request(`/api/sessions/${session.id}/environment`, "PATCH", {
        definition: { ...defaultDefinition(), start, test: "go test ./..." },
        saveProject: true,
        ...extra,
      });
    // The project waits while the proof runs.
    proving = new Promise((done) => (settle = done));
    const pending = await save("go run . --port 3000");
    assert.equal(pending.status, 202);
    assert.equal((await pending.json()).validation.status, "running");
    assert.deepEqual(
      store.require("projects", project.id).definition,
      original,
    );
    const run = runOperations();
    settle();
    await run;
    const passed = store.require("projects", project.id);
    assert.equal(passed.definition.start, "go run . --port 3000");
    assert.equal(passed.tuned?.by, "owner");
    assert.equal(passed.tuned?.validation?.status, "passed");
    assert.equal(passed.tuned?.revision, "b".repeat(40));
    assert.equal(
      store.require("environments", session.id).validation?.status,
      "passed",
    );

    // A failing proof keeps the project's definition and asks the agent to fix it.
    proof = {
      passed: false,
      step: "test",
      exitCode: 1,
      error:
        "The test command failed with exit code 1: go test ./...\nfork/exec /tmp/go-build1/a.test: permission denied",
    };
    assert.equal((await save("go run . --port 4000")).status, 202);
    await runOperations();
    assert.equal(
      store.require("projects", project.id).definition.start,
      "go run . --port 3000",
    );
    const failed = store.require("environments", session.id).validation!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.step, "test");
    assert.match(failed.output!, /permission denied/);
    const fix = domain.claim()!;
    assert.equal(fix.execution.editable, true);
    assert.equal(fix.execution.kind, "turn");
    const message = fix.messages.find((m) => m.id === fix.execution.messageId)!;
    assert.equal(message.role, "system");
    assert.match(message.content, /validation failed at test \(exit code 1\)/);
    assert.match(message.content, /go run \. --port 4000/);
    assert.match(message.content, /flag:\{reason\}/);
    domain.complete(fix.execution.id, fix.execution.leaseToken!, {
      status: "succeeded",
      output: "Fixed",
    });

    // Saving anyway records the flag without a proof.
    const flagged = await save("go run . --port 5000", {
      flag: { reason: "Upstream tests are red" },
    });
    assert.equal(flagged.status, 200);
    const tuned = store.require("projects", project.id).tuned!;
    assert.equal(
      store.require("projects", project.id).definition.start,
      "go run . --port 5000",
    );
    assert.equal(tuned.validation?.status, "flagged");
    assert.equal(tuned.validation?.reason, "Upstream tests are red");
    assert.equal(tuned.validation?.by, "owner");
    assert.equal(calls.filter((c) => c.op === "prove").length, 2);
  } finally {
    store.close();
  }
});

test("an agent's saved definition records its validation, and a turn whose validation it could not fix asks the owner", async (t) => {
  const { request, domain, session, project, store } = setup(t);
  try {
    const worker = { Authorization: "Bearer worker-test-secret" };
    const discuss = domain.claim()!;
    domain.complete(discuss.execution.id, discuss.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    domain.message(session.id, "local-owner", {
      content: "Tune the environment",
      attachments: [],
      requestId: "edit",
      mode: "build",
    });
    const edit = domain.claim()!;
    const save = (validation: object) =>
      request(
        `/api/worker/executions/${edit.execution.id}/project-definition`,
        "POST",
        {
          leaseToken: edit.execution.leaseToken,
          definition: { ...defaultDefinition(), test: "go test ./..." },
          validation,
        },
        worker,
      );
    const at = "2026-10-16T00:00:00.000Z";
    // Only a passing or flagged definition is saved.
    assert.equal(
      (await save({ status: "failed", step: "test", by: "agent", at })).status,
      400,
    );
    const before = store.cursor();
    assert.equal(
      (
        await save({
          status: "flagged",
          step: "test",
          exitCode: 1,
          reason: "Upstream tests are red",
          by: "agent",
          at,
        })
      ).status,
      200,
    );
    assert.equal(
      store.require("projects", project.id).tuned?.validation?.status,
      "flagged",
    );
    assert.equal(
      store.require("environments", session.id).validation?.status,
      "flagged",
    );
    // The save alone announces the session's changed environment: open views
    // update even if the worker's later report never arrives.
    assert.ok(
      store
        .events(before, 100, session.id)
        .some((e) => e.type === "environment.updated"),
    );
    // Saving it again changes nothing shown, so it announces nothing.
    const resaved = store.cursor();
    assert.equal(
      (
        await save({
          status: "flagged",
          step: "test",
          exitCode: 1,
          reason: "Upstream tests are red",
          by: "agent",
          at,
        })
      ).status,
      200,
    );
    assert.ok(
      !store
        .events(resaved, 100, session.id)
        .some((e) => e.type === "environment.updated"),
    );
    domain.complete(edit.execution.id, edit.execution.leaseToken!, {
      status: "failed",
      output: "The tests need a database I cannot start. Should I add one?",
      error: "Validation still fails after 2 fix rounds: Test command.",
      question: true,
    });
    assert.equal(store.require("sessions", session.id).status, "question");
    domain.message(session.id, "local-owner", {
      content: "Try again",
      attachments: [],
      requestId: "again",
      mode: "build",
    });
    const again = domain.claim()!;
    domain.complete(again.execution.id, again.execution.leaseToken!, {
      status: "failed",
      output: "",
      error: "Provider execution failed",
    });
    assert.equal(store.require("sessions", session.id).status, "blocked");
  } finally {
    store.close();
  }
});

test("an owner's proof holds the session: turns wait, environment changes are refused, and stale or superseded results save nothing", async (t) => {
  const { request, domain, session, project, store, worker, runOperations } =
    setup(t);
  try {
    const first = domain.claim()!;
    domain.complete(first.execution.id, first.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    let proof: Record<string, unknown> = { passed: true };
    let settle!: () => void;
    const operate = worker.operate;
    worker.operate = async (op) => {
      if (op.kind !== "prove") return operate(op);
      await new Promise<void>((done) => (settle = done));
      const definition = op.input.definition as EnvironmentDefinition;
      return {
        status: "succeeded",
        environment: {
          status: "ready",
          services: [],
          definition,
          revision: "c".repeat(40),
        },
        result: { definition, ...proof },
      };
    };
    // The worker claims the proof, which finishes once settled.
    const settled = async () => {
      const run = runOperations();
      settle();
      await run;
    };
    const definition = (test: string) => ({
      ...defaultDefinition(),
      test,
    });
    const save = (test: string, extra: object = {}) =>
      request(`/api/sessions/${session.id}/environment`, "PATCH", {
        definition: definition(test),
        saveProject: true,
        ...extra,
      });
    const environment = () => store.require("environments", session.id);
    const projectDefinition = () =>
      store.require("projects", project.id).definition;

    assert.equal((await save("go test ./...")).status, 202);
    // While it runs, nothing else changes the session's environment...
    assert.equal((await save("false")).status, 409);
    assert.equal((await save("false", { flag: {} })).status, 409);
    assert.equal(
      (await request(`/api/sessions/${session.id}/environment/prepare`, "POST"))
        .status,
      409,
    );
    assert.equal(
      (await request(`/api/sessions/${session.id}/control`, "POST")).status,
      409,
    );
    assert.equal(environment().definition.test, "go test ./...");
    // ...and an editable turn waits for it.
    domain.message(session.id, "local-owner", {
      content: "Change the code",
      attachments: [],
      requestId: "during-proof",
      mode: "build",
    });
    assert.ok(!domain.claim());
    // The owner saves a newer default in project settings meanwhile.
    const newer = { ...projectDefinition(), test: "make check" };
    assert.equal(
      (
        await request(`/api/projects/${project.id}`, "PATCH", {
          definition: newer,
        })
      ).status,
      200,
    );
    await settled();
    // The older proof does not replace the newer default.
    assert.equal(projectDefinition().test, "make check");
    assert.equal(environment().validation?.status, "failed");
    assert.match(
      environment().validation!.output!,
      /project's definition changed while it was being validated/,
    );
    // Once it finished, the waiting turn starts.
    const waiting = domain.claim()!;
    assert.equal(waiting.execution.editable, true);
    domain.complete(waiting.execution.id, waiting.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });

    // A proof the worker reports for another definition, or superseded,
    // certifies nothing and asks no agent to repair it.
    for (const reported of [
      { superseded: true, passed: false },
      { definition: definition("true"), passed: true },
    ]) {
      proof = reported;
      assert.equal((await save("false")).status, 202);
      await settled();
      assert.equal(projectDefinition().test, "make check");
      assert.equal(environment().validation?.status, "failed");
      assert.match(
        environment().validation!.output!,
        /session's definition changed while it was being validated/,
      );
      assert.ok(!domain.claim());
    }

    // A completion whose proof is no longer the session's latest is dropped.
    proof = { passed: true };
    assert.equal((await save("go vet ./...")).status, 202);
    store.put("environments", {
      ...environment(),
      validation: {
        status: "running",
        id: "newer",
        at: new Date().toISOString(),
      },
    });
    await settled();
    assert.equal(projectDefinition().test, "make check");
    assert.equal(environment().validation?.id, "newer");

    // A proof whose worker stopped is not left running: once its lease
    // expires, a new process over the same database reports it interrupted.
    using dir = mkdtempDisposableSync(resolve(tmpdir(), "proof-restart-"));
    const database = resolve(dir.path, "db.sqlite");
    const before = new Store(database);
    const restarted = new Domain(before);
    const restartedSession = restarted.createSession("local-owner", {
      projectId: restarted.createProject("local-owner", "Restart").id,
      prompt: "Discuss",
      requestId: "restart",
    });
    restarted.operations.request(restartedSession, "prove", {
      definition: defaultDefinition(),
      base: "",
    });
    const claimed = before.transaction(() => restarted.operations.claim())!;
    before.put("operations", {
      ...claimed.operation,
      leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    before.close();
    const after = new Store(database);
    new Domain(after).recover();
    const recovered = after.require("environments", restartedSession.id);
    after.close();
    assert.equal(recovered.validation?.status, "failed");
    assert.match(recovered.validation!.output!, /interrupted/);
  } finally {
    store.close();
  }
});

test("under manual control, an owner's proof blocks every manual change until it finishes, and its result reports a changed checkout", async (t) => {
  const {
    request,
    domain,
    session,
    project,
    store,
    gateway,
    worker,
    runOperations,
  } = setup(t);
  try {
    const first = domain.claim()!;
    domain.complete(first.execution.id, first.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    assert.equal(
      (await request(`/api/sessions/${session.id}/control`, "POST")).status,
      200,
    );
    assert.equal(store.require("sessions", session.id).writer, "owner");
    let settle!: () => void;
    let proof: Record<string, unknown> = { passed: true };
    const ops: string[] = [];
    const call = gateway.call.bind(gateway);
    gateway.call = async (op, s, e, input) => {
      ops.push(op);
      return call(op, s, e, input);
    };
    const operate = worker.operate;
    worker.operate = async (op) => {
      if (op.kind !== "prove") return operate(op);
      await new Promise<void>((done) => (settle = done));
      const definition = op.input.definition as EnvironmentDefinition;
      return {
        status: "succeeded",
        environment: { status: "ready", services: [], definition },
        result: { definition, ...proof },
      };
    };
    const save = () =>
      request(`/api/sessions/${session.id}/environment`, "PATCH", {
        definition: { ...defaultDefinition(), test: "go test ./..." },
        saveProject: true,
      });
    assert.equal((await save()).status, 202);
    ops.length = 0;
    const path = `/api/sessions/${session.id}`;
    const refused = [
      await request(`${path}/file`, "PUT", {
        path: "main.go",
        content: "package main",
        version: "v",
      }),
      await request(`${path}/checkpoints`, "POST", { label: "Mine" }),
      await request(`${path}/checkpoints/${"a".repeat(40)}/restore`, "POST"),
      await request(`${path}/control`, "DELETE"),
      await request(`${path}/data/reset`, "POST"),
      await request(`${path}/data/save-default`, "POST"),
    ];
    for (const r of refused) {
      assert.equal(r.status, 409);
      assert.match((await r.json()).error, /being validated/);
    }
    // None of them reached the runtime.
    assert.deepEqual(ops, []);
    // The worker found the checkout changed during the proof: nothing is saved.
    proof = {
      passed: false,
      superseded: true,
      error:
        "The session's code changed while its definition was being validated",
    };
    const run = runOperations();
    settle();
    await run;
    assert.notEqual(
      store.require("projects", project.id).definition.test,
      "go test ./...",
    );
    const validation = store.require("environments", session.id).validation!;
    assert.equal(validation.status, "failed");
    assert.match(validation.output!, /code changed while its definition/);
    // Afterwards manual work continues.
    assert.equal(
      (await request(`${path}/checkpoints`, "POST", { label: "Mine" })).status,
      200,
    );
  } finally {
    store.close();
  }
});

test("an owner's own definition marks the session as tuned; returning to the project's clears it", async (t) => {
  const { request, store, project, session } = setup(t);
  const patch = (definition: object) =>
    request(`/api/sessions/${session.id}/environment`, "PATCH", { definition });
  const own = {
    ...store.require("projects", project.id).definition,
    test: "x",
  };
  assert.equal((await patch(own)).status, 200);
  assert.equal(
    store.require("environments", session.id).localDefinition?.by,
    "owner",
  );
  assert.equal(
    (await patch(store.require("projects", project.id).definition)).status,
    200,
  );
  const environment = store.require("environments", session.id);
  assert.equal(environment.localDefinition, undefined);
  assert.equal(
    environment.definitionBasis,
    definitionHash(store.require("projects", project.id).definition),
  );
});
