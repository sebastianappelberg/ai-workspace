import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { redact } from "../server/domain.ts";
import { finish, setup } from "./domain-fixture.ts";

test("diagnostics redact logs and exclude credentials and worker leases", (t) => {
  const { domain, project } = setup(t);
  const job = domain.claim()!;
  domain.heartbeat(
    job.execution.id,
    job.execution.leaseToken!,
    "Bearer private-secret",
  );
  const d = JSON.stringify(domain.diagnostics(project.id, "local-owner"));
  assert.ok(!d.includes(job.execution.leaseToken!));
  assert.ok(!d.includes("private-secret"));
  assert.ok(d.includes("[redacted]"));
});

test("persistent sessions page recent messages and exclude queued follow-ups from an earlier turn", (t) => {
  const { domain, session } = setup(t);
  for (let n = 0; n < 120; n++)
    domain.message(session.id, "local-owner", {
      content: "Discuss " + n,
      attachments: [],
      requestId: "page-" + n,
    });
  const view = domain.view(session.id, "local-owner");
  assert.equal(view.messages.length, 100);
  assert.equal(view.messageOffset, 21);
  assert.ok(view.messages.at(-1)?.content.endsWith("119"));
  const job = domain.claim()!;
  assert.equal(job.messages.filter((m) => m.role === "user").length, 1);
});

test("JSON credential fields and diagnostic bearer tokens are redacted", async () => {
  const { redact } = await import("../server/domain.ts");
  const value = redact(
    '{"access_token":"opaque-fixture-access", "refreshToken":"opaque-fixture-refresh", "password":"private-password"}',
  );
  assert.ok(!value.includes("opaque-fixture"));
  assert.ok(!value.includes("private-password"));
});

test("preview owner credentials are redacted from environment, JSON and header output", () => {
  const credential = "synthetic-preview-owner";
  const formats = [
    `WORKBENCH_OWNER_TOKEN=${credential}`,
    `export workbench_owner_token = '${credential}'`,
    JSON.stringify({ WORKBENCH_OWNER_TOKEN: credential, port: 5173 }),
    JSON.stringify([`WORKBENCH_OWNER_TOKEN=${credential}`, "PORT=5173"]),
    `X-Workbench-Owner: ${credential}`,
    JSON.stringify({ "x-workbench-owner": credential, port: 5173 }),
  ];
  for (const input of formats) {
    const safe = redact(input);
    assert.ok(!safe.includes(credential));
    assert.ok(safe.includes("[redacted]"));
    assert.equal(redact(safe), safe);
    if (input.startsWith("{") || input.startsWith("["))
      assert.doesNotThrow(() => JSON.parse(safe));
  }
});

test("checkpoint history records each code state once", (t) => {
  const { domain, store, session } = setup(t);
  const start = domain.checkpoint(session, {
    revision: "a".repeat(40),
    label: "Session start",
  });
  const repeated = domain.checkpoint(session, {
    revision: "a".repeat(40),
    label: "Before turn",
  });
  assert.equal(repeated.id, start.id);
  domain.checkpoint(session, {
    revision: "b".repeat(40),
    label: "Add default session model setting",
  });
  domain.checkpoint(session, { revision: "a".repeat(40), label: "Restored" });
  assert.deepEqual(
    store.list("checkpoints", { sessionId: session.id }).map((c) => c.label),
    ["Session start", "Add default session model setting", "Restored"],
  );
});

test("the latest change summary stays visible and versioned behind many newer artifacts", (t) => {
  const { domain, store, session } = setup(t);
  const summary = (content: string) =>
    domain.systemArtifact(session, "summary", {
      kind: "summary",
      name: "Session summary",
      content,
      mime: "text/markdown",
      revision: "a".repeat(40),
    });
  summary("First change");
  for (let i = 0; i < 120; i++)
    domain.systemArtifact(session, "checks", {
      kind: "test",
      name: "Checks",
      content: `Exit code: 0\nrun ${i}`,
      mime: "text/plain",
    });
  assert.equal(
    domain.view(session.id, "local-owner").summary?.content,
    "First change",
  );
  assert.equal(summary("Second change").version, 2);
  assert.equal(
    store.latestArtifact(session.id, "test", "Checks")?.version,
    120,
  );
  const job = domain.claim()!;
  assert.equal(job.summary?.content, "Second change");
  assert.equal(job.summary?.version, 2);
});

