import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { turnFollow, turnMain } from "../server/turn.ts";
import { setup } from "./api-fixture.ts";

test("review-and-fix APIs enforce ownership, writer locks, request deduplication and read-only mode", async (t) => {
  const { request, domain, session, store } = setup(t);
  const job = domain.claim()!;
  const path = `/api/sessions/${session.id}/review-fix`;
  assert.equal(
    (await request(path, "POST", { requestId: "busy" })).status,
    409,
  );
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.equal(
    (await request(path, "POST", { requestId: "locked" })).status,
    409,
  );
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: false,
    writer: "owner",
  });
  assert.equal(
    (await request(path, "POST", { requestId: "writer" })).status,
    409,
  );
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: null,
  });
  assert.equal((await request(path, "POST", {})).status, 400);
  const response = await request(path, "POST", { requestId: "cycle" });
  assert.equal(response.status, 201);
  assert.deepEqual(
    await (await request(path, "POST", { requestId: "cycle" })).json(),
    await response.json(),
  );
  assert.equal(
    (await request(path, "POST", { requestId: "overlap" })).status,
    409,
  );
  assert.equal(
    (
      await request("/api/sessions/missing/review-fix", "POST", {
        requestId: "cycle",
      })
    ).status,
    404,
  );
  assert.equal(store.list("deliveries").length, 0);
});

test("a session's diff names the change its latest delivery merged to main, and only that", async (t) => {
  const { request, session, store, calls } = setup(t);
  const read = async () => {
    const response = await request(`/api/sessions/${session.id}/diff`);
    assert.equal(response.status, 200);
    return calls.findLast((c) => c.op === "diff").input;
  };
  assert.deepEqual(await read(), {});
  const squash = {
    revision: "b".repeat(40),
    mainRevision: "a".repeat(40),
    reviewedRevision: "c".repeat(40),
    date: new Date().toISOString(),
    message: "Feature",
  };
  const delivery = store.put("deliveries", {
    ...entity(),
    projectId: session.projectId,
    sessionId: session.id,
    requestedBy: "local-owner",
    mode: "merge_main",
    status: "ready",
    findings: [],
    repairs: 0,
    maxRepairs: 1,
    squash,
  });
  // Recorded before the push, the commit isn't on main yet.
  assert.deepEqual(await read(), {});
  store.put("deliveries", { ...delivery, status: "merged" });
  const delivered = { from: squash.mainRevision, to: squash.revision };
  assert.deepEqual(await read(), { delivered });
  // Archiving keeps it.
  const archived = await request(`/api/sessions/${session.id}`, "PATCH", {
    archived: true,
  });
  assert.equal(archived.status, 200);
  assert.deepEqual(await read(), { delivered });
});

test("only an explicitly requested delivery can claim publication and stale reviews cannot publish", async (t) => {
  const { request, domain, session, store } = setup(t);
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "local-owner"),
    review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Review",
    revision: "a".repeat(40),
    review: { passed: true, findings: [], items: [] },
  });
  const worker = { Authorization: "Bearer worker-test-secret" };
  const claim = await request(
    `/api/worker/deliveries/${d.id}/claim`,
    "POST",
    {},
    worker,
  );
  assert.equal(claim.status, 200);
  const { leaseToken } = await claim.json();
  assert.equal(store.require("sessions", session.id).writer, "delivery");
  // A second claim, or a report without the publication's lease, is refused.
  assert.equal(
    (await request(`/api/worker/deliveries/${d.id}/claim`, "POST", {}, worker))
      .status,
    409,
  );
  const publish = (body: object) =>
    request(
      `/api/worker/deliveries/${d.id}`,
      "POST",
      {
        status: "draft",
        prUrl: "https://github.com/example/app/pull/1",
        ...body,
      },
      worker,
    );
  assert.equal((await publish({ revision: "a".repeat(40) })).status, 409);
  assert.equal(
    (await publish({ leaseToken, revision: "b".repeat(40) })).status,
    409,
  );
  assert.equal(
    (await publish({ leaseToken, revision: "a".repeat(40) })).status,
    200,
  );
  assert.equal(store.require("sessions", session.id).writer, null);
  assert.equal(store.require("deliveries", d.id).leaseToken, undefined);
  // The owner's view never carries a lease.
  const view = await (await request(`/api/sessions/${session.id}`)).json();
  assert.equal(view.delivery.leaseToken, undefined);
});

