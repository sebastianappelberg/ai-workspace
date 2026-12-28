import test from "node:test";
import assert from "node:assert/strict";
import {
  afterDelivery,
  afterTurn,
  match,
} from "../server/automation-machine.ts";
import type { Automation, AutomationRun } from "../shared/types.ts";
import type { Signal } from "../shared/signals.ts";

const now = Date.parse("2026-11-14T12:00:00Z");
const automation = (over: Partial<Automation> = {}): Automation => ({
  id: "a",
  createdAt: "",
  updatedAt: "",
  ownerId: "o",
  projectId: "p",
  name: "A",
  enabled: true,
  trigger: { kind: "ops.check_down" },
  action: { prompt: "Look", mode: "build" },
  grant: "build",
  limits: { concurrent: 1, perDay: 2, maxDepth: 1 },
  ...over,
});
const signal = (over: Partial<Signal> = {}) =>
  ({
    kind: "ops.check_down",
    ownerId: "o",
    projectId: "p",
    dedupeKey: "k",
    facts: { resourceId: "c", key: "reachable", checkId: "reachable" },
    ...over,
  }) as Signal;
const run = (
  status: AutomationRun["status"],
  createdAt = "2026-11-14T08:00:00Z",
) => ({ automationId: "a", status, createdAt }) as AutomationRun;
const ctx = {
  defaultModel: {
    harness: "codex" as const,
    model: "test-model",
    effort: "high" as const,
  },
  now,
};

test("quota follows the automation default provider unless the action overrides it", () => {
  const inherited = automation({
    limits: { concurrent: 1, perDay: 2, maxDepth: 1, quotaFloor: 20 },
  });
  const queried: string[] = [];
  const context = {
    ...ctx,
    defaultModel: { ...ctx.defaultModel, harness: "claude" as const },
    quotaLeft: (provider: string) => {
      queried.push(provider);
      return provider === "claude" ? 10 : 80;
    },
  };
  assert.equal(
    match(signal(), [inherited], [], context).skip[0].reason,
    "quota",
  );
  const overridden = {
    ...inherited,
    action: { ...inherited.action, model: ctx.defaultModel },
  };
  assert.equal(match(signal(), [overridden], [], context).start.length, 1);
  assert.deepEqual(queried, ["claude", "codex"]);
});

test("match: who listens, and why a match may not run", () => {
  const cases: [
    string,
    Automation,
    Signal,
    AutomationRun[],
    object,
    string | undefined,
  ][] = [
    ["matches", automation(), signal(), [], {}, "start"],
    ["off", automation({ enabled: false }), signal(), [], {}, undefined],
    ["other owner", automation({ ownerId: "x" }), signal(), [], {}, undefined],
    [
      "other project",
      automation({ projectId: "q" }),
      signal(),
      [],
      {},
      undefined,
    ],
    [
      "other kind",
      automation(),
      signal({ kind: "ops.check_recovered" } as any),
      [],
      {},
      undefined,
    ],
    [
      "filter mismatch",
      automation({
        trigger: { kind: "ops.check_down", filter: { checkId: "tls" } },
      }),
      signal(),
      [],
      {},
      undefined,
    ],
    [
      "filter match",
      automation({
        trigger: { kind: "ops.check_down", filter: { checkId: "reachable" } },
      }),
      signal(),
      [],
      {},
      "start",
    ],
    ["paused", automation(), signal(), [], { paused: true }, "paused"],
    [
      "chain",
      automation(),
      signal({ cause: { runId: "r", depth: 1 } }),
      [],
      {},
      "chain",
    ],
    [
      "deeper allowed",
      automation({ limits: { concurrent: 1, perDay: 2, maxDepth: 2 } }),
      signal({ cause: { runId: "r", depth: 1 } }),
      [],
      {},
      "start",
    ],
    ["busy", automation(), signal(), [run("started")], {}, "busy"],
    [
      "needs owner frees its place",
      automation(),
      signal(),
      [run("needs_owner")],
      {},
      "start",
    ],
    [
      "daily limit",
      automation(),
      signal(),
      [run("succeeded"), run("failed")],
      {},
      "daily limit",
    ],
    [
      "yesterday's runs don't count",
      automation(),
      signal(),
      [
        run("succeeded", "2026-11-13T08:00:00Z"),
        run("failed", "2026-11-13T09:00:00Z"),
      ],
      {},
      "start",
    ],
    [
      "skips don't count",
      automation(),
      signal(),
      [run("skipped"), run("skipped")],
      {},
      "start",
    ],
    [
      "quota floor",
      automation({
        limits: { concurrent: 1, perDay: 2, maxDepth: 1, quotaFloor: 20 },
      }),
      signal(),
      [],
      { quotaLeft: () => 10 },
      "quota",
    ],
    [
      "quota enough",
      automation({
        limits: { concurrent: 1, perDay: 2, maxDepth: 1, quotaFloor: 20 },
      }),
      signal(),
      [],
      { quotaLeft: () => 50 },
      "start",
    ],
    [
      "run now ignores limits",
      automation(),
      signal({ kind: "manual.run", facts: { automationId: "a" } } as any),
      [run("succeeded"), run("failed")],
      {},
      "start",
    ],
    [
      "run now names one automation",
      automation({ id: "b" }),
      signal({ kind: "manual.run", facts: { automationId: "a" } } as any),
      [],
      {},
      undefined,
    ],
    [
      "host update names no project",
      automation({ trigger: { kind: "host.update_failed" } }),
      signal({
        kind: "host.update_failed",
        projectId: undefined,
        facts: { step: "build", revision: "abc1234", message: "" },
      } as any),
      [],
      {},
      "start",
    ],
  ];
  for (const [name, a, s, runs, extra, expected] of cases) {
    const m = match(s, [a], runs, { ...ctx, ...extra });
    const got = m.start.length ? "start" : m.skip[0]?.reason;
    assert.equal(got, expected, name);
  }
  const m = match(
    signal({ cause: { runId: "r", depth: 1 } }),
    [automation({ limits: { concurrent: 1, perDay: 2, maxDepth: 3 } })],
    [],
    ctx,
  );
  assert.equal(m.start[0].depth, 2);
});

