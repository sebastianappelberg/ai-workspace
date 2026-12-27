import test from "node:test";
import assert from "node:assert/strict";
import { observe, publish } from "../server/delivery.ts";
import { Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { configured, rated } from "./fixtures.ts";
function target() {
  const domain = new Domain(new Store()),
    store = configured(domain.store),
    project = domain.createProject("owner", "App");
  project.sources = [
    {
      id: "repo",
      name: "owner/app",
      profile: "git_source",
      remote: "https://github.com/owner/app",
    },
  ];
  store.put("projects", project);
  const session = domain.createSession("owner", {
      projectId: project.id,
      sourceId: "repo",
      prompt: "Discuss",
      requestId: "one",
    }),
    job = domain.claim()!;
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "owner"),
    review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Reviewed",
    revision: "a".repeat(40),
    review: { passed: true, findings: [], items: [] },
  });
  const delivery = {
    ...store.require("deliveries", d.id),
    prNumber: 1,
    prUrl: "https://github.com/owner/app/pull/1",
    status: "draft" as const,
  };
  store.put("deliveries", delivery);
  return {
    store,
    domain,
    target: {
      delivery,
      session: store.require("sessions", session.id),
      project,
      environment: store.require("environments", session.id),
    },
  };
}
function mock(head = "a".repeat(40), failed = false, reviews: any[] = []) {
  return (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    const body = path.endsWith("/reviews")
      ? reviews
      : path.endsWith("/check-runs")
        ? {
            check_runs: [
              {
                name: "CI",
                status: "completed",
                conclusion: failed ? "failure" : "success",
                output: { summary: "Validation output" },
              },
            ],
          }
        : path.endsWith("/status")
          ? { statuses: [] }
          : path === "/user"
            ? { login: "owner" }
            : { head: { sha: head }, state: "open", merged: false };
    return Response.json(body);
  }) as typeof fetch;
}
test("a detected PR merge archives once, preserves history, and can be restored", async () => {
  const { store, domain, target: t } = target();
  try {
    const before = domain.view(t.session.id, "owner");
    const result = await observe(t, "fixture", (async () =>
      Response.json({ state: "closed", merged: true })) as typeof fetch);
    assert.ok(result.status === "merged");
    domain.updateDelivery(t.delivery.id, { status: result.status });
    const archived = domain.view(t.session.id, "owner");
    assert.ok(archived.session.archivedAt);
    assert.deepEqual(archived.messages, before.messages);
    assert.deepEqual(archived.environment, before.environment);
    assert.equal(domain.deliveryTargets().length, 0);
    const archiveEvents = () =>
      store.events(0, 500).filter((e) => e.type === "session.archived");
    assert.equal(archiveEvents().length, 1);
    assert.throws(
      () => domain.updateDelivery(t.delivery.id, { status: "merged" }),
      /moved on/,
    );
    assert.equal(
      store.require("sessions", t.session.id).archivedAt,
      archived.session.archivedAt,
    );
    domain.archive(t.session.id, "owner", false);
    // A repeated observation must not undo an owner's explicit restore.
    assert.throws(
      () => domain.updateDelivery(t.delivery.id, { status: "merged" }),
      /moved on/,
    );
    assert.equal(store.require("sessions", t.session.id).archivedAt, undefined);
    assert.equal(archiveEvents().length, 1);
    domain.message(t.session.id, "owner", {
      content: "Continue the discussion",
      attachments: [],
      requestId: "restored-followup",
    });
    assert.ok(domain.claim());
  } finally {
    store.close();
  }
});

test("a PR merge respects archiving disabled after the PR was opened", () => {
  const { store, domain, target: t } = target();
  try {
    store.put("projects", { ...t.project, archiveOnMerge: false });
    domain.updateDelivery(t.delivery.id, { status: "merged" });
    assert.equal(store.require("sessions", t.session.id).archivedAt, undefined);
    assert.ok(store.require("deliveries", t.delivery.id).mergedAt);
  } finally {
    store.close();
  }
});

test("a merge with an owner message queued leaves the session open to run it", () => {
  for (const writer of [null, "owner"] as const) {
    const { store, domain, target: t } = target();
    try {
      domain.message(t.session.id, "owner", {
        content: "Go ahead with the next part",
        attachments: [],
        requestId: "followup",
      });
      if (writer)
        store.put("sessions", {
          ...store.require("sessions", t.session.id),
          writer,
        });
      domain.updateDelivery(t.delivery.id, { status: "merged" });
      const s = store.require("sessions", t.session.id);
      assert.equal(s.archivedAt, undefined);
      assert.equal(s.writer, writer);
      if (!writer) assert.equal(domain.claim()?.session.id, s.id);
    } finally {
      store.close();
    }
  }
});

