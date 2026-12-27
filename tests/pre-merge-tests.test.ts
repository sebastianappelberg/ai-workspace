// A project's pre-merge tests as deliveries run them: from the domain's
// transitions to the command itself, started, reused and stopped for real.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Domain } from "../server/domain.ts";
import { command } from "../server/execution.ts";
import { Runtime } from "../server/runtime.ts";
import { Store } from "../server/store.ts";
import { startTurn, testBeforeMerge, type TurnDeps } from "../server/turn.ts";
import {
  defaultDefinition,
  type EnvironmentDefinition,
  type Job,
  type Project,
} from "../shared/types.ts";
import { closeAfterTest, configured, model, rated } from "./fixtures.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

const owner = "owner";
const rev = (c: string) => c.repeat(40);
const passing = { review: { passed: true, findings: [], items: [] } };
const failure = "Pre-merge checks failed: slow\nExit code: 1\nnot ok 3";

function setup(
  t: Parameters<typeof closeAfterTest>[0],
  definition: Partial<EnvironmentDefinition> = { testBeforeMerge: "slow" },
  options: Partial<Project> = {},
) {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store);
  configured(store);
  const project = domain.createProject(owner, "Project");
  store.put("projects", {
    ...project,
    ...options,
    definition: { ...project.definition, ...definition },
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: "https://github.com/owner/test",
      },
    ],
  });
  const { id } = domain.createSession(owner, {
    projectId: project.id,
    sourceId: "repo",
    prompt: "Discuss",
    requestId: "initial",
    model: model(),
  });
  /** Runs the next step, which must be of this kind, to the given end. */
  const step = (kind: Job["execution"]["kind"], result: object = {}) => {
    const job = domain.claim()!;
    assert.equal(job?.execution.kind, kind);
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: rev("a"),
      ...(kind === "integration" && { mainRevision: rev("c") }),
      ...result,
    });
    return job;
  };
  step("turn");
  const delivery = () =>
    store.list("deliveries", { sessionId: id, newest: true, limit: 1 })[0];
  const expire = (job: Job) => {
    store.put("executions", {
      ...store.require("executions", job.execution.id),
      leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
    });
    store.transaction(() => domain.recover());
  };
  return { store, domain, id, step, delivery, expire };
}
const passed = { tests: { status: "passed" } };

test("a merge runs the pre-merge tests after its review and publishes only once they pass", (t) => {
  const f = setup(t);
  const d = f.domain.requestMerge(f.id, owner, "merge");
  f.step("integration");
  f.step("review", passing);
  assert.equal(f.delivery().status, "testing");
  assert.throws(() => f.domain.claimDelivery(d.id), /not ready/);
  const job = f.domain.claim()!;
  assert.equal(job.execution.kind, "test");
  // The step only runs a command: it changes no code and keeps the review.
  assert.equal(job.execution.editable, false);
  assert.equal(job.delivery!.reviewedRevision, rev("a"));
  assert.equal(job.follow?.code, "skip");
  f.domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Passed",
    revision: rev("a"),
    tests: { status: "passed" },
  });
  assert.equal(f.delivery().status, "ready");
  assert.equal(f.domain.claim(), null);
  assert.equal(f.domain.claimDelivery(d.id).delivery.id, d.id);

  // A failing review runs nothing: its findings are repaired first.
  const g = setup(t);
  g.domain.requestDelivery(g.id, owner);
  g.step("review", rated({ L1: "a.ts:1: bug" }));
  assert.equal(g.domain.claim()!.execution.kind, "repair");
});

test("a definition without the field delivers as before", (t) => {
  const f = setup(t, {});
  f.domain.requestDelivery(f.id, owner);
  f.step("review", passing);
  assert.equal(f.delivery().status, "ready");
  assert.equal(f.domain.claim(), null);
});

test("a delivery checks once that the preview opens, also without pre-merge tests", (t) => {
  const f = setup(t, { start: "serve" });
  f.domain.requestDelivery(f.id, owner);
  f.step("review", passing);
  assert.equal(f.delivery().status, "testing");
  f.step("test", passed);
  assert.equal(f.delivery().status, "ready");
  // Without a port there is nothing to open.
  const none = setup(t, { start: "serve", ports: [] });
  none.domain.requestDelivery(none.id, owner);
  none.step("review", passing);
  assert.equal(none.delivery().status, "ready");
});

test("the pre-merge step opens the preview after the tests, and tells its failure from the environment's", async () => {
  const definition = {
    ...defaultDefinition(),
    start: "serve",
    testBeforeMerge: "slow",
  };
  const run = async (
    options: {
      tests?: "passed" | "failed" | "skipped";
      failure?: string;
      error?: string;
      changed?: boolean;
    } = {},
  ) => {
    const calls: string[] = [];
    const stop = new AbortController();
    const state = {
      status: "ready",
      definition,
      services: [],
      preview: { status: "ready" },
    };
    const runtime = {
      state: () => state,
      validate: async () => {
        calls.push("tests");
        return {
          status: options.tests ?? "passed",
          code: options.tests === "failed" ? 1 : 0,
          output: "",
          durationMs: 1,
        };
      },
      provePreview: async (_id: string, signal?: AbortSignal) => {
        assert.equal(signal, stop.signal);
        calls.push("start");
        if (options.error) throw new Error(options.error);
        return options.failure;
      },
      holds: async () => !options.changed,
    } as unknown as Runtime;
    const completion = await testBeforeMerge(
      runtime,
      {
        session: { id: "one" },
        delivery: { reviewedRevision: rev("a") },
      } as unknown as Job,
      {
        stopped: () => false,
        signal: stop.signal,
        progress: () => {},
        evidence: async () => {},
      },
    );
    return { calls, tests: completion.tests! };
  };
  const opened = await run();
  assert.deepEqual(opened.calls, ["tests", "start"]);
  assert.equal(opened.tests.status, "passed");
  assert.equal((await run({ tests: "skipped" })).tests.status, "passed");
  // Tests that failed are repaired first.
  assert.deepEqual((await run({ tests: "failed" })).calls, ["tests"]);
  const broken = await run({ failure: "Port in use" });
  assert.equal(broken.tests.status, "failed");
  assert.match(broken.tests.failure!, /preview check failed[\s\S]*Port in use/);
  const changed = await run({ changed: true });
  assert.match(changed.tests.failure!, /files changed/);
  // Docker's failure is no result about the code.
  await assert.rejects(run({ error: "docker went away" }), /went away/);
});

test("a draft PR whose tests fail is repaired, reviewed and tested again before it is published", (t) => {
  const f = setup(t);
  f.domain.requestDelivery(f.id, owner);
  f.step("review", passing);
  f.step("test", { tests: { status: "failed", failure } });
  assert.equal(f.delivery().status, "repairing");
  assert.equal(f.delivery().repairs, 1);
  const repair = f.step("repair", { revision: rev("b") });
  assert.match(
    repair.messages.find((m) => m.id === repair.execution.messageId)!.content,
    /slow\nExit code: 1\nnot ok 3/,
  );
  f.step("review", { ...passing, revision: rev("b") });
  assert.equal(f.delivery().status, "testing");
  f.step("test", { ...passed, revision: rev("b") });
  assert.equal(f.delivery().status, "ready");
  assert.equal(f.delivery().tested?.revision, rev("b"));
});