test("afterTurn and afterDelivery: what follows a run's turn", () => {
  const fresh = { status: "started" as const };
  const cases: [string, any, any, any, object][] = [
    [
      "build finishes",
      fresh,
      { outcome: "succeeded", status: "idle" },
      "build",
      { kind: "finish", status: "succeeded" },
    ],
    [
      "read finishes",
      fresh,
      { outcome: "succeeded", status: "idle" },
      "read",
      { kind: "finish", status: "succeeded" },
    ],
    [
      "merge asked",
      fresh,
      { outcome: "succeeded", status: "idle" },
      "merge_main",
      { kind: "deliver", mode: "merge_main" },
    ],
    [
      "draft asked",
      fresh,
      { outcome: "succeeded", status: "idle" },
      "draft_pr",
      { kind: "deliver", mode: "draft_pr" },
    ],
    [
      "review asked",
      fresh,
      { outcome: "succeeded", status: "idle" },
      "review_fix",
      { kind: "deliver", mode: "review_fix" },
    ],
    [
      "question",
      fresh,
      { outcome: "succeeded", question: true, status: "question" },
      "merge_main",
      { kind: "finish", status: "needs_owner", reason: "question" },
    ],
    [
      "failure",
      fresh,
      { outcome: "failed", status: "blocked" },
      "merge_main",
      { kind: "finish", status: "needs_owner", reason: "turn failed" },
    ],
    [
      "paused needs its owner",
      fresh,
      { outcome: "paused", status: "paused" },
      "merge_main",
      { kind: "finish", status: "needs_owner", reason: "turn paused" },
    ],
    [
      "more queued waits",
      fresh,
      { outcome: "succeeded", status: "queued" },
      "merge_main",
      { kind: "wait" },
    ],
    [
      "delivery steps wait",
      { status: "started", requested: "merge_main" },
      { outcome: "succeeded", status: "idle" },
      "merge_main",
      { kind: "wait" },
    ],
    [
      "delivery question",
      { status: "started", requested: "merge_main" },
      { outcome: "succeeded", status: "question" },
      "merge_main",
      { kind: "finish", status: "needs_owner", reason: "question" },
    ],
    [
      "review and fix done",
      { status: "started", requested: "review_fix" },
      { outcome: "succeeded", status: "review" },
      "review_fix",
      { kind: "finish", status: "succeeded" },
    ],
    [
      "review and fix with findings left",
      { status: "started", requested: "review_fix" },
      {
        outcome: "succeeded",
        status: "review",
        review: { passed: false, findings: 2 },
      },
      "review_fix",
      {
        kind: "finish",
        status: "needs_owner",
        reason: "review findings remain",
      },
    ],
    [
      "review and fix verified",
      { status: "started", requested: "review_fix" },
      {
        outcome: "succeeded",
        status: "review",
        review: { passed: true, findings: 0 },
      },
      "review_fix",
      { kind: "finish", status: "succeeded" },
    ],
    [
      "finished stays",
      { status: "succeeded" },
      { outcome: "succeeded", status: "idle" },
      "merge_main",
      { kind: "wait" },
    ],
    [
      "owner reply continues",
      { status: "needs_owner" },
      { outcome: "succeeded", status: "idle" },
      "draft_pr",
      { kind: "deliver", mode: "draft_pr" },
    ],
  ];
  for (const [name, r, turn, grant, expected] of cases)
    assert.deepEqual(afterTurn(r, turn, grant), expected, name);
  // A Workspace run delivers through its tools, never its own session.
  assert.deepEqual(
    afterTurn(fresh, { outcome: "succeeded", status: "idle" }, "merge_main", {
      coordinates: true,
    }),
    { kind: "finish", status: "succeeded" },
  );
  // An orchestration run awaiting sub-sessions waits instead of finishing.
  assert.deepEqual(
    afterTurn(fresh, { outcome: "succeeded", status: "idle" }, "merge_main", {
      coordinates: true,
      awaiting: true,
    }),
    { kind: "wait" },
  );
  // A provider limit's pause ends by itself.
  assert.deepEqual(
    afterTurn(fresh, { outcome: "paused", status: "paused" }, "read", {
      resumes: true,
    }),
    { kind: "wait" },
  );
  // Held because the automation was lowered or turned off: it needs the owner.
  assert.deepEqual(
    afterTurn(fresh, { status: "paused" }, "read", { lowered: true }),
    {
      kind: "finish",
      status: "needs_owner",
      reason: "automation changed",
    },
  );
  assert.deepEqual(afterDelivery("delivery.merged"), {
    kind: "finish",
    status: "succeeded",
  });
  assert.deepEqual(afterDelivery("delivery.draft_ready"), {
    kind: "finish",
    status: "succeeded",
  });
  assert.equal(
    (afterDelivery("delivery.blocked") as any).status,
    "needs_owner",
  );
});