test("a merge leaves a session open while it has open sub-sessions", () => {
  const { store, domain, target: t } = target();
  try {
    const sub = domain.createSession("owner", {
      projectId: t.session.projectId,
      prompt: "Next step",
      requestId: "sub",
      mode: "build",
      intent: "edit",
      parentId: t.session.id,
    });
    // A sub-session works on its parent's source.
    assert.equal(sub.sourceId, "repo");
    assert.equal(sub.parentId, t.session.id);
    domain.updateDelivery(t.delivery.id, { status: "merged" });
    assert.equal(store.require("sessions", t.session.id).archivedAt, undefined);
    assert.equal(domain.deliveryTargets().length, 0);
    assert.ok(store.require("deliveries", t.delivery.id).mergedAt);
    // Repeated reports change nothing, and leave the merge time alone.
    const mergedAt = store.require("deliveries", t.delivery.id).mergedAt;
    assert.throws(
      () => domain.updateDelivery(t.delivery.id, { status: "merged" }),
      /moved on/,
    );
    assert.equal(store.require("deliveries", t.delivery.id).mergedAt, mergedAt);
  } finally {
    store.close();
  }
});

test("sending from an archived session restores it; other senders still restore first", () => {
  const { store, domain, target: t } = target();
  try {
    domain.updateDelivery(t.delivery.id, { status: "merged" });
    assert.ok(store.require("sessions", t.session.id).archivedAt);
    const send = (requestId: string, restore?: boolean) =>
      domain.message(t.session.id, "owner", {
        content: "Go ahead with M3",
        attachments: [],
        requestId,
        ...(restore !== undefined && { restore }),
      });
    assert.throws(() => send("refused"), /Restore this session/);
    assert.ok(store.require("sessions", t.session.id).archivedAt);
    send("restoring", true);
    const s = store.require("sessions", t.session.id);
    assert.equal(s.archivedAt, undefined);
    assert.equal(s.status, "queued");
    assert.equal(domain.claim()?.session.id, s.id);
  } finally {
    store.close();
  }
});

test("a PR merge with no queued work archives without taking an active writer", () => {
  for (const writer of [null, "agent", "owner"] as const) {
    const { store, domain, target: t } = target();
    try {
      // A turn already running took its message, so nothing is left queued.
      if (writer === "agent")
        domain.message(t.session.id, "owner", {
          content: "Discuss next steps",
          attachments: [],
          requestId: "followup",
        });
      const active = writer === "agent" ? domain.claim()! : undefined;
      if (writer === "owner")
        store.put("sessions", {
          ...store.require("sessions", t.session.id),
          writer,
        });
      domain.updateDelivery(t.delivery.id, { status: "merged" });
      const s = store.require("sessions", t.session.id);
      assert.ok(s.archivedAt);
      assert.equal(s.writer, writer);
      assert.equal(s.activeExecutionId, active?.execution.id);
      if (active) {
        domain.complete(active.execution.id, active.execution.leaseToken!, {
          status: "succeeded",
          output: "Done",
        });
        assert.ok(store.require("sessions", s.id).archivedAt);
      }
      assert.equal(domain.claim(), null);
    } finally {
      store.close();
    }
  }
});

test("unmerged delivery updates never archive the session", () => {
  for (const status of [
    "draft",
    "checks",
    "owner_review",
    "blocked",
    "closed",
  ] as const) {
    const { store, domain, target: t } = target();
    try {
      domain.updateDelivery(t.delivery.id, { status });
      assert.equal(
        store.require("sessions", t.session.id).archivedAt,
        undefined,
      );
    } finally {
      store.close();
    }
  }
});

