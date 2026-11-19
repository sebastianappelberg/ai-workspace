import test from "node:test";
import assert from "node:assert/strict";
import {
  afterFollow,
  changedFields,
  definitionHash,
  followPolicy,
  gitPlan,
  retryable,
  type GitFacts,
  type PolicyInput,
} from "../server/follow-machine.ts";
import { defaultDefinition, type Delivery } from "../shared/types.ts";

const definition = defaultDefinition();
const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  point: "turn",
  execution: { kind: "turn", editable: true },
  session: { readOnly: false, sourceId: "repo" },
  project: {
    sources: [
      { id: "repo", name: "o/r", profile: "git_source", remote: "https://x" },
    ],
    definition,
  },
  environment: {
    definition,
    definitionBasis: definitionHash(definition),
    status: "ready",
  },
  ...over,
});

test("Build turns follow and resolve conflicts; Plan turns, wakes and the read-only lock follow and defer them", () => {
  assert.deepEqual(followPolicy(input()), {
    code: "follow",
    conflicts: "resolve",
  });
  const plan = followPolicy(
    input({ execution: { kind: "turn", editable: false } }),
  );
  assert.equal(plan.code, "follow");
  assert.equal(plan.conflicts, "defer");
  const wake = followPolicy(input({ point: "wake", execution: undefined }));
  assert.deepEqual([wake.code, wake.conflicts], ["follow", "defer"]);
  const locked = followPolicy(
    input({
      session: { readOnly: true, sourceId: "repo" },
      execution: { kind: "turn", editable: false },
    }),
  );
  assert.deepEqual([locked.code, locked.conflicts], ["follow", "defer"]);
});

test("delivery steps, Workspace sessions and sessions without a repository never follow", () => {
  for (const kind of ["review", "repair", "integration"] as const)
    assert.equal(
      followPolicy(input({ execution: { kind, editable: kind !== "review" } }))
        .code,
      "skip",
    );
  assert.equal(
    followPolicy(
      input({ execution: { kind: "turn", editable: true, deliveryId: "d" } }),
    ).code,
    "skip",
  );
  assert.equal(
    followPolicy(
      input({
        execution: { kind: "turn", editable: true, reviewAndFix: true },
      }),
    ).code,
    "skip",
  );
  assert.equal(
    followPolicy(input({ project: { ...input().project, scope: "workspace" } }))
      .code,
    "skip",
  );
  assert.equal(
    followPolicy(input({ session: { readOnly: false } })).code,
    "skip",
  );
  assert.equal(
    followPolicy(input({ session: { readOnly: false, sourceId: "gone" } }))
      .code,
    "skip",
  );
});

test("an open delivery holds the code; a published draft PR holds only Plan turns and wakes", () => {
  const owning: Delivery["status"][] = [
    "integrating",
    "awaiting_input",
    "reviewing",
    "repairing",
    "ready",
  ];
  for (const status of owning)
    for (const mode of ["merge_main", "draft_pr"] as const) {
      const p = followPolicy(input({ delivery: { mode, status } }));
      assert.deepEqual([p.code, p.heldBy], ["hold", "delivery"], status);
    }
  for (const status of ["draft", "checks", "owner_review"] as const) {
    assert.equal(
      followPolicy(input({ delivery: { mode: "draft_pr", status } })).code,
      "follow",
    );
    const p = followPolicy(
      input({
        delivery: { mode: "draft_pr", status },
        execution: { kind: "turn", editable: false },
      }),
    );
    assert.deepEqual([p.code, p.heldBy], ["hold", "draft_pr"]);
    assert.equal(
      followPolicy(
        input({
          point: "wake",
          execution: undefined,
          delivery: { status },
        }),
      ).code,
      "hold",
    );
  }
  assert.equal(
    followPolicy(input({ delivery: { mode: "merge_main", status: "blocked" } }))
      .code,
    "follow",
  );
});

test("an untuned session adopts the project's definition; a tuned one keeps its own and hears what changed", () => {
  const project = { ...definition, setup: "npm ci" };
  const stale = input({
    project: { ...input().project, definition: project },
  });
  assert.deepEqual(followPolicy(stale).adopt, {
    definition: project,
    basis: definitionHash(project),
  });
  const tuned = followPolicy({
    ...stale,
    environment: {
      ...stale.environment,
      localDefinition: { by: "agent", at: "now" },
    },
  });
  assert.equal(tuned.adopt, undefined);
  assert.deepEqual(tuned.projectChanged, ["setup"]);
  // A question never restarts a running application.
  const question = {
    ...stale,
    execution: { kind: "turn" as const, editable: false },
  };
  assert.equal(followPolicy(question).adopt, undefined);
  assert.ok(
    followPolicy({
      ...question,
      environment: { ...question.environment, status: "sleeping" },
    }).adopt,
  );
  assert.equal(
    followPolicy({ ...stale, delivery: { status: "reviewing" } }).adopt,
    undefined,
  );
  assert.equal(definitionHash({ ...definition }), definitionHash(definition));
  assert.deepEqual(changedFields(definition, project), ["setup"]);
});