test("publication renews its lease, and PR summary updates never change delivery status or writer", async (t) => {
  const { request, domain, session, store } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "local-owner"),
    review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Review",
    revision: "a".repeat(40),
    review: { passed: true, findings: [], items: [] },
  });
  const heartbeat = `/api/worker/deliveries/${d.id}/heartbeat`;
  assert.equal(
    (await request(heartbeat, "POST", { leaseToken: "none" }, worker)).status,
    409,
  );
  const { leaseToken } = await (
    await request(`/api/worker/deliveries/${d.id}/claim`, "POST", {}, worker)
  ).json();
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    leaseExpiresAt: new Date(Date.now() + 1000).toISOString(),
  });
  assert.equal(
    (await request(heartbeat, "POST", { leaseToken: "other" }, worker)).status,
    409,
  );
  assert.equal(
    (await request(heartbeat, "POST", { leaseToken }, worker)).status,
    200,
  );
  assert.ok(
    Date.parse(store.require("deliveries", d.id).leaseExpiresAt!) >
      Date.now() + 60_000,
  );
  const update = (body: unknown) =>
    request(`/api/worker/deliveries/${d.id}`, "POST", body, worker);
  assert.equal(
    (await update({ descriptionUpdateRequested: false, error: "x" })).status,
    400,
  );
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    descriptionUpdateRequested: true,
    descriptionError: "Earlier failure",
  });
  assert.equal(
    (await update({ descriptionUpdateRequested: false })).status,
    200,
  );
  const after = store.require("deliveries", d.id);
  assert.equal(after.status, "ready");
  assert.equal(after.descriptionUpdateRequested, false);
  assert.equal(after.descriptionError, undefined);
  assert.equal(store.require("sessions", session.id).writer, "delivery");
  assert.equal(store.require("deliveries", d.id).leaseToken, leaseToken);
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    status: "reviewing",
  });
  assert.equal(
    (
      await update({
        descriptionUpdateRequested: false,
        descriptionError: "PR head changed",
      })
    ).status,
    200,
  );
  assert.equal(store.require("deliveries", d.id).status, "reviewing");
});