test("checks preserve owner merge control and an altered PR revision is blocked", async () => {
  const { target: t } = target();
  const green = await observe(t, "fixture", mock());
  assert.equal(green.status, "owner_review");
  assert.equal(
    (await observe(t, "fixture", mock("b".repeat(40)))).status,
    "blocked",
  );
  const failed = await observe(t, "fixture", mock("a".repeat(40), true));
  assert.equal(failed.status, "blocked");
  assert.ok("feedback" in failed);
});
test("only owner change-request reviews feed delivery repairs", async () => {
  const { target: t } = target();
  const other = await observe(
    t,
    "fixture",
    mock("a".repeat(40), false, [
      {
        user: { login: "stranger" },
        state: "CHANGES_REQUESTED",
        commit_id: "a".repeat(40),
        body: "Do something unrelated",
        submitted_at: "2026-10-05T12:00:00Z",
      },
    ]),
  );
  assert.equal(other.status, "owner_review");
  const owner = await observe(
    t,
    "fixture",
    mock("a".repeat(40), false, [
      {
        user: { login: "owner" },
        state: "CHANGES_REQUESTED",
        commit_id: "a".repeat(40),
        body: "Fix the test",
        submitted_at: "2026-10-05T12:00:00Z",
      },
    ]),
  );
  assert.ok("feedback" in owner);
});
test("delivery feedback triggers bounded repair and requires a new exact revision review", () => {
  const { store, domain, target: t } = target();
  const d = domain.deliveryFeedback(t.delivery.id, {
    content: "CI failed",
    at: "2026-10-05T12:00:00Z",
  });
  assert.equal(d.status, "repairing");
  assert.equal(d.reviewedRevision, undefined);
  const repair = domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  domain.complete(repair.execution.id, repair.execution.leaseToken!, {
    status: "succeeded",
    output: "Repaired",
    revision: "b".repeat(40),
  });
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Reviewed",
    revision: "b".repeat(40),
    review: { passed: true, findings: [], items: [] },
  });
  const ready = store.require("deliveries", d.id);
  assert.equal(ready.status, "ready");
  assert.equal(ready.prNumber, 1);
  assert.equal(ready.reviewedRevision, "b".repeat(40));
  assert.equal(
    domain.deliveryFeedback(d.id, {
      content: "Same callback",
      at: "2026-10-05T12:00:00Z",
    }).status,
    "ready",
  );
});
test("a published PR's feedback cycle waits for the owner instead of retrying by itself", () => {
  const stops = [
    {
      name: "failed feedback repair",
      run: (domain: Domain) => {
        const repair = domain.claim()!;
        assert.equal(repair.execution.kind, "repair");
        domain.complete(repair.execution.id, repair.execution.leaseToken!, {
          status: "failed",
          output: "",
          error: "Repair crashed",
        });
      },
    },
    {
      name: "findings once the request's repairs are spent",
      run: (domain: Domain) => {
        const repair = domain.claim()!;
        const d = domain.store.require("deliveries", repair.delivery!.id);
        domain.store.put("deliveries", { ...d, repairs: 3 });
        domain.complete(repair.execution.id, repair.execution.leaseToken!, {
          status: "succeeded",
          output: "Repaired",
          revision: "b".repeat(40),
        });
        const review = domain.claim()!;
        assert.equal(review.execution.kind, "review");
        domain.complete(review.execution.id, review.execution.leaseToken!, {
          status: "succeeded",
          output: "Reviewed",
          revision: "b".repeat(40),
          ...rated({ L1: "file:1: still broken" }),
        });
      },
    },
  ];
  for (const { name, run } of stops) {
    const { store, domain, target: t } = target();
    const d = domain.deliveryFeedback(t.delivery.id, {
      content: "CI failed",
      at: "2026-10-05T12:00:00Z",
    });
    run(domain);
    const stopped = store.require("deliveries", d.id);
    assert.equal(stopped.status, "blocked", name);
    assert.equal(stopped.autoRetry, undefined, name);
    assert.equal(stopped.reviewedRevision, undefined, name);
    assert.equal(domain.claim(), null, `${name} queues nothing`);
  }
});
test("publication requires a requested, independently reviewed revision and exclusive writer", async () => {
  const { target: t } = target();
  await assert.rejects(
    publish({ revision: async () => t.delivery.reviewedRevision } as any, t, {
      access: async () => "fixture",
    } as any),
    /independently reviewed|writer/,
  );
  await assert.rejects(
    publish(
      { revision: async () => undefined } as any,
      {
        ...t,
        session: { ...t.session, writer: "delivery" },
        delivery: { ...t.delivery, status: "ready" },
      },
      { access: async () => "fixture" } as any,
    ),
    /changed after independent review/,
  );
});