test("a reused review and a project without review still run the tests, and main moving runs them again", (t) => {
  const reused = setup(t);
  reused.domain.requestReviewFix(reused.id, owner, "review");
  reused.step("review", passing);
  const review = reused.store
    .recent("artifacts", reused.id, 100)
    .find((a) => a.kind === "review")!;
  reused.domain.requestMerge(reused.id, owner, "merge");
  reused.step("integration", { reusedReviewId: review.id });
  assert.equal(reused.delivery().reviewReused, true);
  reused.step("test", passed);
  assert.equal(reused.delivery().status, "ready");

  const f = setup(t, undefined, { reviewBeforeMerge: false });
  const d = f.domain.requestMerge(f.id, owner, "merge");
  f.step("integration");
  f.step("test", { tests: { status: "failed", failure } });
  // The repaired code is tested without a review the project turned off.
  f.step("repair", { revision: rev("b") });
  f.step("test", { ...passed, revision: rev("b") });
  assert.equal(f.delivery().status, "ready");
  // Main moved: the integrated code is another revision.
  f.domain.reintegrateMain(d.id, rev("d"));
  f.step("integration", { revision: rev("e"), mainRevision: rev("d") });
  assert.equal(f.delivery().status, "testing");
  assert.throws(() => f.domain.claimDelivery(d.id), /not ready/);
  // A result for the code before the move publishes nothing.
  f.step("test", { ...passed, revision: rev("b") });
  assert.notEqual(f.delivery().status, "ready");
});

/** A merge whose review passed on one main, integrated again on a newer one that keeps it. */
function carriedMerge(
  t: Parameters<typeof closeAfterTest>[0],
  definition: Partial<EnvironmentDefinition>,
) {
  const f = setup(t, definition);
  const d = f.domain.requestMerge(f.id, owner, "merge");
  f.step("integration");
  f.step("review", passing);
  if (definition.testBeforeMerge) f.step("test", passed);
  const { leaseToken } = f.domain.claimDelivery(d.id);
  f.domain.updateDelivery(d.id, {
    leaseToken,
    status: "integrating",
    mainRevision: rev("d"),
  });
  const review = f.delivery().rounds!.at(-1)!.artifactVersion!;
  /** An integration without an agent, whose worker finds the review carried. */
  const move = (code: string, reusedReviewId = review) =>
    f.step("integration", {
      revision: rev(code),
      mainRevision: rev("d"),
      reusedReviewId,
      reviewCarried: true,
    });
  /** Claims the next step, whose agent starts. */
  const agent = (kind: Job["execution"]["kind"]) => {
    const job = f.domain.claim()!;
    assert.equal(job?.execution.kind, kind);
    f.domain.saveTurn(job.execution.id, job.execution.leaseToken!, {
      context: { messageIds: [], artifactIds: [] },
    });
    return job;
  };
  const end = (job: Job, result: object) =>
    f.domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      ...result,
    });
  const retry = () =>
    f.domain.retryDeliveryReview(f.id, owner, crypto.randomUUID());
  return { ...f, d, review, move, agent, end, retry };
}
/** An agent resolved the conflicts, and its run failed after the merge was committed. */
const resolvedThenFailed = {
  status: "failed",
  error: "Provider crashed",
  revision: rev("b"),
  conflictPaths: [],
};

test("a review carried onto a newer main publishes only once the project's tests pass, without another review", (t) => {
  // The ordinary test command is enough, and needed.
  for (const definition of [{ test: "unit" }, { testBeforeMerge: "slow" }]) {
    const f = carriedMerge(t, definition);
    f.move("e");
    assert.equal(f.delivery().status, "testing");
    assert.deepEqual(f.delivery().reviewCarried, {
      revision: rev("a"),
      mainRevision: rev("c"),
    });
    assert.throws(() => f.domain.claimDelivery(f.d.id), /not ready/);
    const job = f.step("test", { ...passed, revision: rev("e") });
    assert.ok(job.delivery!.reviewCarried);
    assert.equal(f.delivery().status, "ready");
    assert.equal(f.delivery().rounds!.length, 1);
    const { leaseToken } = f.domain.claimDelivery(f.d.id);
    // Main moves again: the same review is kept again.
    f.domain.updateDelivery(f.d.id, {
      leaseToken,
      status: "integrating",
      mainRevision: rev("d"),
    });
    f.move("f");
    assert.equal(f.delivery().status, "testing");
  }
});

test("a review is not carried past an agent that resolved conflicts, whichever execution integrates next", (t) => {
  // The automatic retry.
  const f = carriedMerge(t, { test: "unit" });
  f.end(f.agent("integration"), resolvedThenFailed);
  assert.equal(f.delivery().status, "integrating");
  f.move("e");
  assert.equal(f.delivery().status, "reviewing");
  assert.equal(f.delivery().reviewReused, false);
  assert.equal(f.delivery().reviewCarried, undefined);
  // That review is a new one, which later clean integrations keep.
  f.step("review", { ...passing, revision: rev("e") });
  assert.equal(f.delivery().status, "ready");
  f.domain.reintegrateMain(f.d.id, rev("d"));
  f.move("f", f.delivery().rounds!.at(-1)!.artifactVersion);
  assert.equal(f.delivery().status, "testing");

  // The owner's retry, and a new merge after cancelling the first.
  for (const again of ["retry", "new"]) {
    const g = carriedMerge(t, { test: "unit" });
    g.end(g.agent("integration"), resolvedThenFailed);
    g.step("integration", { status: "failed", error: "GitHub is down" });
    assert.equal(g.delivery().status, "blocked");
    if (again === "retry") g.retry();
    else {
      g.domain.cancelDelivery(g.id, owner, "cancel");
      assert.notEqual(g.domain.requestMerge(g.id, owner, "again").id, g.d.id);
    }
    g.move("e");
    assert.equal(g.delivery().status, "reviewing", again);
  }

  // The integration that ends is no exception.
  const same = carriedMerge(t, { test: "unit" });
  same.end(same.agent("integration"), {
    revision: rev("e"),
    mainRevision: rev("d"),
    reusedReviewId: same.review,
    reviewCarried: true,
  });
  assert.equal(same.delivery().status, "reviewing");
});

