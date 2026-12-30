import test from "node:test";
import assert from "node:assert/strict";
import {
  approvalSignals,
  batchSignals,
  connectionSignals,
  deliverySignals,
  resourceSignals,
  sessionSignals,
  signals,
} from "../server/signals.ts";
import { Store } from "../server/store.ts";
import { pushFor } from "../server/push.ts";

/** The settled state a derivation reads: a few records, by kind and id. */
function view(records: Record<string, any[]> = {}) {
  const of = (kind: string) => records[kind] ?? [];
  return {
    get: (kind: string, id: string) => of(kind).find((r) => r.id === id),
    all: (kind: string, f: any = {}) =>
      of(kind).filter((r) => Object.entries(f).every(([k, v]) => r[k] === v)),
    list: (kind: string, f: any = {}) =>
      of(kind).filter((r) => !f.sessionId || r.sessionId === f.sessionId),
  } as any;
}
const session = (over: any = {}) => ({
  id: "s",
  ownerId: "o",
  projectId: "p",
  title: "Fix it",
  status: "working",
  updatedAt: "t",
  ...over,
});

test("sessions: one signal per stopped turn, told to the owner only when they're needed", () => {
  const ended = (status: string, question = false) => ({
    executions: [{ id: "e", status, ...(question && { question }) }],
  });
  const cases: [
    string,
    any,
    any,
    any,
    string | undefined,
    string | undefined,
  ][] = [
    [
      "finished",
      session({ activeExecutionId: "e" }),
      session({ status: "idle", typedTurn: "e" }),
      ended("succeeded"),
      "turn.finished",
      "Turn finished",
    ],
    [
      "finished what the owner didn't type",
      session({ activeExecutionId: "e" }),
      session({ status: "idle" }),
      ended("succeeded"),
      "turn.finished",
      undefined,
    ],
    [
      "question",
      session({ activeExecutionId: "e" }),
      session({ status: "question" }),
      ended("succeeded", true),
      "turn.needs_owner",
      "Agent has a question",
    ],
    [
      "failed",
      session({ activeExecutionId: "e" }),
      session({ status: "blocked" }),
      ended("failed"),
      "turn.needs_owner",
      "Turn failed",
    ],
    [
      "paused queued session",
      session({ status: "queued" }),
      session({ status: "paused" }),
      {},
      "turn.needs_owner",
      "Paused: resume when ready",
    ],
    [
      "ended with more queued",
      session({ activeExecutionId: "e" }),
      session({ status: "queued" }),
      ended("succeeded"),
      "turn.finished",
      undefined,
    ],
    [
      "archived",
      session({ activeExecutionId: "e" }),
      session({ status: "idle", archivedAt: "t" }),
      ended("succeeded"),
      "turn.finished",
      undefined,
    ],
    [
      "report turn",
      session({ activeExecutionId: "e" }),
      session({ status: "idle", reportTurn: true }),
      ended("succeeded"),
      "turn.finished",
      undefined,
    ],
    [
      "claimed",
      session({ status: "queued" }),
      session({ activeExecutionId: "e" }),
      ended("running"),
      undefined,
      undefined,
    ],
    [
      "idle edit",
      session({ status: "idle" }),
      session({ status: "idle", title: "x" }),
      {},
      undefined,
      undefined,
    ],
  ];
  for (const [name, before, after, records, kind, summary] of cases) {
    const [s] = sessionSignals(before, after, view(records));
    assert.equal(s?.kind, kind, name);
    assert.equal(s?.summary, summary, name);
  }
  // The cause is the run the ended turn worked for, read from the turn, not
  // from the session it happened in.
  const origin = {
    kind: "automation",
    automationId: "a",
    runId: "r",
    grant: "build",
    depth: 1,
  };
  const causeOf = (sessionOrigin: any, turnOrigin: any) => {
    const after = session({ status: "idle", origin: sessionOrigin });
    const [signal] = sessionSignals(
      session({ activeExecutionId: "e", origin: sessionOrigin }),
      after,
      view({
        sessions: [after],
        executions: [{ id: "e", status: "succeeded", origin: turnOrigin }],
      }),
    );
    return signal.cause;
  };
  assert.deepEqual(causeOf(origin, origin), { runId: "r", depth: 1 });
  // Work a run delegated to the owner's own session is the run's.
  assert.deepEqual(causeOf(undefined, { ...origin, via: { sessionId: "w" } }), {
    runId: "r",
    depth: 1,
  });
  // The owner steering an automation's session is the owner's own work.
  assert.equal(causeOf(origin, undefined), undefined);
  // A turn held before it ran: the session's latest turn is responsible.
  const held = session({ status: "paused" });
  const [stopped] = sessionSignals(
    session({ status: "queued" }),
    held,
    view({
      sessions: [held],
      executions: [{ id: "q", status: "paused", sessionId: "s", origin }],
    }),
  );
  assert.deepEqual(stopped.cause, { runId: "r", depth: 1 });
});