test("the view and turns keep the latest version of each named result, however many came after", (t) => {
  const { domain, store, session } = setup(t);
  const add = (
    kind: "plan" | "document" | "test" | "diff",
    name: string,
    content: string,
  ) =>
    domain.artifact(session, {
      kind,
      name,
      content,
      mime: "text/markdown",
      artifactId: store.latestArtifact(session.id, kind, name)?.artifactId,
    });
  const first = add("plan", "Plan", "First plan");
  for (const n of [1, 2]) add("document", "Notes", `Notes ${n}`);
  for (const name of ["photo.png", "photo.png"])
    domain.artifact(session, {
      kind: "attachment",
      name,
      content: "aGVsbG8=",
      mime: "image/png",
    });
  for (let i = 0; i < 120; i++) add("test", `Check ${i}`, "Exit code: 0");
  add("diff", "Current changes", "+ legacy diff");
  const second = add("plan", "Plan", "Second plan");
  const view = domain.view(session.id, "local-owner");
  assert.equal(view.artifacts.length, 100);
  assert.equal(view.artifacts.at(-1)?.id, second.id);
  assert.equal(view.artifacts.filter((a) => a.kind === "plan").length, 1);
  assert.equal(
    view.artifacts.some((a) => a.kind === "diff"),
    false,
  );
  assert.deepEqual(
    view.artifactIndex
      .filter((v) => v.kind === "plan")
      .map((v) => [v.id, v.version]),
    [
      [first.id, 1],
      [second.id, 2],
    ],
  );
  assert.equal(
    view.artifactIndex.some((v) => "content" in v),
    false,
  );
  const latest = store.latestArtifacts(session.id, 500);
  assert.deepEqual(
    latest.filter((a) => a.kind === "document").map((a) => a.content),
    ["Notes 2"],
  );
  assert.equal(latest.filter((a) => a.kind === "attachment").length, 2);
  const job = domain.claim()!;
  assert.equal(job.artifacts.at(-1)?.id, second.id);
});

test("project diagnostics report the newest executions and evidence, not the first ones", (t) => {
  const { domain, store, session, project } = setup(t);
  for (let i = 0; i < 520; i++)
    domain.artifact(session, {
      kind: "log",
      name: `Log ${i}`,
      content: `log ${i}`,
      mime: "text/plain",
    });
  const evidence = domain.diagnostics(project.id, "local-owner").evidence;
  assert.equal(evidence.length, 12);
  assert.equal(evidence.at(-1)?.content, "log 519");
  assert.equal(evidence[0].content, "log 508");
  assert.deepEqual(
    store
      .list("artifacts", { sessionId: session.id, limit: 3, newest: true })
      .map((a) => a.content),
    ["log 519", "log 518", "log 517"],
  );
});

test("startup logs and causal errors redact local owner sign-in links", () => {
  const input =
    "Preview failed. Sign in once with: http://session.localhost:41000/auth/local?key=fixture-private-owner-key\nMore context";
  const safe = redact(input);
  assert.ok(!safe.includes("fixture-private-owner-key"));
  assert.ok(!safe.includes("/auth/local?key="));
  assert.match(safe, /Preview failed/);
  assert.match(safe, /More context/);
});

test("token usage adds up over attempts and appears in diagnostics with title usage", (t) => {
  const { domain, store, session, project } = setup(t);
  try {
    const run = {
      input: 100,
      cacheRead: 900,
      cacheWrite: 50,
      output: 20,
      reasoning: 5,
      calls: 2,
      peakContext: 600,
      opening: { prompt: 500, cacheRead: 0 },
    };
    const context = {
      bytes: 9000,
      promptBytes: 4000,
      resumed: false,
      messages: 1,
      artifacts: 0,
    };
    domain.generatedTitle(session.id, "Options", {
      input: 180,
      cacheRead: 0,
      cacheWrite: 0,
      output: 6,
      reasoning: 0,
    });
    const first = domain.claim()!;
    finish(domain, first, {
      status: "paused",
      error: "Provider limit reached",
      usage: run,
      context,
    });
    domain.resume(session.id, "local-owner");
    const retry = domain.claim()!;
    assert.equal(retry.execution.id, first.execution.id);
    finish(domain, retry, {
      usage: { ...run, peakContext: 800, opening: undefined },
      context: { ...context, resumed: true },
    });
    const e = domain.view(session.id, "local-owner").executions.at(-1)!;
    assert.deepEqual(e.usage, {
      ...run,
      input: 200,
      cacheRead: 1800,
      cacheWrite: 100,
      output: 40,
      reasoning: 10,
      calls: 4,
      peakContext: 800,
    });
    assert.equal(e.context?.resumed, true);
    const usage = domain.sessionDiagnostics(session.id, "local-owner").usage;
    assert.deepEqual(usage, [
      {
        sessionId: session.id,
        executionKind: "turn",
        model: "test-model",
        executions: 1,
        input: 200,
        cacheRead: 1800,
        cacheWrite: 100,
        output: 40,
        reasoning: 10,
        calls: 4,
        peakContext: 800,
        freshConversations: 0,
      },
      {
        sessionId: session.id,
        executionKind: "title",
        input: 180,
        cacheRead: 0,
        cacheWrite: 0,
        output: 6,
        reasoning: 0,
      },
    ]);
    assert.deepEqual(domain.usage(project.id), usage);
  } finally {
    store.close();
  }
});