test("a review is not carried past a Build turn since, however it ended; a Plan turn doesn't count", (t) => {
  for (const [label, mode, result, kept] of [
    ["failed", "build", { status: "failed", error: "Crashed" }, false],
    ["paused", "build", { status: "paused", error: "Stopped" }, false],
    ["changed nothing", "build", { revision: rev("a") }, false],
    ["many runs ago", "build", { revision: rev("a") }, false],
    ["read only", "plan", { revision: rev("a") }, true],
  ] as const) {
    const f = carriedMerge(t, { test: "unit" });
    f.step("integration", { status: "failed", error: "GitHub is down" });
    f.step("integration", { status: "failed", error: "GitHub is down" });
    f.domain.message(f.id, owner, {
      content: "Look at this",
      attachments: [],
      requestId: "turn",
      mode,
    });
    const job = f.agent("turn");
    f.end(job, result);
    if (label === "many runs ago")
      for (let n = 0; n < 501; n++)
        f.store.put("executions", {
          ...f.store.require("executions", job.execution.id),
          id: `later-${n}`,
          turn: {},
        });
    f.retry();
    f.move("e");
    assert.equal(f.delivery().status, kept ? "testing" : "reviewing", label);
  }
});

test("an agent's start outlives its execution's lease, and counts in the order executions ran", (t) => {
  // The mark survives the lease, the requeue and later saves.
  const f = carriedMerge(t, { test: "unit" });
  const lost = f.agent("integration");
  f.expire(lost);
  assert.equal(f.delivery().status, "blocked");
  f.domain.resume(f.id, owner);
  const again = f.domain.claim()!;
  assert.equal(again.execution.id, lost.execution.id);
  f.domain.saveTurn(again.execution.id, again.execution.leaseToken!, {
    needsOwner: null,
    fixRounds: 1,
  });
  f.end(again, {
    revision: rev("e"),
    mainRevision: rev("d"),
    reusedReviewId: f.review,
    reviewCarried: true,
  });
  assert.equal(f.delivery().status, "reviewing");

  // An integration queued before the review, whose agent starts after it.
  const g = setup(t, { test: "unit" });
  g.domain.requestMerge(g.id, owner, "merge");
  const first = g.domain.claim()!;
  g.expire(first);
  const review = g.store.put("executions", {
    ...g.store.require("executions", first.execution.id),
    id: "review",
    kind: "review",
    editable: false,
    status: "succeeded",
    deliveryId: undefined,
    runOrder: first.execution.runOrder! + 1,
  });
  const artifact = g.store.put("artifacts", {
    ...review,
    id: "artifact",
    artifactId: "artifact",
    version: 1,
    kind: "review",
    name: "Independent review",
    mime: "application/json",
    content: JSON.stringify(passing.review),
    executionId: review.id,
    revision: rev("a"),
    baseRevision: rev("c"),
  } as never);
  const resumed = g.store.require("executions", first.execution.id);
  assert.ok(g.domain.requeue(resumed));
  g.store.put("sessions", {
    ...g.store.require("sessions", g.id),
    status: "queued",
  });
  const late = g.domain.claim()!;
  assert.equal(late.execution.id, first.execution.id);
  g.domain.saveTurn(late.execution.id, late.execution.leaseToken!, {
    context: { messageIds: [], artifactIds: [] },
  });
  g.domain.complete(late.execution.id, late.execution.leaseToken!, {
    output: "",
    ...resolvedThenFailed,
  } as never);
  g.step("integration", {
    revision: rev("e"),
    mainRevision: rev("d"),
    reusedReviewId: artifact.id,
    reviewCarried: true,
  });
  assert.equal(g.delivery().status, "reviewing");
});

test("a review from before executions were ordered is not carried", (t) => {
  const f = carriedMerge(t, { test: "unit" });
  const { executionId } = f.store.require("artifacts", f.review);
  f.store.put("executions", {
    ...f.store.require("executions", executionId!),
    runOrder: undefined,
  });
  f.move("e");
  assert.equal(f.delivery().status, "reviewing");
});

test("a carried review whose tests fail is repaired and reviewed as any change", (t) => {
  const f = carriedMerge(t, { test: "unit" });
  f.move("e");
  f.step("test", {
    revision: rev("e"),
    tests: { status: "failed", failure },
  });
  // The review ended with the failure: no step after it calls it reused.
  const ended = () => {
    assert.equal(f.delivery().reviewReused, false);
    assert.equal(f.delivery().reviewCarried, undefined);
  };
  ended();
  f.step("repair", { status: "failed", error: "Crashed" });
  ended();
  f.step("integration", { revision: rev("e"), mainRevision: rev("d") });
  f.step("repair", { revision: rev("b") });
  ended();
  f.step("review", { ...passing, revision: rev("b") });
  assert.equal(f.delivery().status, "ready");
  assert.equal(f.delivery().rounds!.length, 2);
});

test("a carried review no tests can prove is reviewed again", (t) => {
  const none = carriedMerge(t, {});
  none.move("e");
  assert.equal(none.delivery().reviewReused, false);
  assert.equal(none.delivery().reviewedRevision, undefined);
  none.step("review", { ...passing, revision: rev("e") });
  assert.equal(none.delivery().status, "ready");

  // The project's definition is flagged as failing either command: before the
  // integration, while the tests run, or after they passed.
  for (const step of ["test", "testBeforeMerge"] as const)
    for (const when of ["before", "during", "after"]) {
      const f = carriedMerge(t, { test: "unit", testBeforeMerge: "slow" });
      const flag = () =>
        f.store.put("projects", {
          ...f.store.require("projects", f.delivery().projectId),
          tuned: {
            validation: { status: "flagged", step },
          } as Project["tuned"],
        });
      if (when === "before") flag();
      f.move("e");
      if (when !== "before") {
        assert.equal(f.delivery().status, "testing");
        if (when === "during") flag();
        f.step("test", { ...passed, revision: rev("e") });
      }
      if (when === "after") {
        assert.equal(f.delivery().status, "ready");
        flag();
        assert.throws(() => f.domain.claimDelivery(f.d.id));
      }
      assert.equal(f.delivery().status, "reviewing", `${step} ${when}`);
      assert.equal(f.delivery().reviewCarried, undefined);
    }

  // The definition lost its tests after they passed.
  const changed = carriedMerge(t, { test: "unit" });
  changed.move("e");
  changed.step("test", { ...passed, revision: rev("e") });
  const environment = changed.store.require("environments", changed.id);
  changed.store.put("environments", {
    ...environment,
    definition: { ...environment.definition, test: "" },
  });
  assert.throws(() => changed.domain.claimDelivery(changed.d.id));
  assert.equal(changed.delivery().status, "reviewing");
});

test("a definition that changed after the tests passed is tested before the delivery is published", (t) => {
  const f = setup(t, {});
  const d = f.domain.requestDelivery(f.id, owner);
  f.step("review", passing);
  assert.equal(f.delivery().status, "ready");
  const environment = f.store.require("environments", f.id);
  f.store.put("environments", {
    ...environment,
    definition: { ...environment.definition, testBeforeMerge: "slow" },
  });
  assert.throws(() => f.domain.claimDelivery(d.id), /tests run before/);
  assert.equal(f.store.require("sessions", f.id).writer, null);
  f.step("test", passed);
  assert.ok(f.domain.claimDelivery(d.id).leaseToken);
});

