import test from "node:test";
import assert from "node:assert/strict";
import {
  accountSignals,
  batchSignals,
  connectionSignals,
  deliverySignals,
  sessionSignals,
  signals,
} from "../server/signals.ts";
import { Store } from "../server/store.ts";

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
      session({ status: "idle" }),
      ended("succeeded"),
      "turn.finished",
      "Turn finished",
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

test("connections, accounts and batches", () => {
  const c = (checks: any, over: any = {}) => ({
    id: "c",
    ownerId: "o",
    projectId: "p",
    name: "Shop",
    status: "connected",
    checks,
    updatedAt: "t",
    ...over,
  });
  const check = (id: string, state: string) => ({
    [id]: { id, label: id === "reachable" ? "Reachable" : id, state },
  });
  const kinds = (before: any, after: any) =>
    connectionSignals(before, after, view()).map((s) => s.kind);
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

  const account = (status: string) => ({
    id: "a",
    ownerId: "o",
    name: "Cloudflare",
    status,
    updatedAt: "t",
  });
  const v = view({
    connections: [
      c({}, { accountId: "a", ownerId: "o" }),
      c({}, { id: "c2", accountId: "a", ownerId: "o" }),
    ],
  });
  const [signIn] = accountSignals(
    account("connected") as any,
    account("needs_sign_in") as any,
    v,
  );
  assert.equal(signIn.kind, "account.needs_sign_in");
  assert.match(signIn.summary!, /2 sites aren't being watched/);
  assert.equal(
    accountSignals(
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
      connectionId: "c",
      queueTitle: "Duplicates",
      status,
      items: [],
      results: [],
      error: "boom",
    }) as any;
  assert.equal(
    batchSignals(batch("applying"), batch("done"), view())[0].kind,
    "ops.batch_finished",
  );
  assert.match(
    batchSignals(batch("applying"), batch("failed"), view())[0].summary!,
    /didn't run: boom/,
  );
  assert.equal(batchSignals(batch("done"), batch("done"), view()).length, 0);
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