test("trusted evidence streams survive title changes without absorbing same-title agent artifacts", (t) => {
  const { domain, session, store } = setup(t);
  const content = {
    kind: "test" as const,
    name: "Initial checks",
    content: "Exit code: 1",
    mime: "text/plain",
  };
  const first = domain.systemArtifact(session, "configured-checks", content);
  const agent = domain.artifact(session, content);
  const second = domain.systemArtifact(session, "configured-checks", {
    ...content,
    name: "Renamed checks",
    content: "Exit code: 0",
  });
  assert.equal(second.artifactId, first.artifactId);
  assert.equal(second.version, 2);
  assert.notEqual(agent.artifactId, first.artifactId);
  assert.equal(store.latestArtifacts(session.id).length, 2);
  assert.equal(store.require("artifacts", first.id).content, "Exit code: 1");
  store.close();
});

test("sessionDiagnostics scopes executions, evidence, usage, environment and worker resources to the target session", (t) => {
  const { store, domain, project, session } = setup(t);
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Noisy sibling session",
    requestId: "noisy-sibling",
  });
  domain.reportWorker({
    id: "worker",
    status: "ready",
    resources: {
      checkedAt: new Date().toISOString(),
      host: { cpus: 4, load: [0, 0, 0] },
      sessions: [
        { sessionId: session.id, cpuPercent: 1 },
        { sessionId: other.id, cpuPercent: 99 },
      ],
    },
  });
  // Give the target session one execution (with usage) and one log + screenshot.
  const first = domain.claim()!;
  assert.equal(first.session.id, session.id);
  finish(domain, first, {
    usage: {
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
      reasoning: 0,
    },
  });
  domain.artifact(session, {
    kind: "log",
    name: "Target log",
    content: "target-evidence",
    mime: "text/plain",
  });
  const shot = domain.artifact(session, {
    kind: "screenshot",
    name: "Target shot",
    content: Buffer.from("secret-image-bytes").toString("base64"),
    mime: "image/png",
  });
  // Flood the sibling session with >30 executions and >12 evidence artifacts.
  for (let i = 0; i < 35; i++)
    store.put("executions", {
      ...entity(`other-exec-${i}`),
      projectId: project.id,
      sessionId: other.id,
      messageId: `msg-${i}`,
      harness: "codex",
      model: "gpt",
      status: "succeeded",
      kind: "turn",
      editable: false,
      attempt: 1,
      progress: `other-${i}`,
      usage: {
        input: 100,
        cacheRead: 0,
        cacheWrite: 0,
        output: 50,
        reasoning: 0,
      },
    });
  for (let i = 0; i < 15; i++)
    domain.artifact(other, {
      kind: "log",
      name: `Noisy ${i}`,
      content: `noisy-${i}`,
      mime: "text/plain",
    });

  const diag = domain.sessionDiagnostics(session.id, "local-owner");
  assert.deepEqual(
    diag.sessions.map((s) => s.id),
    [session.id],
  );
  assert.deepEqual(
    diag.environments.map((e) => e.id),
    [session.id],
  );
  assert.deepEqual(
    diag.executions.map((e) => e.sessionId),
    [session.id],
  );
  assert.deepEqual(
    diag.usage.map((u) => u.sessionId),
    [session.id],
  );
  assert.deepEqual(
    diag.evidence.map((e) => e.sessionId),
    [session.id, session.id],
  );
  assert.equal(diag.evidence.find((e) => e.id === shot.id)?.content, "");
  assert.deepEqual(
    (
      diag.worker.resources as { sessions: { sessionId: string }[] }
    ).sessions.map((r) => r.sessionId),
    [session.id],
  );
});