test("tests a stopped worker left run once more by themselves, then wait for the owner's Resume", (t) => {
  const f = setup(t);
  const d = f.domain.requestDelivery(f.id, owner);
  f.step("review", passing);
  const first = f.domain.claim()!;
  f.expire(first);
  assert.equal(f.delivery().status, "testing");
  assert.throws(() => f.domain.claimDelivery(d.id), /not ready/);
  // The worker that lost the lease can't pass them any more.
  assert.throws(
    () =>
      f.domain.complete(first.execution.id, first.execution.leaseToken!, {
        status: "succeeded",
        output: "",
        revision: rev("a"),
        tests: { status: "passed" },
      }),
    /lease/,
  );
  const second = f.domain.claim()!;
  assert.equal(second.execution.id, first.execution.id);
  f.expire(second);
  assert.equal(f.delivery().status, "blocked");
  assert.equal(f.domain.claim(), null);
  f.domain.resume(f.id, owner);
  assert.equal(f.delivery().status, "testing");
  f.step("test", passed);
  assert.equal(f.delivery().status, "ready");
});

test("the owner can stop the tests, and resumes them only on the code that was reviewed", (t) => {
  const f = setup(t);
  f.domain.requestDelivery(f.id, owner);
  f.step("review", passing);
  const stop = () => {
    const job = f.domain.claim()!;
    assert.equal(job.execution.kind, "test");
    f.domain.interrupt(f.id, owner);
    const { id, leaseToken } = job.execution;
    assert.equal(f.domain.heartbeat(id, leaseToken!).interrupt, true);
    f.domain.complete(id, leaseToken!, {
      status: "paused",
      output: "",
      error: "Pre-merge checks were stopped",
    });
    assert.equal(f.delivery().status, "blocked");
    assert.equal(f.delivery().findings.length, 0);
  };
  stop();
  f.domain.resume(f.id, owner);
  stop();
  // The owner's edit ends the review, so nothing is left to resume.
  f.domain.message(f.id, owner, {
    content: "Change it",
    mode: "build",
    attachments: [],
    requestId: "edit",
  });
  f.step("turn", { revision: rev("b") });
  assert.equal(f.delivery().status, "blocked");
  f.domain.resume(f.id, owner);
  assert.equal(f.domain.claim(), null);
});

test("a stop that arrives with the tests' result wins over it", (t) => {
  for (const tests of [
    { status: "passed" },
    { status: "failed", failure },
  ] as const) {
    const f = setup(t);
    const d = f.domain.requestDelivery(f.id, owner);
    f.step("review", passing);
    const { id, leaseToken } = f.domain.claim()!.execution;
    f.domain.interrupt(f.id, owner);
    f.domain.complete(id, leaseToken!, {
      status: "succeeded",
      output: "Proceeding to publish.",
      revision: rev("a"),
      tests,
    });
    assert.equal(f.delivery().status, "blocked");
    assert.equal(f.delivery().repairs, 0);
    assert.equal(f.store.require("executions", id).status, "paused");
    assert.throws(() => f.domain.claimDelivery(d.id), /not ready/);
    f.domain.resume(f.id, owner);
    f.step("test", passed);
    assert.equal(f.delivery().status, "ready");
  }
});

test("a pass doesn't outlive a data reset or a stopped publication", (t) => {
  const f = setup(t, undefined, { reviewBeforeMerge: false });
  const d = f.domain.requestMerge(f.id, owner, "merge");
  f.step("integration");
  f.step("test", passed);
  // Reset between the pass and its publication.
  const environment = f.store.require("environments", f.id);
  f.store.put("environments", {
    ...environment,
    generation: environment.generation + 1,
  });
  assert.throws(() => f.domain.claimDelivery(d.id), /tests run before/);
  f.step("test", passed);
  const { leaseToken } = f.domain.claimDelivery(d.id);
  f.domain.updateDelivery(d.id, {
    leaseToken,
    status: "blocked",
    error: "Push failed",
  });
  // The retry integrates the same revision and asks for the tests again;
  // the worker answers from its result while the setup is the same.
  f.domain.retryDeliveryReview(f.id, owner, "retry");
  f.step("integration");
  assert.equal(f.delivery().status, "testing");
  f.step("test", passed);
  assert.equal(f.delivery().status, "ready");
});

test("an edit queued before the tests ends their delivery's review, and the tests don't run", (t) => {
  const f = setup(t);
  f.domain.requestDelivery(f.id, owner);
  const review = f.domain.claim()!;
  f.domain.message(f.id, owner, {
    content: "Change it",
    mode: "build",
    attachments: [],
    requestId: "edit",
  });
  f.domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "",
    revision: rev("a"),
    ...passing,
  });
  f.step("turn", { revision: rev("b") });
  assert.equal(f.domain.claim(), null);
  assert.equal(f.delivery().status, "blocked");
  assert.match(f.delivery().error!, /Files changed after review/);
  assert.equal(f.store.require("sessions", f.id).status, "idle");
});