test("deliveries: CI failing after a merge, merges, stops and draft PRs", () => {
  const d = (over: any = {}) => ({
    id: "d",
    sessionId: "s",
    projectId: "p",
    mode: "merge_main",
    status: "reviewing",
    findings: [],
    updatedAt: "t",
    ...over,
  });
  const v = view({ sessions: [session({ status: "idle" })] });
  const ci = (status: string, failures: any[] = []) => ({
    revision: "f".repeat(40),
    status,
    startedAt: "t",
    runs: [],
    failures,
  });
  const failure = {
    workflow: "CI",
    job: "test",
    steps: ["npm test"],
    url: "u",
    annotations: ["boom"],
  };
  const cases: [string, any, any, string | undefined, string | undefined][] = [
    ["merged", d(), d({ status: "merged" }), "delivery.merged", "Merged"],
    [
      "blocked",
      d(),
      d({ status: "blocked" }),
      "delivery.blocked",
      "Merge failed",
    ],
    [
      "blocked with findings",
      d(),
      d({ status: "blocked", findings: ["x"] }),
      "delivery.blocked",
      "Review failed: 1 issue remains",
    ],
    [
      "draft",
      d({ mode: "draft_pr" }),
      d({ mode: "draft_pr", status: "draft" }),
      "delivery.draft_ready",
      "Draft PR ready",
    ],
    ["unchanged", d(), d(), undefined, undefined],
    [
      "ci failed",
      d({ status: "merged", ci: ci("pending") }),
      d({ status: "merged", ci: ci("failed", [failure]) }),
      "ci.failed_after_merge",
      "CI failed after merge: CI / test",
    ],
    [
      "ci timed out without failures",
      d({ status: "merged", ci: ci("pending") }),
      d({ status: "merged", ci: ci("timed_out") }),
      undefined,
      undefined,
    ],
    [
      "ci passed",
      d({ status: "merged", ci: ci("pending") }),
      d({ status: "merged", ci: ci("passed") }),
      undefined,
      undefined,
    ],
  ];
  for (const [name, before, after, kind, summary] of cases) {
    const [s] = deliverySignals(before, after, v);
    assert.equal(s?.kind, kind, name);
    if (summary)
      assert.match(
        s.summary ?? "",
        new RegExp(`^${summary.replace(/[()/]/g, ".")}`),
        name,
      );
  }
  const [failed] = deliverySignals(
    d({ status: "merged", ci: ci("pending") }),
    d({ status: "merged", ci: ci("failed", [failure]) }),
    v,
  );
  // CI output is untrusted, never part of the facts.
  assert.match(failed.untrusted![0].text, /boom/);
  assert.doesNotMatch(JSON.stringify(failed.facts), /boom/);
  // A merge an automation's run asked for, even of the owner's own session
  // through the Workspace, is caused by that run.
  const run = {
    kind: "automation",
    automationId: "a",
    runId: "r",
    grant: "merge_main",
    depth: 1,
    via: { sessionId: "w" },
  };
  const [merged] = deliverySignals(
    d({ origin: run }),
    d({ origin: run, status: "merged" }),
    v,
  );
  assert.deepEqual(merged.cause, { runId: "r", depth: 1 });
  const [own] = deliverySignals(d(), d({ status: "merged" }), v);
  assert.equal(own.cause, undefined);
});