test("gitPlan covers every combination of facts", () => {
  const f = (over: Partial<GitFacts>): GitFacts => ({
    mainContained: false,
    headIsAncestor: false,
    baseIsAncestor: true,
    ownChanges: true,
    pendingMerge: false,
    conflicts: "resolve",
    ...over,
  });
  assert.equal(
    gitPlan(f({ pendingMerge: true, mainContained: true })),
    "continue",
  );
  assert.equal(gitPlan(f({ mainContained: true })), "none");
  assert.equal(
    gitPlan(f({ ownChanges: false, headIsAncestor: true })),
    "fast-forward",
  );
  assert.equal(gitPlan(f({ ownChanges: false })), "reset");
  assert.equal(
    gitPlan(f({ ownChanges: false, baseIsAncestor: false })),
    "reset",
  );
  assert.equal(gitPlan(f({ baseIsAncestor: false })), "rebase");
  assert.equal(
    gitPlan(f({ baseIsAncestor: false, conflicts: "defer" })),
    "rewritten",
  );
  // Main force-pushed backward: HEAD still contains it, yet it was rewritten.
  const rewound = { mainContained: true, baseIsAncestor: false };
  assert.equal(gitPlan(f({ ...rewound, ownChanges: false })), "reset");
  assert.equal(gitPlan(f(rewound)), "rebase");
  assert.equal(gitPlan(f({ ...rewound, conflicts: "defer" })), "rewritten");
  assert.equal(gitPlan(f({})), "merge");
  assert.equal(gitPlan(f({ conflicts: "defer" })), "probe");
  assert.equal(gitPlan(f({ conflicts: "defer", mergeClean: true })), "merge");
  assert.equal(
    gitPlan(f({ conflicts: "defer", mergeClean: false })),
    "deferred",
  );
});

test("afterFollow records the move, counts failures per main commit and invalidates only moved code", () => {
  const a = "a".repeat(40),
    b = "b".repeat(40);
  const base = { sourceId: "repo", branch: "main", at: "t1" };
  const moved = afterFollow(undefined, {
    ...base,
    status: "current",
    seenRevision: b,
    revision: b,
    moved: { from: a, to: b, commits: 2 },
    reported: true,
  });
  assert.equal(moved.invalidate, true);
  assert.equal(moved.upstream.reportedRevision, b);
  assert.deepEqual(moved.upstream.lastUpdate, {
    from: a,
    to: b,
    commits: 2,
    at: "t1",
  });
  const held = afterFollow(moved.upstream, {
    ...base,
    status: "held",
    heldBy: "draft_pr",
    seenRevision: a,
  });
  assert.equal(held.invalidate, false);
  // A wake doesn't count as telling the agent.
  assert.equal(held.upstream.reportedRevision, b);
  assert.equal(held.upstream.revision, b);
  let upstream = held.upstream;
  for (let i = 1; i <= 3; i++) {
    upstream = afterFollow(upstream, {
      ...base,
      status: "failed",
      seenRevision: a,
      error: "boom",
    }).upstream;
    assert.equal(upstream.failures, i);
  }
  assert.equal(retryable(upstream, a), false);
  assert.equal(retryable(upstream, b), true);
  // Another repository starts over.
  const other = afterFollow(upstream, {
    ...base,
    sourceId: "other",
    status: "current",
  });
  assert.equal(other.upstream.revision, undefined);
});

test("a draft PR's repair step only resolves a conflicted update; other delivery steps still skip", () => {
  const conflicted = {
    definition,
    definitionBasis: definitionHash(definition),
    status: "ready" as const,
    upstream: {
      sourceId: "repo",
      branch: "main",
      status: "conflicted" as const,
      conflictPaths: ["a.txt"],
    },
  };
  const repair = input({
    execution: { kind: "repair", editable: true, deliveryId: "d" },
    delivery: { mode: "draft_pr", status: "repairing" },
    environment: conflicted,
  });
  assert.deepEqual(
    [followPolicy(repair).code, followPolicy(repair).conflicts],
    ["resolve", "resolve"],
  );
  // Nothing pending, a main merge, a review, or the read-only lock: skip.
  for (const over of [
    { environment: { ...conflicted, upstream: undefined } },
    { delivery: { mode: "merge_main" as const, status: "repairing" as const } },
    {
      execution: { kind: "review" as const, editable: false, deliveryId: "d" },
    },
    { session: { readOnly: true, sourceId: "repo" } },
  ])
    assert.equal(followPolicy({ ...repair, ...over }).code, "skip");
});

test("a wake under manual control, a handoff or a publication moves neither code nor definition", () => {
  const other = { ...definition, test: "npm test" };
  for (const writer of ["owner", "handoff", "delivery"] as const) {
    const job = followPolicy(
      input({
        point: "wake",
        execution: undefined,
        session: { readOnly: false, sourceId: "repo", writer },
        environment: { definition, definitionBasis: "", status: "sleeping" },
        project: {
          sources: [
            {
              id: "repo",
              name: "o/r",
              profile: "git_source",
              remote: "https://x",
            },
          ],
          definition: other,
        },
      }),
    );
    assert.equal(job.code, "skip");
    assert.equal(job.adopt, undefined);
  }
});

test("afterFollow keeps the agent's baseline when a reported turn conveyed no revision", () => {
  const previous = afterFollow(undefined, {
    sourceId: "repo",
    branch: "main",
    status: "current",
    seenRevision: "a".repeat(40),
    reported: true,
    at: "2026-01-01T00:00:00.000Z",
  }).upstream;
  const { upstream } = afterFollow(previous, {
    sourceId: "repo",
    branch: "main",
    status: "unreachable",
    reported: true,
    error: "down",
    at: "2026-01-01T00:01:00.000Z",
  });
  assert.equal(upstream.reportedRevision, "a".repeat(40));
});