test("a turn's update notice commits with the follow report that moves the agent's baseline", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const job = domain.claim()!;
  const a = "a".repeat(40),
    b = "b".repeat(40);
  const main = {
    branch: "main",
    revision: b,
    since: a,
    commits: 1,
    untrustedCommitSubjects: ["Change server"],
    areas: [{ path: "server/", files: 1 }],
    status: "updated" as const,
  };
  const follow = {
    sourceId: "repo",
    branch: "main",
    status: "current",
    seenRevision: b,
    revision: b,
    moved: { from: a, to: b, commits: 1 },
    reported: true,
    at: "2026-11-13T00:00:00.000Z",
  };
  const send = (turn: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/evidence`,
      "POST",
      { leaseToken: job.execution.leaseToken, follow, turn },
      { Authorization: "Bearer worker-test-secret" },
    );
  // A notice the store can't keep is refused with the report, which then
  // leaves the baseline where it was.
  assert.equal((await send({ followed: true, main: { bad: 1 } })).status, 400);
  assert.equal(
    store.require("environments", session.id).upstream?.reportedRevision,
    undefined,
  );
  assert.equal((await send({ followed: true, main })).status, 200);
  assert.equal(
    store.require("environments", session.id).upstream?.reportedRevision,
    b,
  );
  // The worker's response is lost here: the recovered attempt, from what was
  // stored, doesn't follow again and tells the agent the same.
  const saved = domain.turnOf(store.require("executions", job.execution.id));
  assert.equal(saved.followed, true);
  assert.equal(turnFollow(job.follow, saved), undefined);
  assert.deepEqual(
    turnMain(job.follow, undefined, saved.main, undefined),
    main,
  );
});

test("claims carry the follow policy, and a follow report records upstream, the update checkpoints and invalidates reviews", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const job = domain.claim()!;
  // The opening message is a Plan turn: it follows, deferring conflicts.
  assert.deepEqual(job.follow, { code: "follow", conflicts: "defer" });
  const a = "a".repeat(40),
    b = "b".repeat(40);
  store.put("deliveries", {
    ...entity(),
    projectId: project.id,
    sessionId: session.id,
    requestedBy: "local-owner",
    mode: "merge_main",
    status: "blocked",
    reviewedRevision: a,
    findings: [],
    repairs: 0,
    maxRepairs: 1,
  });
  const r = await request(
    `/api/worker/executions/${job.execution.id}/evidence`,
    "POST",
    {
      leaseToken: job.execution.leaseToken,
      follow: {
        sourceId: "repo",
        branch: "trunk",
        status: "current",
        seenRevision: b,
        revision: b,
        moved: { from: a, to: b, commits: 3 },
        reported: true,
        at: "2026-11-13T00:00:00.000Z",
        checkpoints: [
          {
            revision: b,
            label: "Updated to trunk bbbbbbb (+3 commits)",
            baseRevision: b,
            update: {
              branch: "trunk",
              from: a,
              to: b,
              commits: 3,
              kind: "after",
            },
          },
        ],
      },
    },
    { Authorization: "Bearer worker-test-secret" },
  );
  assert.equal(r.status, 200);
  const environment = store.require("environments", session.id);
  assert.equal(environment.upstream?.status, "current");
  assert.equal(environment.upstream?.reportedRevision, b);
  assert.equal(environment.upstream?.lastUpdate?.commits, 3);
  assert.equal(environment.baseRevision, b);
  const cp = store.recent("checkpoints", session.id, 1)[0];
  assert.equal(cp.update?.kind, "after");
  assert.equal(cp.baseRevision, b);
  // The repository learned its default branch from the remote.
  assert.equal(
    store.require("projects", project.id).sources[0].defaultBranch,
    "trunk",
  );
  // Moved code means the reviewed delivery no longer matches.
  const d = store.all("deliveries", { sessionId: session.id })[0];
  assert.equal(d.reviewedRevision, undefined);
});

test("a draft PR's resolving step that ends without a question but leaves conflicts stays blocked, without an automatic retry", async (t) => {
  const { domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  store.put("environments", {
    ...store.require("environments", session.id),
    upstream: {
      sourceId: "repo",
      branch: "main",
      status: "conflicted",
      conflictPaths: ["code.txt"],
    },
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  const step = domain.claim()!;
  assert.equal(step.follow?.code, "resolve");
  domain.complete(step.execution.id, step.execution.leaseToken!, {
    status: "succeeded",
    output: "Left them",
  });
  const delivery = store.require("deliveries", d.id);
  assert.equal(delivery.status, "blocked");
  assert.equal(delivery.autoRetry, undefined);
  assert.match(delivery.error!, /Conflicts from updating to main remain/);
  assert.equal(
    store.all("executions", { sessionId: session.id, status: "queued" }).length,
    0,
  );
});

test("a draft PR with a conflicted update to main resolves it in a scoped step before its review", async (t) => {
  const { domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const conflicted = (paths?: string[]) =>
    store.put("environments", {
      ...store.require("environments", session.id),
      upstream: paths
        ? {
            sourceId: "repo",
            branch: "main",
            status: "conflicted",
            conflictPaths: paths,
          }
        : { sourceId: "repo", branch: "main", status: "current" },
    });
  conflicted(["code.txt"]);
  const d = domain.requestDelivery(session.id, "local-owner");
  assert.equal(d.status, "repairing");
  const step = domain.claim()!;
  assert.equal(step.execution.kind, "repair");
  assert.equal(step.follow?.code, "resolve");
  assert.match(
    step.messages.at(-1)!.content,
    /resolve the merge conflicts left by updating this session to main \(code\.txt\)/,
  );
  // Conflicts left unresolved stop the delivery instead of reviewing.
  domain.complete(step.execution.id, step.execution.leaseToken!, {
    status: "succeeded",
    output: "Needs a decision",
    question: true,
  });
  let delivery = store.require("deliveries", d.id);
  assert.equal(delivery.status, "blocked");
  assert.match(
    delivery.error!,
    /Conflicts from updating to main remain.*code\.txt/,
  );
  assert.equal(
    store.all("executions", { sessionId: session.id, status: "queued" }).length,
    0,
  );
  // A retry runs the resolving step again; once resolved, the review follows.
  domain.retryDeliveryReview(session.id, "local-owner", "retry-1");
  const again = domain.claim()!;
  assert.equal(again.execution.kind, "repair");
  assert.equal(again.follow?.code, "resolve");
  conflicted();
  domain.complete(again.execution.id, again.execution.leaseToken!, {
    status: "succeeded",
    output: "Resolved",
    revision: "c".repeat(40),
  });
  delivery = store.require("deliveries", d.id);
  assert.equal(delivery.status, "reviewing");
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.follow?.code, "skip");
});

test("merge review and automatic merge are owner settings of ordinary projects", async (t) => {
  const { request, domain, project, store } = setup(t);
  // A project that never set them reviews and waits for the Merge button.
  assert.equal(project.reviewBeforeMerge, undefined);
  assert.equal(project.autoMerge, undefined);
  const saved = await request(`/api/projects/${project.id}`, "PATCH", {
    reviewBeforeMerge: false,
    autoMerge: true,
  });
  assert.equal(saved.status, 200);
  const after = store.require("projects", project.id);
  assert.equal(after.reviewBeforeMerge, false);
  assert.equal(after.autoMerge, true);
  // Other edits leave them as they are.
  await request(`/api/projects/${project.id}`, "PATCH", { name: "Notes" });
  assert.equal(store.require("projects", project.id).reviewBeforeMerge, false);
  assert.equal(store.require("projects", project.id).autoMerge, true);
  const workspace = domain.workspace("local-owner");
  assert.equal(
    (
      await request(`/api/projects/${workspace.id}`, "PATCH", {
        autoMerge: true,
      })
    ).status,
    400,
  );
});