test("PR descriptions include behavior and validation, and updates are limited to the published owned head", async () => {
  const { description, updateDescription } =
    await import("../server/delivery.ts");
  const { target: t } = target();
  t.delivery.summary =
    "Add an online filter to the homepage and API. Hybrid events remain excluded.";
  t.delivery.validation = [
    "go test ./... passed",
    "Anonymous API requests still require authentication",
  ];
  const body = description(t.delivery, t.session);
  assert.match(body, /## Summary/);
  assert.match(body, /Hybrid events remain excluded/);
  assert.match(body, /go test/);
  const calls: { method?: string; body?: BodyInit | null }[] = [];
  const fetcher = (async (_url: any, init?: RequestInit) => {
    calls.push({ method: init?.method, body: init?.body });
    return Response.json({
      head: { sha: t.delivery.revision, ref: t.environment.branch },
      state: "open",
    });
  }) as typeof fetch;
  await updateDescription(t, "fixture", fetcher);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "PATCH"],
  );
  assert.equal(JSON.parse(String(calls[1].body)).body, body);
  const stale = (async () =>
    Response.json({
      head: { sha: "wrong", ref: t.environment.branch },
      state: "open",
    })) as typeof fetch;
  await assert.rejects(
    updateDescription(t, "fixture", stale),
    /PR head changed/,
  );
  assert.equal(calls.length, 2);
});
test("owner review comments on an owner-authored PR are feedback, without needing /user", async () => {
  const { target: t } = target();
  const reviews = (body: string, login = "owner") => [
    {
      user: { login },
      state: "COMMENTED",
      commit_id: "a".repeat(40),
      body,
      submitted_at: "2026-10-05T12:00:00Z",
    },
  ];
  const github = (rows: any[]) =>
    (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/user")
        return new Response("Resource not accessible by integration", {
          status: 403,
        });
      if (path.endsWith("/reviews")) return Response.json(rows);
      if (path.endsWith("/check-runs"))
        return Response.json({ check_runs: [] });
      if (path.endsWith("/status")) return Response.json({ statuses: [] });
      return Response.json({
        head: { sha: "a".repeat(40) },
        user: { login: "owner" },
        state: "open",
        merged: false,
      });
    }) as typeof fetch;
  const known = { ...t, ownerLogin: "owner" };
  const comment = await observe(known, "fixture", github(reviews("Rename it")));
  assert.ok("feedback" in comment);
  assert.equal(comment.feedback, "Rename it");
  for (const rows of [reviews("Rename it", "stranger"), reviews("  ")])
    assert.equal(
      (await observe(known, "fixture", github(rows))).status,
      "owner_review",
    );
  const unknown = await observe(t, "fixture", github(reviews("Rename it")));
  assert.equal(unknown.status, "owner_review");
});
test("pull request feedback gets one automatic repair per request, however its checks change", () => {
  const { store, domain, target: t } = target();
  const checks = [{ name: "CI", status: "completed", conclusion: "failure" }];
  const failed = { content: "CI failed", checks };
  assert.equal(
    domain.deliveryFeedback(t.delivery.id, failed).status,
    "repairing",
  );
  // The repair changes nothing and its review passes the same head.
  for (const result of [
    {},
    { review: { passed: true, findings: [], items: [] } },
  ]) {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: t.delivery.reviewedRevision,
      ...result,
    });
  }
  // Neither the same failure nor another one charges a second repair.
  for (const next of [checks, [{ ...checks[0], name: "Lint" }]]) {
    store.put("deliveries", {
      ...store.require("deliveries", t.delivery.id),
      status: "draft",
    });
    const again = domain.deliveryFeedback(t.delivery.id, {
      ...failed,
      checks: next,
    });
    assert.equal(again.status, "blocked");
    assert.equal(again.error, "Automatic repair limit reached");
    assert.equal(again.repairs, 1);
    assert.equal(domain.claim(), null);
  }
});
test("a delivery runs one sequence at a time: feedback and Retry wait for its pending step", () => {
  const { store, domain, target: t } = target();
  const sid = t.session.id;
  const queued = () =>
    store.all("executions", { deliveryId: t.delivery.id, status: "queued" });
  const item = (id: string) => ({
    id,
    severity: "P1" as const,
    introduced: true,
    text: `file:${id}: bug`,
  });
  domain.retryDeliveryReview(sid, "owner", "retry");
  // CI feedback read before the Retry starts no second sequence.
  const late = domain.deliveryFeedback(t.delivery.id, { content: "CI failed" });
  assert.equal(late.status, "reviewing");
  assert.equal(late.repairs, 0);
  assert.equal(queued().length, 1);
  assert.throws(
    () => domain.retryDeliveryReview(sid, "owner", "again"),
    /queued or active work/,
  );
  const finish = (result: object) => {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "b".repeat(40),
      ...result,
    });
  };
  finish({
    review: { passed: false, findings: [], items: ["F1", "F2"].map(item) },
  });
  // A replay while the repair is queued neither charges nor blocks.
  const replay = domain.deliveryFeedback(t.delivery.id, {
    content: "CI failed",
  });
  assert.equal(replay.status, "repairing");
  assert.equal(replay.repairs, 1);
  assert.equal(queued().length, 1);
  finish({});
  finish({
    review: {
      passed: false,
      findings: [],
      items: [item("F1")],
      prior: [
        { id: "F1", status: "not-fixed" },
        { id: "F2", status: "fixed" },
      ],
    },
  });
  assert.equal(store.require("deliveries", t.delivery.id).status, "blocked");
  assert.equal(domain.claim(), null, "nothing repairs after the stop");
});
test("feedback replayed after an owner Retry stopped with its repairs unspent reopens nothing", () => {
  const { domain, target: t } = target();
  const current = domain.deliveryFeedback(t.delivery.id, {
    content: "CI failed",
  });
  assert.equal(current.status, "repairing");
  const item = {
    id: "F1",
    severity: "P1" as const,
    introduced: true,
    text: "file:1: bug",
  };
  const finish = (result: object = {}) => {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "b".repeat(40),
      ...result,
    });
  };
  const notFixed = {
    review: {
      passed: false,
      findings: [],
      items: [item],
      prior: [{ id: "F1", status: "not-fixed" as const }],
    },
  };
  finish();
  finish({ review: { passed: false, findings: [], items: [item] } });
  finish();
  finish(notFixed);
  // The owner's Retry repairs F1 itself, and its review stops the cycle
  // before spending any of its budget.
  domain.retryDeliveryReview(t.session.id, "owner", "retry");
  finish();
  finish(notFixed);
  const stopped = domain.deliveryFeedback(t.delivery.id, {
    content: "CI failed",
  });
  assert.equal(stopped.status, "blocked");
  assert.equal(stopped.repairs, 0);
  assert.equal(domain.claim(), null, "replayed feedback reopens nothing");
});
test("feedback that arrives while the session is busy is retried rather than lost", () => {
  const { store, domain, target: t } = target();
  const sid = t.session.id;
  store.put("sessions", { ...store.require("sessions", sid), writer: "owner" });
  const feedback = { content: "CI failed", at: "2026-10-05T12:00:00Z" };
  const waiting = domain.deliveryFeedback(t.delivery.id, feedback);
  assert.equal(waiting.status, "draft");
  assert.equal(waiting.lastFeedbackAt, undefined);
  assert.match(waiting.error!, /available session writer/);
  assert.equal(domain.claim(), null);
  store.put("sessions", { ...store.require("sessions", sid), writer: null });
  const repairing = domain.deliveryFeedback(t.delivery.id, feedback);
  assert.equal(repairing.status, "repairing");
  assert.equal(repairing.lastFeedbackAt, feedback.at);
  assert.equal(domain.claim()!.execution.kind, "repair");
});
test("a feedback repair the old rules queued beside an owner Retry still runs before its comment counts as handled", () => {
  const { store, domain, target: t } = target();
  domain.retryDeliveryReview(t.session.id, "owner", "retry");
  // As the old rules stored it: a one-repair budget, and PR feedback read
  // while the Retry's review was queued queues its own repair.
  store.put("deliveries", {
    ...store.require("deliveries", t.delivery.id),
    maxRepairs: 1,
    status: "draft",
  });
  const feedback = { content: "Please rename X", at: "2026-10-05T12:00:00Z" };
  assert.equal(
    domain.deliveryFeedback(t.delivery.id, feedback).status,
    "repairing",
  );
  const kinds: string[] = [];
  for (let job = domain.claim(); job; job = domain.claim()) {
    kinds.push(job.execution.kind);
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      review: { passed: true, findings: [], items: [] },
    });
  }
  // The Retry's review, which the repair replaced, doesn't run beside it.
  assert.deepEqual(kinds, ["repair", "review"]);
  const ready = store.require("deliveries", t.delivery.id);
  assert.equal(ready.status, "ready");
  assert.equal(ready.lastFeedbackAt, feedback.at);
  // Republished at the same head, the repaired comment starts nothing again.
  store.put("deliveries", { ...ready, status: "draft" });
  const again = domain.deliveryFeedback(t.delivery.id, feedback);
  assert.equal(again.status, "draft");
  assert.equal(domain.claim(), null);
});