test("resources, connections and batches", () => {
  const c = (checks: any, over: any = {}) => ({
    id: "c",
    ownerId: "o",
    adapter: "ops-app",
    connectionId: "a",
    name: "Shop",
    status: "connected",
    checks,
    updatedAt: "t",
    ...over,
  });
  const link = (projectId: string, resourceId = "c") => ({
    id: `${projectId}:${resourceId}`,
    projectId,
    resourceId,
    createdAt: projectId,
  });
  const linked = view({ projectLinks: [link("p")] });
  const check = (id: string, state: string) => ({
    [id]: { id, label: id === "reachable" ? "Reachable" : id, state },
  });
  const kinds = (before: any, after: any) =>
    resourceSignals(before, after, linked).map((s) => s.kind);
  assert.deepEqual(
    kinds(c(check("reachable", "ok")), c(check("reachable", "down"))),
    ["ops.check_down"],
  );
  assert.deepEqual(
    kinds(c(check("reachable", "down")), c(check("reachable", "ok"))),
    ["ops.check_recovered"],
  );
  assert.deepEqual(
    kinds(c(check("production", "ok")), c(check("production", "down"))),
    ["ops.production_failed"],
  );
  assert.deepEqual(kinds(c({}), c({}, { status: "needs_sign_in" })), [
    "ops.connection_blocked",
  ]);
  assert.deepEqual(
    kinds(c(check("reachable", "ok")), c(check("reachable", "ok"))),
    [],
  );
  assert.deepEqual(
    kinds(
      c(check("reachable", "ok")),
      c(check("reachable", "down"), { status: "paused" }),
    ),
    [],
  );
  // One signal per linked project, each with its own key; none for an
  // unlinked or dismissed resource.
  const shared = resourceSignals(
    c(check("reachable", "ok")) as any,
    c(check("reachable", "down")) as any,
    view({ projectLinks: [link("p"), link("q")] }),
  );
  assert.deepEqual(
    shared.map((s) => s.projectId),
    ["p", "q"],
  );
  assert.equal(new Set(shared.map((s) => s.dedupeKey)).size, 2);
  assert.deepEqual(shared[0].facts, {
    resourceId: "c",
    key: "reachable",
    checkId: "reachable",
    state: "down",
  });
  assert.equal(
    resourceSignals(
      c(check("reachable", "ok")) as any,
      c(check("reachable", "down")) as any,
      view({ projectLinks: [{ ...link("p"), dismissed: true }] }),
    ).length,
    0,
  );

  const account = (status: string) => ({
    id: "a",
    ownerId: "o",
    name: "Cloudflare",
    status,
    updatedAt: "t",
  });
  const v = view({
    resources: [c({}), c({}, { id: "c2" })],
    projectLinks: [link("p"), link("p", "c2")],
  });
  const [signIn] = connectionSignals(
    account("connected") as any,
    account("needs_sign_in") as any,
    v,
  );
  assert.equal(signIn.kind, "account.needs_sign_in");
  assert.match(signIn.summary!, /2 sites aren't being watched/);
  assert.match(signIn.summary!, /Settings → Connections/);
  assert.deepEqual(signIn.facts, { connectionId: "a", watched: 2 });
  assert.equal(
    connectionSignals(
      account("connecting") as any,
      account("needs_sign_in") as any,
      v,
    ).length,
    0,
  );

  const batch = (status: string) =>
    ({
      id: "b",
      ownerId: "o",
      projectId: "p",
      resourceId: "c",
      queueTitle: "Duplicates",
      kind: "queue",
      status,
      items: [],
      results: [],
      error: "boom",
    }) as any;
  const [ended] = batchSignals(batch("applying"), batch("done"), view());
  assert.equal(ended.kind, "approval.finished");
  assert.deepEqual(ended.facts, {
    approvalId: "b",
    provider: "connections",
    kind: "queue",
    resourceId: "c",
    status: "done",
  });
  assert.match(
    batchSignals(batch("applying"), batch("failed"), view())[0].summary!,
    /didn't run: boom/,
  );
  // One that failed after sending something says so, with what each did.
  const stopped = {
    ...batch("failed"),
    items: [{ status: "unknown" }, { status: "pending" }],
  };
  const summary = batchSignals(batch("applying"), stopped, view())[0].summary!;
  assert.match(
    summary,
    /stopped: boom\. 1 unknown: check before retrying, 1 not sent/,
  );
  assert.doesNotMatch(summary, /didn't run/);
  assert.equal(batchSignals(batch("done"), batch("done"), view()).length, 0);

  // An agent's proposal waits for the passkey; the owner's own doesn't ask.
  const proposed = (by: any, kind = "queue") =>
    ({
      ...batch("proposed"),
      kind,
      resourceName: "Agora app",
      items: [
        { itemId: "a", title: "A", action: "merge", status: "pending" },
        { itemId: "b", title: "B", action: "leave", status: "left" },
      ],
      proposedBy: by,
    }) as any;
  const agent = { kind: "workspace", sessionId: "ws", executionId: "e" };
  const [asks] = approvalSignals(undefined, proposed(agent), view());
  assert.equal(asks.kind, "approval.waiting");
  assert.equal(
    asks.summary,
    "A decision on Duplicates in Agora app waits for your passkey.",
  );
  assert.deepEqual(asks.facts, {
    approvalId: "b",
    provider: "connections",
    kind: "queue",
    needs: "passkey",
    resourceId: "c",
  });
  assert.equal(
    approvalSignals(undefined, proposed(agent, "write"), view())[0].summary,
    "A write to Agora app waits for your passkey.",
  );
  assert.equal(
    approvalSignals(undefined, proposed(undefined), view()).length,
    0,
  );
  assert.equal(
    approvalSignals(proposed(agent), proposed(agent), view()).length,
    0,
    "Once, when it's proposed",
  );
  // Its push opens the batch's passkey prompt, and the outcome replaces it.
  const notice = pushFor(
    view({
      approvals: [proposed(agent)],
      projects: [{ id: "p", name: "Agora" }],
    }),
    asks,
  );
  assert.deepEqual(notice, {
    ownerId: "o",
    projectId: "p",
    title: "Agora",
    body: asks.summary,
    tag: "ops:c:batch:b",
    url: "/?project=p&panel=operations",
  });
  // How it ended is a push only when some of it failed; the signal is
  // raised, and says what happened, either way.
  for (const [status, pushed] of [
    ["done", false],
    ["partial", true],
    ["failed", true],
  ] as const) {
    const b = { ...proposed(agent), status } as any;
    const [ended] = batchSignals({ ...b, status: "running" }, b, view());
    assert.equal(ended.kind, "approval.finished");
    assert.ok(ended.summary);
    assert.equal(!!pushFor(view({ approvals: [b] }), ended), pushed, status);
  }
});

test("emit needs a transaction, and a failing subscriber leaves the others and the change alone", () => {
  const store = new Store();
  const bus = signals(store);
  const seen: string[] = [];
  const error = console.error;
  console.error = () => {};
  try {
    bus.subscribe("broken", () => {
      store.put("meta", {
        id: "half",
        createdAt: "",
        updatedAt: "",
        value: "x",
      });
      throw new Error("broken");
    });
    bus.subscribe("fine", (s) => seen.push(s.kind));
    const signal = {
      kind: "manual.run" as const,
      ownerId: "o",
      dedupeKey: "k",
      facts: { automationId: "a" },
    };
    assert.throws(() => bus.emit(signal), /transaction/);
    store.transaction(() => bus.emit(signal));
  } finally {
    console.error = error;
  }
  assert.deepEqual(seen, ["manual.run"]);
  assert.equal(store.get("meta", "half"), undefined);
});

test("a resource two projects link to raises a signal in each and pushes once", () => {
  const store = new Store();
  const at = new Date().toISOString();
  const base = { createdAt: at, updatedAt: at };
  const resource = {
    id: "r",
    ...base,
    ownerId: "o",
    connectionId: "a",
    adapter: "site",
    type: "site",
    name: "shop.example",
    capabilities: ["health"],
    status: "connected",
    checks: { reachable: { id: "reachable", label: "Reachable", state: "ok" } },
  } as any;
  store.put("resources", resource);
  for (const [projectId, createdAt] of [
    ["p", "2026-01-01T00:00:00.000Z"],
    ["q", "2026-01-02T00:00:00.000Z"],
  ])
    store.put("projectLinks", {
      id: `${projectId}:r`,
      createdAt,
      updatedAt: createdAt,
      ownerId: "o",
      projectId,
      resourceId: "r",
      origin: "owner",
    });
  const down = {
    ...resource,
    checks: { reachable: { ...resource.checks.reachable, state: "down" } },
  };
  const raised = resourceSignals(resource, down, store);
  assert.deepEqual(
    raised.map((s) => s.projectId),
    ["p", "q"],
  );
  const notices = raised.flatMap((s) => pushFor(store, s) ?? []);
  assert.equal(notices.length, 1, "One push for the resource");
  assert.equal(notices[0].projectId, "p");
  assert.equal(notices[0].title, "shop.example", "Named for the resource");
  assert.equal(notices[0].body, "Reachable is down on shop.example.");
  // Its recovery is raised for automations, but nobody has to hear it.
  const recovered = resourceSignals(down, resource, store);
  assert.deepEqual(
    recovered.map((s) => [s.kind, s.summary]),
    [
      ["ops.check_recovered", "Reachable recovered on shop.example."],
      ["ops.check_recovered", "Reachable recovered on shop.example."],
    ],
  );
  assert.deepEqual(
    recovered.flatMap((s) => pushFor(store, s) ?? []),
    [],
  );
  store.close();
});

test("sessionSignals: missing or corrupt review artifacts default cleanly to unpassed", () => {
  for (const artifacts of [
    [],
    [
      {
        id: "a",
        sessionId: "s",
        executionId: "e",
        kind: "review",
        content: "not-json",
      },
    ],
    [
      {
        id: "a",
        sessionId: "s",
        executionId: "e",
        kind: "review",
        content: "null",
      },
    ],
  ]) {
    const [signal] = sessionSignals(
      session({ activeExecutionId: "e", status: "working" }) as any,
      session({ status: "idle" }) as any,
      view({
        executions: [{ id: "e", status: "succeeded", kind: "review" }],
        artifacts,
      }),
    );
    assert.equal(signal?.kind, "turn.finished");
    assert.deepEqual(signal?.facts?.review, { passed: false, findings: 0 });
  }
});