/** What runs in a checkout: what a container ending would end, whatever it did. */
const processesIn = (repo: string) =>
  readdirSync("/proc")
    .filter((pid) => /^\d+$/.test(pid))
    .filter((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/cwd`) === repo;
      } catch {
        return false;
      }
    })
    .map(Number);

/** Returns once they are gone, as the end of a container does. */
async function killIn(repo: string) {
  for (let pids; (pids = processesIn(repo)).length; await delay(5))
    for (const pid of pids)
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* It just ended. */
      }
}

type Ran = Awaited<ReturnType<typeof command>>;
/**
 * A runtime whose container is this machine: its test commands really run,
 * and stopping the container ends whatever runs in the checkout. `docker` may
 * answer a call instead, as a failing Docker would.
 */
async function localRuntime(
  root: string,
  testBeforeMerge: string,
  answer: (
    args: string[],
    real: () => Promise<Ran>,
  ) => Ran | Promise<Ran> | undefined = () => undefined,
) {
  const docker = fakeDocker();
  const runs: string[] = [];
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      const real = async () => {
        // Only the Linux process-tree tests leave descendants behind.
        if (
          process.platform === "linux" &&
          args[0] === "stop" &&
          args.at(-1) === r.name("one")
        )
          await killIn(r.repo("one"));
        if (args[0] !== "exec" || !args.includes("validate"))
          return docker.run(cmd, args, options);
        if (!(await r.alive("one")))
          return { code: 1, stdout: "", stderr: "container is not running" };
        runs.push(args[7]);
        return command(args[2], args.slice(3), {
          ...options,
          cwd: r.repo("one"),
        });
      };
      return (cmd === "docker" && (await answer(args, real))) || real();
    },
  );
  const definition = {
    ...defaultDefinition(),
    ports: [],
    setup: "install dependencies",
    test: "true",
    testBeforeMerge,
  };
  const target = fixtureSession("one", definition);
  await r.prepareChecked(target);
  const { revision } = await r.checkpoint("one", "Start");
  /** How often Docker was asked for something. */
  const asked = (...words: string[]) =>
    docker.calls.filter((c) => words.every((w) => c.includes(w))).length;
  return { r, runs, definition, revision, target, asked };
}

test("a pass is reused for the same code only, never between the two commands", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-pre-merge-"));
  const { r, runs, definition, revision, target } = await localRuntime(
    dir.path,
    "echo slow",
  );
  // Any run but a pass left the environment asleep.
  const slow = async (at = revision) => {
    await r.prepareChecked(target);
    return r.validate("one", { run: "testBeforeMerge", revision: at });
  };
  assert.equal((await r.validate("one")).cached, undefined);
  const first = await slow();
  assert.deepEqual([first.status, first.cached], ["passed", undefined]);
  assert.equal((await slow()).cached, true);
  assert.equal((await r.validate("one")).cached, true);
  assert.deepEqual(runs, ["true", "echo slow"]);
  // Changing one command leaves the other's pass standing.
  await r.configure("one", { ...definition, testBeforeMerge: "echo other" });
  assert.equal((await r.validate("one")).cached, true);
  assert.equal((await slow()).cached, undefined);
  await r.configure("one", { ...definition, testBeforeMerge: "exit 3" });
  assert.deepEqual([(await slow()).status, (await slow()).code], ["failed", 3]);
  // Files that are not the reviewed revision's are never tested as it.
  writeFileSync(resolve(r.repo("one"), "a.txt"), "edit");
  const ran = runs.length;
  assert.equal((await slow()).status, "superseded");
  assert.equal(runs.length, ran);
  // Nor does a run that changes them pass, however often it is asked.
  await r.configure("one", {
    ...definition,
    testBeforeMerge: "echo change >>b",
  });
  for (const label of ["one", "two"]) {
    const { revision: at } = await r.checkpoint("one", label);
    const run = await slow(at);
    assert.equal(run.status, "failed");
    assert.match(run.output, /left tracked or unignored files changed/);
  }
});

// A child in a session and with an environment of its own, which only the end
// of its container reaches. It leaves the output alone, so that nothing waits
// for it to end by itself.
const escaping = (pids: string) =>
  `env -i setsid sleep 60 >/dev/null 2>&1 & echo $! >>'${pids}'; wait`;
test("the test command run before a merge must prove its pass, and otherwise ends the containers", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-pre-merge-"));
  const { r, runs, definition, revision, target } = await localRuntime(
    dir.path,
    "echo slow",
  );
  const strict = async (at = revision) => {
    await r.prepareChecked(target);
    return r.validate("one", { run: "test", beforeMerge: true, revision: at });
  };
  assert.equal((await strict()).status, "passed");
  assert.equal(r.state("one")?.status, "ready");
  // Its pass is the test command's own, as after a turn.
  assert.equal((await r.validate("one")).cached, true);
  assert.deepEqual(runs, ["true"]);
  // A pass after a turn proves less: that run may have changed the files.
  const edits = { ...definition, test: "echo change >>b" };
  await r.configure("one", edits);
  assert.equal((await r.validate("one")).status, "passed");
  rmSync(resolve(r.repo("one"), "b"));
  assert.equal((await r.validate("one")).cached, true);
  const edited = await strict();
  assert.equal(edited.status, "failed");
  assert.match(edited.output, /left tracked or unignored files changed/);
  rmSync(resolve(r.repo("one"), "b"));
  await r.configure("one", { ...definition, test: "exit 3" });
  assert.equal((await strict()).status, "failed");
  assert.equal(r.state("one")?.status, "sleeping");
  writeFileSync(resolve(r.repo("one"), "a.txt"), "edit");
  assert.equal((await strict()).status, "superseded");
});

const linux = { skip: process.platform !== "linux" && "needs /proc" };

test(
  "a stop, a worker restart and a timeout end everything the tests started, with their container",
  linux,
  async () => {
    using dir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-pre-merge-"),
    );
    const pids = resolve(dir.path, "pids");
    const { r, revision, target, asked } = await localRuntime(
      dir.path,
      escaping(pids),
    );
    const stops = () => asked("stop", r.name("one"));
    const started = async (n: number) => {
      const read = () =>
        existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n") : [];
      while (read().length < n) await delay(20);
      return Number(read()[n - 1]);
    };
    const running = (pid: number) => processesIn(r.repo("one")).includes(pid);
    const options = { run: "testBeforeMerge", revision } as const;
    const orphaned = assert.rejects(
      r.validate("one", options),
      /without a result/,
    );
    const orphan = await started(1);
    // Another worker takes the session over: nothing runs beside the tests.
    const next = new Runtime(r.config, r.run);
    await assert.rejects(next.validate("one", options), /may still run/);
    await assert.rejects(next.exec("one", "true"), /may still run/);
    assert.equal(running(orphan), true);
    // Manual control doesn't settle for the running container either.
    assert.equal((await next.prepareManual(target)).state.status, "ready");
    assert.equal(running(orphan), false);
    await orphaned;
    // The first worker leaves the environment the second one woke alone.
    assert.equal(stops(), 1);
    assert.equal(next.state("one")?.status, "ready");
    assert.equal(asked("exec", "install dependencies"), 1);

    const stop = new AbortController();
    const run = assert.rejects(
      next.validate("one", { ...options, signal: stop.signal }),
      /were stopped/,
    );
    const child = await started(2);
    assert.equal(running(child), true);
    stop.abort();
    await run;
    assert.equal(running(child), false);
    assert.equal(next.state("one")?.status, "sleeping");
    assert.equal((await next.prepareChecked(target)).error, undefined);
    assert.equal(asked("exec", "install dependencies"), 1);
    // One stopped while it waited to start never starts.
    const early = await next.validate("one", {
      ...options,
      signal: stop.signal,
    });
    assert.equal(early.status, "superseded");
    assert.equal(stops(), 2);

    const late = await next.validate("one", { ...options, timeoutMs: 1000 });
    assert.equal(late.status, "timed_out");
    assert.equal(stops(), 3);
    assert.equal(running(await started(3)), false);
    assert.equal(next.testsMayRun("one"), false);
    assert.equal(next.state("one")?.status, "sleeping");
  },
);

/** Runs the worker's step on the session, as a claimed execution of a delivery. */
function drive(
  r: Runtime,
  revision: string,
  app: (name: string, body: any) => Promise<unknown>,
  { id, leaseToken }: Pick<Job["execution"], "id" | "leaseToken">,
  stopping = () => false,
) {
  const fixture = fixtureSession("one", r.state("one")!.definition);
  const job = {
    ...fixture,
    session: { ...fixture.session, writer: "agent" },
    execution: {
      id,
      kind: "test",
      harness: "codex",
      model: "fixture",
      editable: false,
      leaseToken,
      createdAt: new Date().toISOString(),
      attempt: 1,
    },
    delivery: { reviewedRevision: revision },
    artifacts: [],
    messages: [],
  } as unknown as Job;
  const deps = {
    config: r.config,
    runtime: r,
    app,
    stopping,
    publishPreview: async () => {},
    refreshQuota: () => undefined,
    access: async () => undefined,
  } as unknown as TurnDeps;
  return startTurn(deps, job, new Map());
}

// Every way a run can end. The worker's step, the runtime and the delivery run
// for real; only Docker is this machine. `child` is what the command started
// detached with a clean environment, in the container the run used.
const child = (then: string) => (pids: string) =>
  `env -i setsid sleep 60 >/dev/null 2>&1 & echo $! >>'${pids}'; ${then}`;
interface Ending {
  name: string;
  command: (pids: string) => string;
  timeoutMs?: number;
  before?: (r: Runtime) => unknown;
  /** The definition the run is asked for, when not the session's. */
  definition?: EnvironmentDefinition;
  /** What Docker reports instead; `mark` starts the completion line. */
  docker?: (
    real: () => Promise<Ran>,
    begun: () => Promise<unknown>,
    mark: string,
  ) => Promise<Ran>;
  /** Happens once the child runs. */
  during?: (x: Endings) => unknown;
  /** Happens once the output is reported, before the step completes. */
  late?: (x: Endings) => unknown;
  child: "ended" | "remains" | "never started";
  cached: boolean;
  delivery: "ready" | "repairing" | "testing" | "reviewing" | "blocked";
  error?: RegExp;
}
interface Endings {
  f: ReturnType<typeof setup>;
  job: Job;
  turn: ReturnType<typeof startTurn>;
  r: Runtime;
}
const lost = (code: number, stderr = "Error response from daemon") => ({
  code,
  stdout: "",
  stderr,
});
const ended = { child: "ended", cached: false } as const;
const endings: Ending[] = [
  {
    name: "pass",
    command: child("exit 0"),
    child: "remains",
    cached: true,
    delivery: "ready",
  },
  {
    name: "failure",
    command: child("exit 3"),
    ...ended,
    delivery: "repairing",
  },
  {
    name: "pass that changed files",
    command: child("date +%N >changed"),
    ...ended,
    delivery: "repairing",
  },
  {
    name: "exit 137, container alive",
    command: child("kill -9 $$"),
    ...ended,
    delivery: "testing",
  },
  {
    name: "container killed",
    command: child("wait"),
    during: ({ r }) => killIn(r.repo("one")),
    ...ended,
    delivery: "testing",
  },
  {
    name: "timeout inside the container",
    command: child("wait"),
    timeoutMs: 1000,
    ...ended,
    delivery: "repairing",
  },
  {
    name: "timeout outside the container",
    command: child("wait"),
    docker: async (real, begun) => {
      void real();
      await begun();
      return { ...lost(1, ""), timedOut: true };
    },
    ...ended,
    delivery: "repairing",
  },
  {
    name: "Docker failure before the start",
    command: child("wait"),
    docker: async () => lost(1),
    child: "never started",
    cached: false,
    delivery: "testing",
  },
  {
    name: "Docker can't be started",
    command: child("wait"),
    docker: () => Promise.reject(new Error("spawn docker ENOENT")),
    child: "never started",
    cached: false,
    delivery: "testing",
  },
  {
    name: "Docker failure after the start",
    command: child("wait"),
    docker: async (real, begun) => {
      void real();
      await begun();
      return lost(1);
    },
    ...ended,
    delivery: "testing",
  },
  {
    name: "missing completion line, exit 0",
    command: child("exit 0"),
    docker: async (real) => ({ ...(await real()), stderr: "" }),
    ...ended,
    delivery: "testing",
  },
  {
    name: "cut completion line, exit 0",
    command: child("exit 0"),
    docker: async (real) => {
      const ran = await real();
      return { ...ran, stderr: ran.stderr.replace(/\d+\n$/, "") };
    },
    ...ended,
    delivery: "testing",
  },
  {
    name: "completion line that Docker's exit code contradicts",
    command: child("exit 0"),
    docker: async (real) => ({ ...(await real()), code: 1 }),
    ...ended,
    delivery: "testing",
  },
  {
    name: "owner stop",
    command: child("wait"),
    during: ({ f, turn }) => {
      f.domain.interrupt(f.id, owner);
      return turn.interrupt();
    },
    ...ended,
    delivery: "blocked",
    error: /were stopped/,
  },
  {
    name: "owner stop after the result",
    command: child("exit 0"),
    late: ({ f }) => f.domain.interrupt(f.id, owner),
    child: "remains",
    cached: true,
    delivery: "blocked",
    error: /were stopped/,
  },
  {
    name: "worker restart",
    command: child("wait"),
    // Nothing of the old worker acts any more; the next one prepares.
    during: async ({ f, job, r }) => {
      f.expire(job);
      const next = new Runtime(r.config, r.run);
      assert.equal(next.testsMayRun("one"), true);
      await next.prepareChecked(
        fixtureSession("one", next.state("one")!.definition),
      );
    },
    ...ended,
    delivery: "testing",
  },
  {
    name: "pass reported after another worker took over",
    command: child("wait"),
    docker: async (real, _begun, mark) => {
      await real();
      return lost(0, `\n${mark}0\n`);
    },
    during: async ({ f, job, r }) => {
      f.expire(job);
      await new Runtime(r.config, r.run).prepareChecked(
        fixtureSession("one", r.state("one")!.definition),
      );
    },
    ...ended,
    delivery: "testing",
  },
  {
    name: "lost lease",
    command: child("wait"),
    during: ({ f, job }) => f.expire(job),
    ...ended,
    delivery: "testing",
  },
  {
    name: "superseded files",
    command: child("exit 0"),
    before: (r) => writeFileSync(resolve(r.repo("one"), "edit"), "edit"),
    child: "never started",
    cached: false,
    // Nothing was tested, so the files are reviewed again first.
    delivery: "reviewing",
  },
  {
    name: "superseded definition",
    command: child("exit 0"),
    definition: { ...defaultDefinition(), testBeforeMerge: "other" },
    child: "never started",
    cached: false,
    // Nothing was tested, so the files are reviewed again first.
    delivery: "reviewing",
  },
];

test(
  "only a pass leaves what the tests started running, however else they end",
  linux,
  async (t) => {
    for (const x of endings)
      await t.test(x.name, async (t) => {
        using dir = mkdtempDisposableSync(
          resolve(tmpdir(), "workbench-pre-merge-"),
        );
        const pids = resolve(dir.path, "pids");
        const begun = async () => {
          while (
            !existsSync(pids) ||
            !readFileSync(pids, "utf8").endsWith("\n")
          )
            await delay(10);
        };
        const { r, revision, asked } = await localRuntime(
          dir.path,
          x.command(pids),
          (args, real) =>
            args[0] === "exec" && args.includes("validate")
              ? x.docker?.(real, begun, args.at(-1)!)
              : undefined,
        );
        x.before?.(r);
        const validate = r.validate.bind(r);
        r.validate = (id, options) =>
          validate(id, {
            ...options,
            ...(x.timeoutMs && { timeoutMs: x.timeoutMs }),
            ...(x.definition && { definition: x.definition }),
          });
        const f = setup(t);
        f.domain.requestDelivery(f.id, owner);
        f.step("review", passing);
        const claimed = f.domain.claim()!;
        const { id, leaseToken } = claimed.execution;
        const app = async (name: string, body: any) => {
          if (name === "heartbeat") return f.domain.heartbeat(id, leaseToken!);
          if (name === "complete")
            f.domain.complete(id, leaseToken!, {
              ...body,
              revision: body.revision && rev("a"),
            });
          if (body.systemArtifact) x.late?.(run);
          return {};
        };
        const turn = drive(r, revision, app, claimed.execution);
        const run: Endings = { f, job: claimed, turn, r };
        if (x.during) {
          await begun();
          await x.during(run);
        }
        await turn.promise;

        const ran = existsSync(pids);
        assert.equal(ran, x.child !== "never started");
        if (ran) {
          const pid = Number(readFileSync(pids, "utf8"));
          const alive = processesIn(r.repo("one")).includes(pid);
          assert.equal(alive, x.child === "remains");
          if (alive) process.kill(pid, "SIGKILL");
        }
        // Whatever a run may have left ends with its container, once, and the
        // environment is back for what follows; nothing is left on record.
        const superseded = x.name.startsWith("superseded");
        assert.equal(
          asked("stop", r.name("one")),
          superseded || x.child === "remains" ? 0 : 1,
        );
        assert.equal(r.testsMayRun("one"), false);
        assert.equal(r.state("one")?.status, "ready");
        assert.equal(
          existsSync(
            resolve(r.directory("one"), "validation-before-merge.json"),
          ),
          x.cached,
        );
        const d = f.delivery();
        assert.equal(d.status, x.delivery);
        assert.equal(d.repairs, x.delivery === "repairing" ? 1 : 0);
        if (x.error) assert.match(d.error!, x.error);
      });
  },
);

test("a Docker failure is no result, and nothing starts until the container is known to have ended", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-pre-merge-"));
  const failing = new Map<string, { code: number; stderr: string }>();
  const { r, runs, definition, revision, target } = await localRuntime(
    dir.path,
    "echo broken >&2; exit 1",
    (args) => {
      const found = failing.get(args.includes("validate") ? "run" : args[0]);
      return found && { stdout: "", ...found };
    },
  );
  const options = { run: "testBeforeMerge", revision } as const;
  // The command's own failure is a result.
  const own = await r.validate("one", options);
  assert.deepEqual([own.status, own.code], ["failed", 1]);
  assert.match(own.output, /broken/);
  assert.doesNotMatch(own.output, /workbench-ended/);
  await r.prepareChecked(target);
  // The same exit code from Docker is not, though the container runs on. Nor
  // is an exit code of 0 a pass.
  for (const code of [1, 0]) {
    failing.set("run", { code, stderr: "Error response from daemon: brief" });
    await assert.rejects(
      r.validate("one", options),
      new RegExp(`without a result \\(exit code ${code}\\)[\\s\\S]*brief`),
    );
    assert.equal(r.state("one")?.status, "sleeping");
    failing.clear();
    await r.prepareChecked(target);
  }
  // A container that may still run holds everything back, whether Docker
  // can't stop it or can't tell.
  await r.configure("one", { ...definition, testBeforeMerge: "echo ok" });
  await r.prepareChecked(target);
  const ran = runs.length;
  for (const broken of ["stop", "inspect"]) {
    failing.set("run", { code: 1, stderr: "" });
    failing.set(broken, { code: 1, stderr: "Cannot connect to Docker" });
    await assert.rejects(r.validate("one", options), /Could not confirm/);
    failing.delete("run");
    const refused = await r.prepareChecked(target);
    assert.match(refused.error!, /Could not confirm/);
    assert.equal(refused.state.status, "failed");
    await assert.rejects(r.prepareManual(target), /Could not confirm/);
    await assert.rejects(r.validate("one", options), /may still run/);
    assert.equal(runs.length, ran);
    failing.clear();
    assert.equal((await r.prepareChecked(target)).state.status, "ready");
  }
  assert.equal((await r.validate("one", options)).status, "passed");
});

test("the step keeps the output as evidence and blames the code only for a result of its own", async () => {
  const job = {
    session: { id: "one" },
    delivery: { reviewedRevision: rev("a") },
  } as unknown as Job;
  const run = async (
    result: object,
    { stopped = false }: { stopped?: boolean } = {},
  ) => {
    const evidence: any[] = [];
    const completion = await testBeforeMerge(
      {
        validate: async () => ({
          status: "passed",
          code: 0,
          output: "output",
          durationMs: 1000,
          ...result,
        }),
        state: () =>
          ({
            definition: { ...defaultDefinition(), testBeforeMerge: "slow" },
          }) as never,
        provePreview: () => assert.fail("There is no preview to open"),
        holds: async () => true,
      },
      job,
      {
        stopped: () => stopped,
        progress: () => {},
        evidence: async (b) => evidence.push(b.systemArtifact),
      },
    ).catch((error: Error) => error);
    return { completion, evidence };
  };
  const ok = await run({ cached: true });
  assert.ok(!(ok.completion instanceof Error));
  assert.equal(ok.completion.tests?.status, "passed");
  assert.equal(ok.completion.revision, rev("a"));
  assert.equal(ok.evidence[0].kind, "test");
  assert.equal(ok.evidence[0].name, "Pre-merge tests: slow");
  assert.match(ok.evidence[0].content, /reused passing result\)\noutput/);
  for (const result of [
    { status: "failed", code: 1 },
    { status: "timed_out", code: 124 },
  ]) {
    const { completion } = await run(result);
    assert.ok(!(completion instanceof Error));
    assert.equal(completion.status, "succeeded");
    assert.equal(completion.tests?.status, "failed");
    assert.match(completion.tests!.failure!, /slow\nExit code: \d+.*\noutput/);
  }
  const killed = await run({ status: "killed", code: 137 });
  assert.match(String(killed.completion), /out of memory/);
  assert.equal(killed.evidence.length, 1);
  const stopped = await run({ status: "failed", code: 143 }, { stopped: true });
  assert.match(String(stopped.completion), /were stopped/);
  assert.equal(stopped.evidence.length, 0);
});

test("a carried review runs the test command and then the pre-merge tests, stopping at the first that fails", async () => {
  const run = async (
    ends: Record<string, string>,
    reviewCarried: object | undefined = {},
  ) => {
    const ran: string[] = [];
    const completion = await testBeforeMerge(
      {
        validate: async (_id, options) => {
          assert.equal(options?.beforeMerge, true);
          assert.equal(options?.revision, rev("a"));
          ran.push(options!.run!);
          return {
            status: (ends[options!.run!] ?? "passed") as "passed",
            code: 0,
            output: "",
            durationMs: 1000,
          };
        },
        state: () =>
          ({
            definition: {
              start: "",
              ports: [],
              test: "unit",
              testBeforeMerge: "slow",
            },
          }) as never,
        provePreview: () => assert.fail("There is no preview to open"),
        holds: async () => true,
      },
      {
        session: { id: "one" },
        delivery: { reviewedRevision: rev("a"), reviewCarried },
      } as unknown as Job,
      {
        stopped: () => false,
        progress: () => {},
        evidence: async () => undefined,
      },
    ).catch((error: Error) => error);
    return {
      ran,
      status:
        completion instanceof Error
          ? completion.message
          : completion.tests?.status,
    };
  };
  const both = ["test", "testBeforeMerge"];
  assert.deepEqual(await run({}), { ran: both, status: "passed" });
  assert.deepEqual(await run({ test: "failed" }), {
    ran: ["test"],
    status: "failed",
  });
  assert.deepEqual(await run({ testBeforeMerge: "failed" }), {
    ran: both,
    status: "failed",
  });
  assert.deepEqual(await run({ test: "skipped" }), {
    ran: both,
    status: "passed",
  });
  // Nothing ran, so nothing shows that the review still holds.
  assert.match(
    (await run({ test: "skipped", testBeforeMerge: "skipped" })).status!,
    /declares no tests/,
  );
  assert.deepEqual((await run({}, null as never)).ran, ["testBeforeMerge"]);
});

test(
  "the worker runs the step without an agent: it reports a pass, pauses when stopped, and leaves the step to its lease on shutdown",
  { skip: process.platform !== "linux" && "needs /proc" },
  async () => {
    using dir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-pre-merge-"),
    );
    const mark = resolve(dir.path, "started");
    const { r, definition, revision, target } = await localRuntime(
      dir.path,
      "echo quick",
    );
    const step = async (
      end?: (turn: ReturnType<typeof startTurn>, stop: () => void) => unknown,
    ) => {
      const calls: { name: string; body: any }[] = [];
      let stopping = false;
      const turn = drive(
        r,
        revision,
        async (name, body) => {
          calls.push({ name, body });
          return name === "previewStop" ? { stop: true } : {};
        },
        { id: "tests", leaseToken: "lease" },
        () => stopping,
      );
      if (end) {
        while (!existsSync(mark)) await delay(20);
        await end(turn, () => (stopping = true));
      }
      await turn.promise;
      return {
        completed: calls.find((c) => c.name === "complete")?.body,
        asked: calls.find((c) => c.name === "previewStop")?.body,
        artifact: calls.find((c) => c.body?.systemArtifact)?.body
          .systemArtifact,
        environments: calls.flatMap((c) => c.body?.environment?.status ?? []),
      };
    };
    // The application decides about stopping the preview, for this step.
    const { stopUnusedPreview } = r;
    let permitted: boolean | undefined;
    r.stopUnusedPreview = async (_id, permit) =>
      void (permitted = await permit({ generation: 1, attempt: "a" }));
    const quick = await step();
    r.stopUnusedPreview = stopUnusedPreview;
    assert.equal(permitted, true);
    assert.deepEqual(quick.asked, {
      generation: 1,
      attempt: "a",
      work: { id: "tests", leaseToken: "lease" },
    });
    assert.equal(quick.completed.status, "succeeded");
    assert.deepEqual(quick.completed.tests, { status: "passed" });
    assert.equal(quick.completed.revision, revision);
    assert.match(quick.artifact.content, /Exit code: 0\nquick/);

    await r.configure("one", {
      ...definition,
      testBeforeMerge: `touch '${mark}'; sleep 60`,
    });
    const stopped = await step((turn) => turn.interrupt());
    assert.equal(stopped.completed.status, "paused");
    assert.equal(stopped.completed.tests, undefined);
    assert.equal(stopped.artifact, undefined);
    // The preview comes back by itself, before the step ends.
    assert.deepEqual(stopped.environments.slice(-2), ["sleeping", "ready"]);
    assert.equal(r.state("one")?.status, "ready");
    rmSync(mark);
    // Manual control prepares the environment itself.
    const handoff = await step((turn) => turn.interrupt({ prepares: true }));
    assert.equal(handoff.completed.status, "paused");
    assert.equal(r.state("one")?.status, "sleeping");
    rmSync(mark);
    await r.prepareChecked(target);
    const shutdown = await step((turn, stop) => {
      stop();
      return turn.halt();
    });
    assert.equal(shutdown.completed, undefined);
    // The next worker wakes it.
    assert.equal(r.state("one")?.status, "sleeping");
  },
);

test("a stop during the preview check ends a hanging build for good, without building again", async () => {
  for (const endable of [true, false]) {
    using dir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-pre-merge-"),
    );
    let hangs = false,
      builds = 0,
      end: (() => void) | undefined;
    const ok = { code: 0, stdout: "", stderr: "" };
    const { r, definition, target } = await localRuntime(
      dir.path,
      "",
      (args) => {
        if (args[0] === "port") return { ...ok, stdout: "127.0.0.1:9" };
        if (args.includes("WORKBENCH_PREVIEW_BUILD=1")) {
          builds++;
          if (!hangs) return ok;
          return new Promise(
            (done) => (end = () => done({ ...ok, code: 143 })),
          );
        }
        // A container that stops ends everything in it.
        if (args[0] === "stop") end?.();
        if (args.at(-1)?.includes("signal.SIGTERM") && end) {
          if (!endable) return { ...ok, code: 1, stderr: "docker failed" };
          end();
        }
      },
    );
    target.environment.definition = {
      ...definition,
      testBeforeMerge: undefined,
      start: "serve",
      refresh: "build",
      ports: [5173],
    };
    await r.configure("one", target.environment.definition);
    assert.equal((await r.prepareChecked(target)).error, undefined);
    writeFileSync(resolve(r.repo("one"), "edit.txt"), "new");
    const { revision } = await r.checkpoint("one", "Edit");
    hangs = true;
    builds = 0;
    let completed: any;
    const turn = drive(
      r,
      revision,
      async (name, body) => {
        if (name === "complete") completed = body;
        return {};
      },
      { id: "tests", leaseToken: "lease" },
    );
    while (!builds) await delay(5);
    await turn.interrupt();
    await turn.promise;
    assert.equal(completed.status, "paused");
    assert.equal(completed.tests, undefined);
    assert.equal(builds, 1);
    // One that can't be ended takes its container along, and nothing wakes it.
    const { status, preview } = r.state("one")!;
    assert.deepEqual(
      [status, preview?.status],
      endable ? ["ready", "stopped"] : ["sleeping", "none"],
    );
  }
});

test("a preview alone can't stand in for the review of a change on a newer main", (t) => {
  const g = setup(t, { test: "", start: "serve" });
  const d = g.domain.requestMerge(g.id, owner, "merge");
  g.step("integration");
  g.step("review", passing);
  g.step("test", passed);
  const { leaseToken } = g.domain.claimDelivery(d.id);
  g.domain.updateDelivery(d.id, {
    leaseToken,
    status: "integrating",
    mainRevision: rev("d"),
  });
  g.step("integration", {
    revision: rev("e"),
    mainRevision: rev("d"),
    reusedReviewId: g.delivery().rounds!.at(-1)!.artifactVersion!,
    reviewCarried: true,
  });
  assert.equal(g.delivery().status, "reviewing");
});
