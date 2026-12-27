// The landing queue: approved main merges of one project, repository and
// branch integrate again, test and push one at a time, however their sessions
// stop. A simulated worker runs the real domain against a simulated main.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fc from "fast-check";
import { DomainError, Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { createSubSessions } from "../server/sub-sessions.ts";
import { landedSince, landingOrder } from "../server/delivery-machine.ts";
import type { Delivery, Job, Project } from "../shared/types.ts";
import { closeAfterTest, configured, rated } from "./fixtures.ts";

const owner = "owner";
const hash = (...parts: unknown[]) =>
  createHash("sha1").update(JSON.stringify(parts)).digest("hex");
type Outcome =
  "good" | "bad" | "failed" | "paused" | "limited" | "question" | "fresh";

function world(t?: TestContext) {
  const store = new Store();
  if (t) closeAfterTest(t, store);
  const domain = new Domain(store);
  configured(store);
  store.put("settings", {
    ...store.require("settings", "settings"),
    capacity: 16,
  });
  let requests = 0;
  const id = () => `request-${++requests}`;
  /** The remote's branches, by project and branch. */
  const mains = new Map<string, string>();
  /** Each session's own change, which repairs and Build turns replace. */
  const change = new Map<string, number>();
  const code = new Map<string, { change: string; main: string }>();
  /** The main each session's unfinished Git merge started from. */
  const merging = new Map<string, string>();
  const approved = new Set<string>();
  const testsPassed = new Set<string>();
  const runs = { integration: 0, review: 0, repair: 0, test: 0, turn: 0 };
  const landed: string[] = [];
  /** Each main a delivery landed on, which later deliveries must not test. */
  const replaced = new Set<string>();
  const outdated = (d: Delivery) => replaced.has(d.mainRevision!);

  function project(name: string, branch = "main"): Project {
    const p = domain.createProject(owner, name);
    return store.put("projects", {
      ...p,
      definition: { ...p.definition, test: "unit", testBeforeMerge: "slow" },
      sources: [
        {
          id: "repo",
          name: "owner/app",
          profile: "git_source",
          remote: "https://github.com/owner/app",
          defaultBranch: branch,
        },
      ],
    });
  }
  const at = (d: Delivery) => `${d.projectId}/${d.baseBranch ?? "main"}`;
  const main = (d: Delivery) => mains.get(at(d)) ?? hash("main", at(d));
  const push = (d: Delivery) =>
    mains.set(at(d), hash("outside", main(d), requests++));
  const delivery = (sessionId: string) =>
    store.list("deliveries", { sessionId, newest: true, limit: 1 })[0];
  const own = (sessionId: string) =>
    `${sessionId}:${change.get(sessionId) ?? 0}`;

  /** Ends a claimed job as the worker would, whatever became of its session. */
  function finish(job: Job, outcome: Outcome = "good") {
    const { id: executionId, leaseToken, kind } = job.execution;
    const s = job.session.id;
    if (kind === "integration" && !merging.has(s))
      merging.set(s, main(store.require("deliveries", job.delivery!.id)));
    if (kind !== "turn") runs[kind]++;
    else if (outcome === "good") runs.turn++;
    const result = (fields: object) =>
      domain.complete(executionId, leaseToken!, {
        status: "succeeded",
        output: "Done",
        ...fields,
      });
    if (outcome === "failed" || outcome === "paused" || outcome === "limited")
      return result({
        status: outcome === "failed" ? "failed" : "paused",
        error: "Stopped",
        ...(outcome === "limited" && {
          retryAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
      });
    if (kind === "turn") {
      if (job.execution.editable) change.set(s, (change.get(s) ?? 0) + 1);
      merging.delete(s);
      const base = delivery(s)?.mainRevision ?? "";
      const revision = hash(own(s), base);
      code.set(revision, { change: own(s), main: base });
      return result({ revision });
    }
    const d = store.require("deliveries", job.delivery!.id);
    if (kind === "repair") {
      if (outcome === "question") return result({ question: true });
      change.set(s, (change.get(s) ?? 0) + 1);
      const revision = hash(own(s), d.mainRevision);
      code.set(revision, { change: own(s), main: d.mainRevision! });
      return result({ revision });
    }
    if (kind === "integration") {
      // Like Git, an unfinished merge goes on with the main it started from.
      const mainRevision = merging.get(s)!;
      if (outcome === "question")
        return result({ question: true, mainRevision, conflictPaths: ["a"] });
      merging.delete(s);
      const revision = hash(own(s), mainRevision);
      code.set(revision, { change: own(s), main: mainRevision });
      const last = d.rounds?.at(-1);
      const reviewed = last && code.get(last.revision);
      // "fresh": the change is no longer the one the review saw.
      if (outcome === "fresh") approved.delete(own(s));
      const kept = approved.has(own(s)) && reviewed?.change === own(s);
      return result({
        revision,
        mainRevision,
        ...(kept && {
          reusedReviewId: last!.artifactVersion,
          reviewCarried: last!.baseRevision !== mainRevision,
        }),
      });
    }
    const revision =
      store.require("environments", s).revision ?? d.reviewedRevision!;
    if (kind === "review") {
      const open = (d.rounds?.at(-1)?.items ?? []).map((i) => i.id);
      if (outcome === "good") approved.add(own(s));
      return result({
        revision,
        ...rated(outcome === "good" ? {} : { [`N${requests++}`]: "bug" }, open),
      });
    }
    if (outcome === "good") testsPassed.add(d.reviewedRevision!);
    return result({
      revision: d.reviewedRevision,
      tests:
        outcome === "good"
          ? { status: "passed" }
          : { status: "failed", failure: "not ok" },
    });
  }
  /** Claims the next job, or the oldest one of this session. */
  function claim(sessionId?: string) {
    const [first] = sessionId
      ? store.list("executions", { sessionId, status: "queued" })
      : [];
    if (!first) return domain.claim();
    store.put("executions", { ...first, createdAt: "0" });
    const job = domain.claim();
    const { createdAt } = first;
    const after = store.require("executions", first.id);
    store.put("executions", { ...after, createdAt });
    return job;
  }
  /** Runs everything queued to a good end. */
  function work(outcome: (job: Job) => Outcome = () => "good") {
    for (let n = 0; n < 200; n++) {
      const job = claim();
      if (!job) return;
      finish(job, outcome(job));
    }
    assert.fail("work never ends");
  }
  /** Claims a ready delivery's publication, unless it is refused as normal. */
  function take(d: Delivery) {
    try {
      return domain.claimDelivery(d.id);
    } catch (error) {
      assert.ok(
        error instanceof DomainError && error.status === 409,
        `${error}`,
      );
      return undefined;
    }
  }
  function publish(claimed: NonNullable<ReturnType<typeof take>>) {
    const d = claimed.delivery,
      lease = { leaseToken: claimed.leaseToken };
    const integrated = code.get(d.reviewedRevision!)!;
    if (main(d) !== d.mainRevision) {
      domain.updateDelivery(d.id, {
        ...lease,
        status: "integrating",
        mainRevision: main(d),
      });
      return false;
    }
    // Only a reviewed change whose tests passed on this very code lands.
    assert.ok(approved.has(integrated.change), "an approved change");
    assert.ok(testsPassed.has(d.reviewedRevision!), "tested code");
    assert.equal(integrated.main, main(d));
    const revision = hash("squash", d.reviewedRevision);
    domain.recordSquash(d.id, claimed.leaseToken, {
      revision,
      mainRevision: d.mainRevision!,
      reviewedRevision: d.reviewedRevision!,
      date: "2026-12-27T00:00:00.000Z",
      message: "Merge",
    });
    replaced.add(main(d));
    mains.set(at(d), revision);
    domain.updateDelivery(d.id, { ...lease, status: "merged", revision });
    landed.push(d.sessionId);
    return true;
  }
  /** What a worker without the lease reports when a call of it failed. */
  const reportBlocked = (d: Delivery, leaseToken?: string) =>
    domain.updateDelivery(d.id, {
      status: "blocked",
      error: "fetch failed",
      ...(leaseToken && { leaseToken }),
    });
  /** One pass of the worker's `deliveries` loop. */
  function pass() {
    for (const { delivery: d } of domain.deliveryTargets()) {
      if (d.status !== "ready") continue;
      const claimed = take(d);
      if (claimed) publish(claimed);
    }
  }
  /** Works and publishes until neither changes anything any more. */
  function drain() {
    for (let n = 0; n < 60; n++) {
      const before = store.cursor();
      work();
      pass();
      if (store.cursor() === before) return;
    }
    assert.fail("landing never settles");
  }
  /** A session with a change, whose merge is requested. */
  function merge(p: Project, prompt = "Change it", sourceId?: string) {
    const s = domain.createSession(owner, {
      projectId: p.id,
      sourceId,
      prompt,
      mode: "build",
      requestId: id(),
    });
    finish(claim(s.id)!);
    domain.requestMerge(s.id, owner, id());
    return s.id;
  }
  /** Runs the queued step of one session, which must be of this kind. */
  function step(
    sessionId: string,
    kind: Job["execution"]["kind"],
    outcome: Outcome = "good",
  ) {
    const job = claim(sessionId)!;
    assert.equal(job?.session.id, sessionId);
    assert.equal(job.execution.kind, kind);
    finish(job, outcome);
    return job;
  }
  const status = (s: string) => delivery(s).status;
  const session = (s: string) => store.require("sessions", s);
  const patch = (s: string, fields: object) =>
    store.put("sessions", { ...session(s), ...fields });
  const message = (s: string, mode: "plan" | "build") =>
    domain.message(s, owner, {
      content: "Look at this",
      attachments: [],
      requestId: id(),
      mode,
    });
  const expire = (job: Job) => {
    store.put("executions", {
      ...store.require("executions", job.execution.id),
      leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
    });
    store.transaction(() => domain.recover());
  };
  /** A merge that has the slot and nothing in its session to hold it up. */
  function lands(d: Delivery) {
    const s = session(d.sessionId);
    return (
      !!d.landing &&
      ["integrating", "reviewing", "testing", "ready"].includes(d.status) &&
      d.requestedBy === owner &&
      !s.readOnly &&
      !s.archivedAt &&
      s.status !== "paused" &&
      s.writer !== "owner" &&
      s.writer !== "handoff" &&
      store
        .all("executions", { sessionId: s.id, status: ["queued", "running"] })
        .every((e) => e.deliveryId === d.id)
    );
  }
  let landing: string[] = [];
  /**
   * At most one merge per branch holds the slot, and since the last check
   * none lost it that could go on all along.
   */
  function check() {
    for (const id of landing) {
      const d = store.require("deliveries", id);
      assert.ok(d.landing || !lands({ ...d, landing: true }), "turn taken");
    }
    landing = store
      .all("deliveries")
      .filter(lands)
      .map((d) => d.id);
    const holders = new Map<string, number>();
    for (const d of store.all("deliveries"))
      if (d.landing) holders.set(at(d), (holders.get(at(d)) ?? 0) + 1);
    for (const [branch, n] of holders)
      assert.ok(n <= 1, `${n} landing on ${branch}`);
  }
  /** Its owner's retry is a new request, which gives its turn away. */
  const requeued = (s: string) =>
    (landing = landing.filter((id) => id !== delivery(s).id));
  return {
    store,
    domain,
    requeued,
    project,
    merge,
    step,
    work,
    pass,
    drain,
    claim,
    take,
    finish,
    publish,
    reportBlocked,
    delivery,
    status,
    session,
    patch,
    message,
    expire,
    push,
    check,
    runs,
    landed,
    outdated,
    id,
  };
}

test("five siblings approved on one main cost five reviews and five pre-merge test runs", (t) => {
  const f = world(t);
  const p = f.project("App");
  const ids = Array.from({ length: 5 }, () => f.merge(p));
  f.work((job) => {
    // The reviews all judge the same main, in parallel.
    f.check();
    assert.equal(f.landed.length, 0, job.execution.kind);
    return "good";
  });
  f.drain();
  assert.deepEqual(f.landed, ids, "in the order they were requested");
  assert.equal(f.runs.review, 5);
  assert.equal(f.runs.test, 5);
  assert.equal(f.runs.integration, 9);
});

/** Two merges of a project: the first took the slot, the second waits. */
function two(t: TestContext) {
  const f = world(t);
  const p = f.project("App");
  const a = f.merge(p, "Holder"),
    b = f.merge(p, "Waiter");
  f.step(a, "integration");
  f.step(b, "integration");
  f.step(a, "review");
  assert.equal(f.status(a), "testing");
  f.step(b, "review");
  assert.equal(f.status(b), "ready");
  return { ...f, p, a, b };
}
/** The waiting merge lands, integrating before its tests only if needed. */
function lands(f: ReturnType<typeof two>, id: string) {
  for (let n = 0; n < 6 && f.status(id) !== "merged"; n++) {
    f.pass();
    while (
      f.store.list("executions", { sessionId: id, status: "queued" }).length
    )
      f.finish(f.claim(id)!);
  }
  assert.equal(f.status(id), "merged");
}

test("a waiting merge doesn't test or publish, integrates what landed before its tests, and says whom it waits for", (t) => {
  const f = two(t);
  const waiting = () => f.domain.view(f.b, owner).landsAfter;
  assert.deepEqual(waiting(), {
    sessionId: f.a,
    title: f.session(f.a).title,
  });
  assert.equal(f.domain.view(f.a, owner).landsAfter, undefined);
  assert.throws(
    () => f.domain.claimDelivery(f.delivery(f.b).id),
    /Another merge lands first/,
  );
  assert.equal(f.status(f.b), "ready");
  assert.ok(f.domain.publishable(f.delivery(f.b), f.session(f.b)));
  f.step(f.a, "test");
  f.pass();
  assert.equal(f.status(f.a), "merged");
  // The same pass gave the slot to the next one, which integrates first.
  assert.equal(f.status(f.b), "integrating");
  assert.equal(waiting(), undefined);
  f.step(f.b, "integration");
  assert.equal(f.delivery(f.b).reviewReused, true);
  f.step(f.b, "test");
  f.pass();
  assert.equal(f.status(f.b), "merged");
  assert.equal(f.runs.test, 2);
  assert.equal(f.runs.review, 2);
});

test("in a project with only a preview to check, a waiting merge checks it in its turn", (t) => {
  const f = two(t);
  for (const s of [f.a, f.b]) {
    const env = f.store.require("environments", s);
    f.store.put("environments", {
      ...env,
      definition: {
        ...env.definition,
        test: "",
        testBeforeMerge: "",
        start: "serve",
        ports: [3000],
      },
    });
  }
  f.pass();
  assert.equal(f.status(f.a), "testing");
  assert.equal(f.status(f.b), "ready");
  f.step(f.a, "test");
  f.pass();
  assert.deepEqual(f.landed, [f.a]);
  assert.equal(f.status(f.b), "integrating");
});

test("a merge that can't keep its review holds its turn through the new one", (t) => {
  const f = two(t);
  const c = f.merge(f.p);
  f.step(f.a, "test");
  f.step(c, "integration");
  f.step(c, "review");
  f.pass();
  f.step(f.b, "integration", "fresh");
  assert.equal(f.status(f.b), "reviewing");
  f.pass();
  assert.equal(f.status(c), "ready");
  assert.equal(f.domain.view(c, owner).landsAfter?.sessionId, f.b);
  f.step(f.b, "review");
  f.step(f.b, "test");
  f.pass();
  assert.deepEqual(f.landed, [f.a, f.b]);
  lands(f, c);
});

test("a push from outside sends the merge back to integration in its turn", (t) => {
  const f = two(t);
  f.step(f.a, "test");
  f.push(f.delivery(f.a));
  f.pass();
  assert.equal(f.status(f.a), "integrating");
  assert.equal(f.status(f.b), "ready");
  f.step(f.a, "integration");
  f.step(f.a, "test");
  f.pass();
  assert.deepEqual(f.landed, [f.a]);
});

const stale = /moved on since/;
test("a lost claim response doesn't undo the integration the claim queued, or let another merge run beside it", (t) => {
  const f = two(t);
  const c = f.merge(f.p, "Next");
  f.step(c, "integration");
  f.step(c, "review");
  f.step(f.a, "test");
  f.publish(f.take(f.delivery(f.a))!);
  assert.equal(f.take(f.delivery(f.b)), undefined);
  assert.equal(f.status(f.b), "integrating");
  assert.throws(() => f.reportBlocked(f.delivery(f.b)), stale);
  f.pass();
  assert.equal(f.status(f.b), "integrating");
  assert.equal(f.status(c), "ready", "still waits");
  assert.equal(f.claim()!.session.id, f.b);
  assert.equal(f.claim(), null);
});

test("a lost claim response doesn't undo the tests or the review the claim queued", (t) => {
  const f = two(t);
  f.domain.interrupt(f.a, owner);
  assert.equal(f.take(f.delivery(f.b)), undefined);
  assert.equal(f.status(f.b), "testing");
  assert.throws(() => f.reportBlocked(f.delivery(f.b)), stale);
  lands(f, f.b);

  // A kept review the project's tests can no longer show to hold.
  const g = two(t);
  g.domain.interrupt(g.a, owner);
  const d = g.delivery(g.b);
  g.store.put("deliveries", {
    ...d,
    reviewCarried: {
      revision: d.reviewedRevision!,
      mainRevision: d.mainRevision!,
    },
  });
  const env = g.store.require("environments", g.b);
  g.store.put("environments", {
    ...env,
    definition: { ...env.definition, test: "", testBeforeMerge: "" },
  });
  assert.equal(g.take(g.delivery(g.b)), undefined);
  assert.equal(g.status(g.b), "reviewing");
  assert.throws(() => g.reportBlocked(g.delivery(g.b)), stale);
  g.step(g.b, "review");
  assert.equal(g.status(g.b), "ready");
});

test("a stale report leaves a cancelled merge closed, and a genuine failure blocks a ready one", (t) => {
  const f = two(t);
  const waiting = f.delivery(f.b);
  f.domain.cancelDelivery(f.b, owner, f.id());
  assert.throws(() => f.reportBlocked(waiting), stale);
  assert.equal(f.status(f.b), "closed");
  f.domain.requestMerge(f.b, owner, f.id());
  assert.equal(f.status(f.b), "integrating");
  f.drain();
  assert.deepEqual(f.landed, [f.a, f.b]);

  const g = two(t);
  g.reportBlocked(g.delivery(g.b));
  assert.equal(g.status(g.b), "blocked", "such as no access to GitHub");
  g.domain.retryDeliveryReview(g.b, owner, g.id());
  g.drain();
  assert.deepEqual(g.landed, [g.a, g.b]);
});

test("a publication's late report counts only while it holds its lease", (t) => {
  const f = two(t);
  f.step(f.a, "test");
  const claimed = f.take(f.delivery(f.a))!;
  // Its lease ended, and its owner asked for the merge again.
  f.store.put("deliveries", {
    ...f.delivery(f.a),
    leaseExpiresAt: new Date(0).toISOString(),
  });
  f.store.transaction(() => f.domain.recover());
  assert.equal(f.status(f.a), "blocked");
  f.domain.retryDeliveryReview(f.a, owner, f.id());
  f.work();
  f.pass();
  f.drain();
  const c = f.merge(f.p, "Next");
  f.step(c, "integration");
  f.step(c, "review");
  const first = f.delivery(c);
  f.store.put("deliveries", { ...first, status: "ready" });
  assert.throws(
    () => f.reportBlocked(f.delivery(c), claimed.leaseToken),
    /lease is no longer valid/,
  );
  assert.equal(f.status(c), "ready");
});

test("a queued step doesn't start once its delivery no longer waits for it", (t) => {
  const f = two(t);
  f.step(f.a, "test");
  f.pass();
  assert.equal(f.status(f.b), "integrating");
  // As a version that took stale reports left it.
  f.store.put("deliveries", { ...f.delivery(f.b), status: "blocked" });
  assert.equal(f.claim(), null);
  const [step] = f.store.list("executions", {
    sessionId: f.b,
    newest: true,
    limit: 1,
  });
  assert.equal(step.status, "failed");
  assert.match(step.error!, /moved on before this step started/);
  assert.equal(f.session(f.b).status, "idle");
  f.domain.retryDeliveryReview(f.b, owner, f.id());
  f.drain();
  assert.deepEqual(f.landed, [f.a, f.b]);
});

const holds: Record<string, (f: ReturnType<typeof two>) => void> = {
  "is being stopped": (f) => f.domain.interrupt(f.a, owner),
  "is locked read-only": (f) => f.patch(f.a, { readOnly: true }),
  "is being taken over": (f) => f.domain.interrupt(f.a, owner, true),
};
for (const [name, hold] of Object.entries(holds))
  test(`a holder that ${name} gives its turn away only once its running step ended`, (t) => {
    const f = two(t);
    const running = f.claim(f.a)!;
    hold(f);
    f.pass();
    assert.equal(f.claim(), null, "nothing tests beside it");
    assert.equal(f.status(f.b), "ready");
    f.finish(running, "paused");
    f.pass();
    assert.equal(f.status(f.b), "testing");
  });

test("a holder that is stopped but whose worker is lost gives its turn away with the lease", (t) => {
  const f = two(t);
  const running = f.claim(f.a)!;
  f.domain.interrupt(f.a, owner);
  f.expire(running);
  f.pass();
  assert.equal(f.status(f.b), "testing");
});

/** What stops a holder whose tests are queued, and how its owner continues. */
const stops: Record<
  string,
  [(f: ReturnType<typeof two>) => void, (f: ReturnType<typeof two>) => void]
> = {
  "is stopped": [
    (f) => {
      const job = f.claim(f.a)!;
      f.domain.interrupt(f.a, owner);
      f.finish(job, "paused");
    },
    (f) => f.domain.resume(f.a, owner),
  ],
  "is paused before its tests start": [
    (f) => f.domain.interrupt(f.a, owner),
    (f) => f.domain.resume(f.a, owner),
  ],
  "waits for a provider limit": [
    (f) => f.step(f.a, "test", "limited"),
    (f) => f.domain.resume(f.a, owner),
  ],
  "loses its worker twice": [
    (f) => {
      f.expire(f.claim(f.a)!);
      f.expire(f.claim(f.a)!);
    },
    (f) => f.domain.resume(f.a, owner),
  ],
  "fails twice": [
    (f) => {
      f.step(f.a, "test", "failed");
      f.step(f.a, "test", "failed");
      assert.equal(f.status(f.a), "blocked");
    },
    (f) => f.domain.retryDeliveryReview(f.a, owner, f.id()),
  ],
  "asks during a repair": [
    (f) => {
      f.step(f.a, "test", "bad");
      f.step(f.a, "repair", "question");
      assert.equal(f.status(f.a), "awaiting_input");
    },
    (f) => f.message(f.a, "build"),
  ],
  "is archived": [
    (f) => f.domain.archive(f.a, owner, true),
    (f) => {
      f.domain.archive(f.a, owner, false);
      f.domain.resume(f.a, owner);
    },
  ],
  "is locked read-only": [
    (f) => f.patch(f.a, { readOnly: true }),
    (f) => f.patch(f.a, { readOnly: false }),
  ],
  "is under manual control": [
    (f) => f.patch(f.a, { writer: "owner" }),
    (f) => f.patch(f.a, { writer: null }),
  ],
};
for (const [name, [stop, comeBack]] of Object.entries(stops))
  test(`a holder that ${name} lets the next merge land, and lands when it comes back`, (t) => {
    const f = two(t);
    stop(f);
    const { landing } = f.delivery(f.a);
    // A lock doesn't stop tests already queued; they give no turn to land.
    const before = f.runs.test;
    f.pass();
    assert.equal(f.status(f.b), "testing", "the next one took the slot");
    assert.ok(!f.delivery(f.a).landing, `was ${landing}`);
    lands(f, f.b);
    assert.deepEqual(f.landed, [f.b]);
    assert.ok(f.runs.test > before);
    comeBack(f);
    f.drain();
    f.check();
    assert.deepEqual(f.landed, [f.b, f.a]);
  });

test("a holder being repaired lets the next one land, and waits its turn again", (t) => {
  const f = two(t);
  f.step(f.a, "test", "bad");
  assert.equal(f.status(f.a), "repairing");
  f.pass();
  assert.equal(f.status(f.b), "testing");
  f.step(f.a, "repair");
  f.step(f.b, "test");
  f.step(f.a, "review");
  assert.equal(f.status(f.a), "ready", "it waits again");
  f.drain();
  assert.deepEqual(f.landed, [f.b, f.a]);
});

test("a resumed holder keeps its turn if nobody took it, and otherwise waits as ready", (t) => {
  const f = two(t);
  const stop = () => {
    const job = f.claim(f.a)!;
    f.domain.interrupt(f.a, owner);
    f.finish(job, "paused");
  };
  stop();
  f.domain.resume(f.a, owner);
  assert.equal(f.claim()!.session.id, f.a);

  const g = two(t);
  g.domain.interrupt(g.a, owner);
  g.pass();
  const tests = g.claim()!;
  assert.equal(tests.session.id, g.b);
  g.domain.resume(g.a, owner);
  // Its queued tests are set aside: it waits instead of testing beside b.
  assert.equal(g.claim(), null);
  assert.equal(g.status(g.a), "ready");
  assert.equal(g.session(g.a).status, "idle");
  assert.equal(g.domain.view(g.a, owner).landsAfter?.sessionId, g.b);
});

for (const started of [false, true])
  test(`a resumed holder whose integration ${started ? "was interrupted" : "never started"} integrates only once the merge that took its turn landed`, (t) => {
    const f = two(t);
    const c = f.merge(f.p, "Next");
    f.step(c, "integration");
    f.step(c, "review");
    f.step(f.a, "test");
    f.pass();
    assert.equal(f.status(f.b), "integrating", "b integrates in its turn");
    const job = started ? f.claim(f.b)! : undefined;
    f.domain.interrupt(f.b, owner);
    if (job) f.finish(job, "paused");
    f.pass();
    assert.equal(f.status(c), "integrating", "c took the turn");
    f.domain.resume(f.b, owner);
    const integrations = f.runs.integration;
    const next = f.claim()!;
    assert.equal(next.session.id, c);
    assert.equal(f.claim(), null, "b doesn't integrate beside c");
    assert.equal(f.status(f.b), "integrating");
    assert.equal(f.domain.view(f.b, owner).landsAfter?.sessionId, c);
    f.finish(next);
    const tests = f.claim()!;
    assert.equal(tests.session.id, c);
    assert.equal(f.claim(), null, "nor while c tests");
    f.finish(tests);
    f.drain();
    f.check();
    assert.deepEqual(f.landed, [f.a, c, f.b]);
    // The interrupted one first finishes the Git merge it had begun.
    assert.equal(f.runs.integration, integrations + (started ? 3 : 2));
    assert.equal(f.runs.review, 3);
    assert.equal(f.runs.test, 3);
  });

for (const outcome of ["good", "fresh"] as const)
  test(`a resumed integration that finishes on an older main integrates again before its ${outcome === "good" ? "tests" : "review"}`, (t) => {
    const f = two(t);
    const c = f.merge(f.p, "Next");
    f.step(c, "integration");
    f.step(c, "review");
    f.step(f.a, "test");
    f.pass();
    f.step(f.b, "integration", "paused");
    lands(f, c);
    const d = f.merge(f.p, "Last");
    f.step(d, "integration");
    f.step(d, "review");
    f.step(d, "test", "bad");
    f.domain.resume(f.b, owner);
    const { review, test } = f.runs;
    const old = f.step(f.b, "integration", outcome);
    assert.equal(f.status(f.b), "integrating", "it missed what c landed");
    assert.equal(f.delivery(f.b).landing, true, "it keeps its turn");
    const next = f.claim(f.b)!;
    assert.notEqual(next.execution.id, old.execution.id);
    assert.equal(next.session.id, f.b);
    f.finish(next);
    if (outcome === "fresh") f.step(f.b, "review");
    f.step(f.b, "test");
    f.pass();
    assert.deepEqual(f.landed, [f.a, c, f.b]);
    assert.equal(f.runs.review, review + (outcome === "fresh" ? 1 : 0));
    assert.equal(f.runs.test, test + 1);
  });

test("a resumed integration that finishes on an older main under a read-only lock doesn't test it", (t) => {
  const f = two(t);
  const c = f.merge(f.p, "Next");
  f.step(c, "integration");
  f.step(c, "review");
  f.step(f.a, "test");
  f.pass();
  f.step(f.b, "integration", "paused");
  lands(f, c);
  f.domain.resume(f.b, owner);
  const job = f.claim(f.b)!;
  f.patch(f.b, { readOnly: true });
  f.finish(job);
  assert.equal(f.status(f.b), "ready");
  f.pass();
  assert.equal(f.status(f.b), "ready");
  f.patch(f.b, { readOnly: false });
  f.pass();
  assert.equal(f.status(f.b), "integrating");
  f.drain();
  assert.deepEqual(f.landed, [f.a, c, f.b]);
  assert.equal(f.runs.test, 3);
});

test("a resumed integration waits behind other work in its session without stalling", (t) => {
  const f = two(t);
  const c = f.merge(f.p, "Next");
  f.step(c, "integration");
  f.step(c, "review");
  f.step(f.a, "test");
  f.pass();
  f.domain.interrupt(f.b, owner);
  f.pass();
  f.domain.resume(f.b, owner);
  f.message(f.b, "plan");
  f.drain();
  assert.deepEqual(f.landed, [f.a, c, f.b]);
});

test("spellings of one repository's remote share a turn, other repositories don't", (t) => {
  const f = world(t);
  const p = f.project("App");
  const [source] = p.sources;
  const add = (id: string, remote: string) => ({ ...source, id, remote });
  f.store.put("projects", {
    ...p,
    sources: [
      source,
      add("git", "https://github.com/owner/app.git"),
      add("case", "https://github.com/Owner/App"),
      add("other", "https://github.com/owner/other"),
    ],
  });
  const ids = ["repo", "git", "case", "other"].map((sourceId) =>
    f.merge(p, "Change it", sourceId),
  );
  for (const s of ids) f.step(s, "integration");
  for (const s of ids) f.step(s, "review");
  assert.deepEqual(ids.map(f.status), ["testing", "ready", "ready", "testing"]);
  f.step(ids[0], "test");
  f.pass();
  // What landed through one spelling is integrated before the next one's tests.
  assert.equal(f.status(ids[1]), "integrating");
  assert.equal(f.status(ids[2]), "ready");
});

test("the owner can cancel an approved merge while it waits, not one that tests", (t) => {
  const f = two(t);
  assert.throws(
    () => f.domain.cancelDelivery(f.a, owner, f.id()),
    /running delivery step/,
  );
  f.domain.cancelDelivery(f.b, owner, f.id());
  assert.equal(f.status(f.b), "closed");
  f.step(f.a, "test");
  f.domain.cancelDelivery(f.a, owner, f.id());
  assert.equal(f.delivery(f.a).landing, undefined, "it gives its turn away");
  f.drain();
  assert.deepEqual(f.landed, []);
});

test("an approved merge in a paused session lands only when no other waits", (t) => {
  const f = two(t);
  f.step(f.a, "test");
  f.domain.interrupt(f.a, owner);
  f.pass();
  assert.equal(f.status(f.a), "ready");
  assert.equal(f.status(f.b), "testing");
  f.drain();
  assert.deepEqual(f.landed, [f.b, f.a]);
});

test("work queued in the holder's session gives its turn away", (t) => {
  const f = two(t);
  const running = f.claim(f.a)!;
  f.message(f.a, "plan");
  // Its own running tests go on; what is queued behind them waits.
  f.pass();
  assert.equal(f.status(f.b), "ready");
  f.finish(running);
  f.pass();
  assert.equal(f.status(f.b), "testing");
});

test("other projects, branches and draft PRs neither wait nor block", (t) => {
  const f = two(t);
  const other = f.merge(f.project("Other"));
  f.step(f.a, "test");
  f.step(other, "integration");
  f.step(other, "review");
  assert.equal(f.status(other), "testing");

  const g = two(t);
  const c = g.merge(g.p);
  g.step(g.a, "test");
  g.store.put("deliveries", { ...g.delivery(c), baseBranch: "release" });
  g.step(c, "integration");
  g.step(c, "review");
  assert.equal(g.status(c), "testing", "another branch");
  assert.equal(g.status(g.b), "ready");

  const s = g.domain.createSession(owner, {
    projectId: g.p.id,
    prompt: "Draft",
    mode: "build",
    requestId: g.id(),
  });
  g.step(c, "test");
  g.step(s.id, "turn");
  g.domain.requestDelivery(s.id, owner);
  g.step(s.id, "review");
  assert.equal(g.status(s.id), "testing");
  g.step(s.id, "test");
  assert.ok(g.take(g.delivery(s.id)), "a draft PR publishes while others land");
});

test("deliveries an earlier version left ready or testing land one at a time", (t) => {
  const f = two(t);
  for (const id of [f.a, f.b])
    f.store.put("deliveries", { ...f.delivery(id), landing: undefined });
  // Tests queued without a turn wait for it.
  assert.equal(f.claim(), null);
  assert.equal(f.status(f.a), "ready");
  f.pass();
  assert.equal(f.status(f.a), "testing");
  assert.equal(f.status(f.b), "ready");
  f.drain();
  assert.deepEqual(f.landed, [f.a, f.b]);
});

test("a parent sees a waiting merge as unfinished, and names whom it waits for only within its own tree", (t) => {
  const f = two(t);
  const tools = createSubSessions(f.store, f.domain);
  const parent = f.domain.createSession(owner, {
    projectId: f.p.id,
    prompt: "Orchestrate",
    mode: "build",
    requestId: f.id(),
  });
  f.patch(f.b, { parentId: parent.id });
  f.finish(f.claim()!);
  const job = f.claim()!;
  assert.equal(job.session.id, parent.id);
  const call = (action: string, input?: unknown) =>
    tools.run(job.execution.id, job.execution.leaseToken!, action, input)
      .result as any;
  const waits = () => {
    const { waitsToLand } = call("read", { sessionId: f.b }).delivery;
    const views = [
      ...call("list").sessions,
      ...tools.context(f.session(parent.id)).subSessions!,
    ].filter((s: any) => s.id === f.b);
    assert.equal(views.length, 2);
    for (const s of views)
      assert.deepEqual(s.delivery.waitsToLand, waitsToLand);
    return waitsToLand;
  };
  // An unrelated session: the parent may not read it, so it isn't named.
  assert.throws(() => call("read", { sessionId: f.a }), /Not a sub-session/);
  assert.deepEqual(Object.keys(waits()), ["note"]);
  assert.doesNotMatch(JSON.stringify(waits()), new RegExp(`${f.a}|Holder`));
  const named = {
    note: "It lands by itself after this session's merge.",
    sessionId: f.a,
    untrustedTitle: "Holder",
  };
  f.patch(f.a, { parentId: parent.id });
  assert.deepEqual(waits(), named);
  f.patch(f.a, { parentId: f.b });
  assert.deepEqual(waits(), named, "at any level below");
  assert.deepEqual(call("await", { sessionIds: [f.b] }).awaiting, [f.b]);
});

test("the order is the holder, then the oldest request, then the smaller id; a set aside merge comes last", () => {
  const d = (id: string, createdAt: string, fields: Partial<Delivery> = {}) =>
    ({ id, createdAt, status: "ready", ...fields }) as Delivery;
  const c = (delivery: Delivery, goesOn = true, setAside = false) => ({
    delivery,
    goesOn,
    setAside,
  });
  const first = (...all: ReturnType<typeof c>[]) => {
    const id = landingOrder(all)?.id;
    assert.equal(landingOrder(all.toReversed())?.id, id);
    return id;
  };
  assert.equal(first(c(d("b", "1")), c(d("a", "1")), c(d("0", "2"))), "a");
  const holder = d("h", "9", { landing: true, status: "reviewing" });
  assert.equal(first(c(holder), c(d("a", "1"))), "h");
  assert.equal(first(c(holder, false), c(d("a", "1"))), "a");
  assert.equal(first(c(holder, true, true), c(d("a", "1"))), "a");
  for (const status of ["repairing", "blocked", "awaiting_input"] as const)
    assert.equal(first(c({ ...holder, status }), c(d("a", "1"))), "a");
  const lost = d("l", "2", { landing: false, status: "integrating" });
  assert.equal(first(c(lost), c(d("a", "1"))), "a");
  assert.equal(first(c(lost), c(d("b", "3"))), "l");
  assert.equal(first(c({ ...lost, landing: undefined })), undefined);
  assert.equal(first(c(d("a", "1"), true, true), c(d("b", "2"))), "b");
  assert.equal(first(c(d("a", "1"), true, true)), "a");
  assert.equal(first(c(d("a", "1", { status: "testing" }))), undefined);

  const x = d("x", "1", { mainRevision: "m1" });
  const merged = (revision: string, mergedAt: string) =>
    d(revision, "0", { status: "merged", revision, mergedAt });
  assert.equal(landedSince(x, "5", [merged("m2", "4")]), undefined);
  assert.equal(landedSince(x, "5", [merged("m2", "6")])?.id, "m2");
  assert.equal(landedSince(x, "5", [merged("m1", "6")]), undefined);
  assert.equal(
    landedSince(x, "5", [merged("m1", "6"), merged("m2", "7")])?.id,
    "m2",
  );
});

test("conflicts resolved after a reply integrate what landed while they waited, before the tests", (t) => {
  const f = world(t);
  const p = f.project("App");
  const a = f.merge(p),
    b = f.merge(p);
  f.step(a, "integration");
  f.step(b, "integration", "question");
  f.step(a, "review");
  f.step(a, "test");
  const old = f.delivery(b).mainRevision;
  f.pass();
  assert.equal(f.status(a), "merged");
  f.message(b, "build");
  // The reply finishes the merge with the main it started from.
  const reply = f.claim(b)!;
  f.domain.complete(reply.execution.id, reply.execution.leaseToken!, {
    status: "succeeded",
    output: "Resolved",
    revision: "e".repeat(40),
    mainRevision: old,
  });
  f.step(b, "review");
  assert.equal(f.status(b), "integrating");
  assert.equal(f.runs.test, 1);
});

test("random outcomes never give two merges a turn, stall one, or publish unapproved code", () => {
  const outcome = fc.constantFrom<Outcome>(
    ...(["good", "good", "good", "good", "bad", "failed"] as const),
    ...(["paused", "limited", "question", "fresh"] as const),
  );
  const action = fc.oneof(
    { weight: 5, arbitrary: fc.record({ do: fc.constant("claim") }) },
    {
      weight: 6,
      arbitrary: fc.record({
        do: fc.constant("finish"),
        n: fc.nat(7),
        outcome,
      }),
    },
    { weight: 4, arbitrary: fc.record({ do: fc.constant("pass") }) },
    {
      weight: 3,
      arbitrary: fc.record({
        do: fc.constantFrom(
          "interrupt",
          "resume",
          "archive",
          "restore",
          "lock",
          "unlock",
          "control",
          "release",
          "ask",
          "edit",
          "expire",
          "retry",
          "push",
          "publish",
          "revoke",
          "cancel",
          "loseClaim",
          "observe",
          "stale",
        ),
        n: fc.nat(7),
      }),
    },
  );
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.array(action, { maxLength: 60, size: "max" }),
      (approved, actions) => {
        const f = world();
        try {
          const p = f.project("App"),
            q = f.project("Other");
          const ids = [p, p, p, p, q, q].map((x) => f.merge(x));
          // Half the runs start where the queue does: with every merge approved.
          if (approved)
            for (const kind of ["integration", "review"] as const)
              for (const s of ids) f.step(s, kind);
          let running: Job[] = [];
          let observed: Delivery[] = [];
          /** Jobs that only the merge whose turn it is may run. */
          const inTurn = new Set<string>();
          let publishing: NonNullable<ReturnType<typeof f.take>>[] = [];
          const settle = () =>
            (running = running.filter(
              (j) =>
                f.store.require("executions", j.execution.id).leaseToken ===
                j.execution.leaseToken,
            ));
          /** What the owner does may be refused, never crash. */
          const tries = (fn: () => unknown) => {
            try {
              fn();
            } catch (error) {
              assert.ok(error instanceof DomainError, String(error));
            }
          };
          const ownerDoes: Record<string, (s: string) => unknown> = {
            interrupt: (s) => f.domain.interrupt(s, owner),
            resume: (s) => f.domain.resume(s, owner),
            archive: (s) => f.domain.archive(s, owner, true),
            restore: (s) => f.domain.archive(s, owner, false),
            lock: (s) => f.patch(s, { readOnly: true }),
            unlock: (s) => f.patch(s, { readOnly: false }),
            control: (s) => f.domain.interrupt(s, owner, true),
            release: (s) => f.domain.releaseControl(s, owner),
            ask: (s) => f.message(s, "plan"),
            edit: (s) => f.message(s, "build"),
            retry: (s) => {
              f.domain.retryDeliveryReview(s, owner, f.id());
              f.requeued(s);
            },
            push: (s) => f.push(f.delivery(s)),
            expire: (s) => {
              const job = running.find((j) => j.session.id === s);
              if (job) f.expire(job);
            },
            cancel: (s) => {
              f.domain.cancelDelivery(s, owner, f.id());
              tries(() => f.domain.requestMerge(s, owner, f.id()));
            },
            // The claim's response is lost, whatever it did; a lease it took
            // ends by itself.
            loseClaim: (s) => {
              const d = f.delivery(s);
              if (d.status !== "ready") return;
              const c = f.take(d);
              tries(() => f.reportBlocked(d));
              if (!c) return;
              assert.equal(f.status(s), "ready", "still publishing");
              f.store.put("deliveries", {
                ...f.delivery(s),
                leaseExpiresAt: new Date(0).toISOString(),
              });
              f.store.transaction(() => f.domain.recover());
              tries(() => f.reportBlocked(d, c.leaseToken));
            },
            // A worker reads the ready deliveries, and reports on one later.
            observe: () => {
              observed = f.domain
                .deliveryTargets()
                .map((x) => x.delivery)
                .filter((d) => d.status === "ready");
            },
            stale: () => {
              for (const d of observed) {
                const { status } = f.store.require("deliveries", d.id);
                tries(() => f.reportBlocked(d));
                if (status !== "ready")
                  assert.equal(
                    f.store.require("deliveries", d.id).status,
                    status,
                  );
              }
            },
            revoke: (s) => {
              const d = f.delivery(s);
              if (d.status !== "ready" || d.leaseToken) return;
              f.store.put("deliveries", { ...d, requestedBy: "someone" });
            },
            // Holds a claimed publication open over other actions.
            publish: (s) => {
              const c =
                f.delivery(s).status === "ready" && f.take(f.delivery(s));
              if (c) publishing.push(c);
            },
          };
          const finishPublications = () => {
            for (const c of publishing)
              if (
                f.store.require("deliveries", c.delivery.id).leaseToken ===
                c.leaseToken
              )
                tries(() => f.publish(c));
            publishing = [];
          };
          for (const a of actions as {
            do: string;
            n: number;
            outcome: Outcome;
          }[]) {
            settle();
            if (a.do === "claim") {
              const job = f.claim();
              if (job) running.push(job);
              if (
                job?.execution.kind === "test" ||
                (job?.execution.kind === "integration" &&
                  f.delivery(job.session.id).landing)
              )
                inTurn.add(job.execution.id);
              // A merge that lost its turn never integrates beside the next one.
              if (job?.execution.kind === "integration")
                assert.notEqual(f.delivery(job.session.id).landing, false);
              // Nor are tests spent on a main another delivery has moved.
              if (job?.execution.kind === "test")
                assert.ok(
                  !f.outdated(f.delivery(job.session.id)),
                  "stale tests",
                );
            } else if (a.do === "finish") {
              const [job] = running.splice(a.n % (running.length || 1), 1);
              if (job) f.finish(job, a.outcome);
            } else if (a.do === "pass") {
              finishPublications();
              f.pass();
            } else tries(() => ownerDoes[a.do](ids[a.n % ids.length]));
            f.check();
            // One merge at a time integrates again, tests or pushes per branch.
            settle();
            const busy = [
              ...running
                .filter((j) => inTurn.has(j.execution.id))
                .map((j) => j.delivery!),
              ...f.store.all("deliveries").filter((d) => d.leaseToken),
            ].map((d) => d.projectId);
            assert.equal(new Set(busy).size, busy.length, "two at a time");
          }
          settle();
          for (const job of running) f.finish(job);
          finishPublications();
          // Without the owner, no stopped merge stalls one that can go on.
          f.drain();
          f.check();
          for (const id of ids) {
            const d = f.delivery(id);
            assert.ok(
              d.status !== "ready" || !f.domain.publishable(d, f.session(id)),
              `${id} is approved and waits forever`,
            );
          }
          // Once the owner returns to each, every merge lands.
          for (
            let n = 0;
            n < 12 && ids.some((s) => f.status(s) !== "merged");
            n++
          ) {
            for (const s of ids) {
              if (f.status(s) === "merged") continue;
              f.store.put("deliveries", {
                ...f.delivery(s),
                requestedBy: owner,
              });
              ownerDoes.unlock(s);
              tries(() => ownerDoes.restore(s));
              tries(() => ownerDoes.release(s));
              tries(() => ownerDoes.resume(s));
              if (f.status(s) === "awaiting_input")
                tries(() => ownerDoes.edit(s));
              if (f.status(s) === "blocked") tries(() => ownerDoes.retry(s));
              if (f.status(s) === "closed")
                tries(() => f.domain.requestMerge(s, owner, f.id()));
            }
            f.drain();
            f.check();
          }
          assert.deepEqual(
            ids.map(f.status),
            ids.map(() => "merged"),
          );
        } finally {
          f.store.close();
        }
      },
    ),
    { numRuns: 25, seed: 16 },
  );
});
