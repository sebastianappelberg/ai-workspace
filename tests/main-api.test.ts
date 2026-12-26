import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { promptFor } from "../server/turn-context.ts";
import { reviewVerdict } from "../server/providers.ts";
import { turnStateSchema } from "../server/protocol.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Job } from "../shared/types.ts";
import { configured, rated, ratedLines } from "./fixtures.ts";

function fixture() {
  const store = new Store(),
    domain = new Domain(store);
  configured(store);
  const project = domain.createProject("local-owner", "Test");
  store.put("projects", {
    ...project,
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: "https://github.com/owner/test",
      },
    ],
  });
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Discuss",
    requestId: "initial",
  });
  const finish = (job: Job, result: object = {}) =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  finish(domain.claim()!);
  const app = createApp(
    store,
    {
      origin: "http://localhost:3080",
      devAuth: true,
      dataDir: "/tmp/test",
      workerToken: "worker-test",
    },
    { call: async () => ({}) },
  );
  const headers = {
    origin: "http://localhost:3080",
    "content-type": "application/json",
    cookie: `${localOwnerCookie("http://localhost:3080")}=${localOwnerKey("worker-test")}`,
  };
  const request = (
    path: string,
    body: unknown,
    worker = false,
    origin = "http://localhost:3080",
  ) =>
    app.request("http://localhost:3080" + path, {
      method: "POST",
      headers: {
        ...headers,
        origin,
        ...(worker ? { authorization: "Bearer worker-test" } : {}),
      },
      body: JSON.stringify(body),
    });
  return { store, domain, project, session, finish, request, app, headers };
}

test("main merge APIs require an explicit owner request and an exact reviewed revision under the delivery writer", async () => {
  const f = fixture();
  try {
    const path = `/api/sessions/${f.session.id}/merge`;
    assert.equal(
      (await f.request(path, { requestId: "merge" }, false, "http://evil.test"))
        .status,
      403,
    );
    assert.equal((await f.request(path, {})).status, 400);
    assert.equal(
      (await f.request("/api/sessions/missing/merge", { requestId: "merge" }))
        .status,
      404,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      readOnly: true,
    });
    assert.equal((await f.request(path, { requestId: "merge" })).status, 409);
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      readOnly: false,
    });
    const created = await f.request(path, { requestId: "merge" });
    assert.equal(created.status, 201);
    const delivery = await created.json();
    assert.equal(delivery.mode, "merge_main");
    assert.equal(
      (await (await f.request(path, { requestId: "merge" })).json()).id,
      delivery.id,
    );
    const callback = `/api/worker/deliveries/${delivery.id}`;
    assert.equal((await f.request(callback + "/claim", {})).status, 401);
    assert.equal((await f.request(callback + "/claim", {}, true)).status, 409);
    const integration = f.domain.claim()!;
    const complete = `/api/worker/executions/${integration.execution.id}/complete`;
    // An unusable reuse claim never authorizes a push; it queues a fresh review.
    assert.equal(
      (
        await f.request(
          complete,
          {
            leaseToken: integration.execution.leaseToken,
            status: "succeeded",
            output: "Integrated",
            mainRevision: "c".repeat(40),
            revision: "a".repeat(40),
            conflictPaths: [],
            reusedReviewId: "missing",
          },
          true,
        )
      ).status,
      200,
    );
    assert.equal(
      f.store.require("deliveries", delivery.id).status,
      "reviewing",
    );
    const review = f.domain.claim()!;
    assert.equal(review.execution.kind, "review");
    f.finish(review, { review: { passed: true, findings: [], items: [] } });
    assert.equal(
      f.store.require("deliveries", delivery.id).reviewReused,
      false,
    );
    const squash = {
      revision: "f".repeat(40),
      mainRevision: "c".repeat(40),
      reviewedRevision: "a".repeat(40),
      date: "2026-10-17T00:00:00.000Z",
      message: "Add the feature",
    };
    const merged = {
      status: "merged",
      revision: squash.revision,
      commitUrl: `https://github.com/owner/test/commit/${squash.revision}`,
    };
    assert.equal((await f.request(callback, merged, true)).status, 409);
    const claim = await f.request(callback + "/claim", {}, true);
    assert.equal(claim.status, 200);
    const { leaseToken, commit } = await claim.json();
    // The single merge commit is named after the session's work.
    assert.equal(
      commit.subject,
      f.store.require("sessions", f.session.id).title,
    );
    // Only the lease holder reports, and only the commit it recorded first.
    assert.equal(
      (await f.request(callback, { ...merged, leaseToken }, true)).status,
      409,
    );
    assert.equal(
      (
        await f.request(
          callback + "/squash",
          {
            leaseToken,
            squash: { ...squash, reviewedRevision: "b".repeat(40) },
          },
          true,
        )
      ).status,
      409,
    );
    assert.equal(
      (await f.request(callback + "/squash", { leaseToken, squash }, true))
        .status,
      200,
    );
    assert.equal((await f.request(callback, merged, true)).status, 409);
    assert.equal(
      (
        await f.request(
          callback,
          { ...merged, leaseToken, revision: "a".repeat(40) },
          true,
        )
      ).status,
      409,
    );
    assert.equal(
      (await f.request(callback, { ...merged, leaseToken }, true)).status,
      200,
    );
    assert.equal(f.store.require("deliveries", delivery.id).status, "merged");
    assert.equal(f.store.require("sessions", f.session.id).writer, null);
    assert.ok(f.store.require("sessions", f.session.id).archivedAt);
    assert.throws(
      () =>
        f.domain.message(f.session.id, "local-owner", {
          content: "Keep going",
          attachments: [],
          requestId: "archived-followup",
        }),
      /Restore this session/,
    );
    // Restoring continues from the merged commit.
    f.domain.archive(f.session.id, "local-owner", false);
    assert.equal(
      f.store.require("sessions", f.session.id).archivedAt,
      undefined,
    );
    const environment = f.store.require("environments", f.session.id);
    assert.equal(environment.revision, squash.revision);
    assert.equal(environment.baseRevision, squash.revision);
  } finally {
    f.store.close();
  }
});

test("chat merge requests preserve Plan permissions and authorize delivery only in Build", async () => {
  const f = fixture();
  try {
    const path = `/api/sessions/${f.session.id}/messages`;
    const content = "Merge these changes into main and push to GitHub";
    const plan = await f.request(path, {
      content,
      mode: "plan",
      requestId: "plan",
    });
    assert.equal(plan.status, 201);
    assert.equal((await plan.json()).intent, "discuss");
    assert.equal(f.store.list("deliveries").length, 0);
    const discuss = f.domain.claim()!;
    assert.equal(discuss.execution.editable, false);
    f.finish(discuss);
    const build = await f.request(path, {
      content,
      mode: "build",
      requestId: "build",
    });
    assert.equal(build.status, 201);
    assert.equal((await build.json()).intent, "merge");
    const merge = f.domain.claim()!;
    assert.equal(merge.execution.kind, "integration");
    assert.equal(merge.delivery?.mode, "merge_main");
    assert.equal(f.store.list("deliveries").length, 1);
  } finally {
    f.store.close();
  }
});

test("a trusted main movement report releases publication and queues fresh integration", async () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
    });
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    const path = `/api/worker/deliveries/${d.id}`;
    const { leaseToken } = await (
      await f.request(path + "/claim", {}, true)
    ).json();
    assert.equal(
      (
        await f.request(
          path,
          { leaseToken, status: "integrating", mainRevision: "d".repeat(40) },
          true,
        )
      ).status,
      200,
    );
    assert.equal(f.store.require("sessions", f.session.id).writer, null);
    assert.equal(
      f.store.require("deliveries", d.id).reviewedRevision,
      undefined,
    );
    assert.equal(f.store.require("deliveries", d.id).leaseToken, undefined);
    assert.equal(f.domain.claim()!.execution.kind, "integration");
  } finally {
    f.store.close();
  }
});

test("a merge that stops with unresolved conflicts continues from the next Build reply", () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    const integration = f.domain.claim()!;
    f.domain.complete(
      integration.execution.id,
      integration.execution.leaseToken!,
      {
        status: "failed",
        output: "",
        error: "Provider returned no response",
        conflictPaths: ["code.txt"],
      },
    );
    const blocked = f.store.require("deliveries", d.id);
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(blocked.conflictPaths, ["code.txt"]);
    assert.match(blocked.error!, /Merge conflicts remain/);
    f.domain.message(f.session.id, "local-owner", {
      content: "Keep both versions of the label",
      attachments: [],
      requestId: "reply",
      mode: "build",
    });
    const next = f.domain.claim()!;
    assert.equal(next.execution.kind, "integration");
    assert.equal(next.execution.integrationReply, true);
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
  } finally {
    f.store.close();
  }
});

test("merging code already on main replies without queuing integration until it changes", () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
    });
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "merged",
    });
    assert.equal(
      f.domain.requestMerge(f.session.id, "local-owner", "again").id,
      d.id,
    );
    const m = f.domain.message(f.session.id, "local-owner", {
      content: "Merge this into main",
      attachments: [],
      requestId: "chat",
      mode: "build",
    });
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.list("deliveries").length, 1);
    assert.equal(f.store.require("messages", m.id).state, "complete");
    assert.match(
      f.store.list("messages", { sessionId: f.session.id }).at(-1)!.content,
      /Already on main at `aaaaaaa`/,
    );
    f.domain.message(f.session.id, "local-owner", {
      content: "Keep going",
      attachments: [],
      requestId: "edit",
      mode: "build",
    });
    f.finish(f.domain.claim()!, { revision: "e".repeat(40) });
    assert.notEqual(
      f.domain.requestMerge(f.session.id, "local-owner", "changed").id,
      d.id,
    );
    assert.equal(f.domain.claim()!.execution.kind, "integration");
  } finally {
    f.store.close();
  }
});

test("a failed integration on a master repository leaves turns runnable, and the retry learns and shows master", async () => {
  const f = fixture();
  try {
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      sourceId: "repo",
    });
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      autoRetry: "spent",
    });
    const failed = f.domain.claim()!;
    assert.equal(failed.execution.kind, "integration");
    f.domain.complete(failed.execution.id, failed.execution.leaseToken!, {
      status: "failed",
      output: "",
      error: "fatal: couldn't find remote ref refs/heads/main",
    });
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    // The blocked merge does not stop ordinary work in the session.
    f.domain.message(f.session.id, "local-owner", {
      content: "Fix the README",
      attachments: [],
      requestId: "edit",
      mode: "build",
    });
    const turn = f.domain.claim()!;
    assert.equal(turn.execution.kind, "turn");
    assert.equal(turn.execution.deliveryId, undefined);
    f.finish(turn);
    f.domain.retryDeliveryReview(f.session.id, "local-owner", "retry");
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    const evidence = await f.request(
      `/api/worker/executions/${integration.execution.id}/evidence`,
      {
        leaseToken: integration.execution.leaseToken,
        integration: {
          baseBranch: "master",
          mainRevision: "c".repeat(40),
          conflictPaths: [],
        },
      },
      true,
    );
    assert.equal(evidence.status, 200);
    assert.equal(f.store.require("deliveries", d.id).baseBranch, "master");
    assert.match(
      promptFor({
        ...integration,
        delivery: f.store.require("deliveries", d.id),
      }),
      /integrating and pushing to GitHub master\./,
    );
    assert.equal(
      f.store.require("projects", f.project.id).sources[0].defaultBranch,
      "master",
    );
    // Editing the project's repositories keeps the learned branch.
    const patched = await f.app.request(
      `http://localhost:3080/api/projects/${f.project.id}`,
      {
        method: "PATCH",
        headers: f.headers,
        body: JSON.stringify({
          sources: [
            {
              id: "repo",
              name: "owner/test",
              profile: "git_source",
              remote: "https://github.com/owner/test",
            },
          ],
        }),
      },
    );
    assert.equal(patched.status, 200);
    assert.equal(
      f.store.require("projects", f.project.id).sources[0].defaultBranch,
      "master",
    );
    f.finish(integration, { mainRevision: "c".repeat(40), conflictPaths: [] });
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "merged",
    });
    f.domain.message(f.session.id, "local-owner", {
      content: "Merge this into main",
      attachments: [],
      requestId: "chat",
      mode: "build",
    });
    assert.match(
      f.store.list("messages", { sessionId: f.session.id }).at(-1)!.content,
      /Already on master at `aaaaaaa`/,
    );
    f.domain.message(f.session.id, "local-owner", {
      content: "Keep going",
      attachments: [],
      requestId: "more",
      mode: "build",
    });
    f.finish(f.domain.claim()!, { revision: "e".repeat(40) });
    f.domain.requestMerge(f.session.id, "local-owner", "changed");
    const next = f.domain.claim()!;
    assert.equal(next.execution.kind, "integration");
    assert.match(
      f.store.require("messages", next.execution.messageId).content,
      /Integrate the latest GitHub master.*push directly to master/,
    );
  } finally {
    f.store.close();
  }
});

test("a cloned default branch fills in an unknown repository branch, and only a merge's lookup replaces it", async () => {
  const f = fixture();
  try {
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      sourceId: "repo",
    });
    const branch = () =>
      f.store.require("projects", f.project.id).sources[0].defaultBranch;
    f.domain.message(f.session.id, "local-owner", {
      content: "Look around",
      attachments: [],
      requestId: "look",
      mode: "build",
    });
    const turn = f.domain.claim()!;
    const evidence = (body: object) =>
      f.request(
        `/api/worker/executions/${turn.execution.id}/evidence`,
        { leaseToken: turn.execution.leaseToken, ...body },
        true,
      );
    assert.equal((await evidence({ defaultBranch: "master" })).status, 200);
    assert.equal(branch(), "master");
    // A later clone of a stale copy never overrides what is known.
    assert.equal((await evidence({ defaultBranch: "trunk" })).status, 200);
    assert.equal(branch(), "master");
    assert.equal((await evidence({ defaultBranch: "-x" })).status, 400);
    f.finish(turn);
    f.domain.requestMerge(f.session.id, "local-owner", "merge");
    const integration = f.domain.claim()!;
    assert.match(
      f.store.require("messages", integration.execution.messageId).content,
      /Integrate the latest GitHub master/,
    );
    await f.request(
      `/api/worker/executions/${integration.execution.id}/evidence`,
      {
        leaseToken: integration.execution.leaseToken,
        integration: {
          baseBranch: "trunk",
          mainRevision: "c".repeat(40),
          conflictPaths: [],
        },
      },
      true,
    );
    assert.equal(branch(), "trunk");
  } finally {
    f.store.close();
  }
});

test("retrying a merge with open findings integrates, repairs them, and only then reviews", async () => {
  const f = fixture();
  try {
    const first = ["code.ts:1: wrong filter", "code.test.ts: missing case"];
    // The re-review rates the same two again, so they stay open.
    const again = { L1: first[0], L2: first[1] };
    const open = ratedLines(again);
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      autoRetry: "spent",
    });
    const clean = { mainRevision: "c".repeat(40), conflictPaths: [] };
    f.finish(f.domain.claim()!, clean);
    f.finish(f.domain.claim()!, rated({ L1: first[0], L2: first[1] }));
    const repair = f.domain.claim()!;
    assert.equal(repair.execution.kind, "repair");
    f.finish(repair);
    f.finish(f.domain.claim()!, rated(again, ["L1", "L2"]));
    const blocked = f.store.require("deliveries", d.id);
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(blocked.findings, open);
    // The owner's "Retry merge to main".
    const retried = await f.request(
      `/api/sessions/${f.session.id}/delivery/review`,
      { requestId: "retry" },
    );
    assert.equal(retried.status, 200);
    assert.deepEqual(f.store.require("deliveries", d.id).findings, open);
    const kinds: string[] = [];
    const integration = f.domain.claim()!;
    kinds.push(integration.execution.kind);
    assert.match(
      f.store.require("messages", integration.execution.messageId).content,
      /repair the findings the last independent review left open/,
    );
    // Main did not move: the code is identical, but the repair still runs.
    f.finish(integration, clean);
    const retryRepair = f.domain.claim()!;
    kinds.push(retryRepair.execution.kind);
    assert.equal(retryRepair.execution.editable, true);
    assert.equal(
      retryRepair.execution.parentExecutionId,
      integration.execution.id,
    );
    const instructions = f.store.require(
      "messages",
      retryRepair.execution.messageId,
    ).content;
    assert.match(instructions, /Check that each still applies/);
    const [firstRound, lastRound] = blocked.rounds!;
    assert.ok(instructions.includes(lastRound.artifactVersion!));
    assert.ok(!instructions.includes(firstRound.artifactVersion!));
    for (const finding of open) assert.ok(instructions.includes(finding));
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    assert.equal(f.store.require("deliveries", d.id).repairs, 0);
    f.finish(retryRepair, { revision: "b".repeat(40) });
    assert.deepEqual(f.store.require("deliveries", d.id).findings, []);
    // The normal loop follows: review, one automatic repair, review again.
    const review = f.domain.claim()!;
    kinds.push(review.execution.kind);
    assert.deepEqual(kinds, ["integration", "repair", "review"]);
    f.finish(review, {
      revision: "b".repeat(40),
      ...rated({ F9: "code.ts:9: new defect" }, ["L1", "L2"]),
    });
    const automatic = f.domain.claim()!;
    assert.equal(automatic.execution.kind, "repair");
    assert.equal(f.store.require("deliveries", d.id).repairs, 1);
    f.finish(automatic, { revision: "e".repeat(40) });
    const verification = f.domain.claim()!;
    assert.equal(verification.execution.kind, "review");
    f.finish(verification, {
      revision: "e".repeat(40),
      ...rated({}, ["F9"]),
    });
    const ready = f.store.require("deliveries", d.id);
    assert.equal(ready.status, "ready");
    assert.equal(ready.reviewedRevision, "e".repeat(40));
    assert.deepEqual(ready.findings, []);
  } finally {
    f.store.close();
  }
});

test("a merge's three converging repairs stay spent when main moves on", () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    const kinds: string[] = [];
    const next = (result: object = {}) => {
      const job = f.domain.claim()!;
      kinds.push(job.execution.kind);
      f.finish(job, result);
    };
    const review = (ids: string[], open: string[] = []) =>
      rated(Object.fromEntries(ids.map((id) => [id, `code.ts:${id}`])), open);
    // 4, 3, 2 and 0 blockers: each review accounts for the ones before.
    const rounds = [
      ["F1", "F2", "F3", "F4"],
      ["F5", "F6", "F7"],
      ["F8", "F9"],
      [],
    ];
    next({ mainRevision: "c".repeat(40), conflictPaths: [] });
    rounds.forEach((ids, i) => {
      if (i) next();
      next(review(ids, rounds[i - 1]));
    });
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    // Main moving on is not a new request: a new blocker gets no fourth repair.
    f.domain.reintegrateMain(d.id, "d".repeat(40));
    next({ mainRevision: "d".repeat(40), conflictPaths: [] });
    next(review(["F10"]));
    assert.deepEqual(kinds, [
      "integration",
      "review",
      "repair",
      "review",
      "repair",
      "review",
      "repair",
      "review",
      "integration",
      "review",
    ]);
    const stopped = f.store.require("deliveries", d.id);
    assert.equal(stopped.status, "blocked");
    assert.match(stopped.error!, /remain after 3 automatic repairs/);
    assert.deepEqual(stopped.findings, ratedLines({ F10: "code.ts:F10" }));
    assert.equal(f.domain.claim(), null, "a stopped cycle waits for the owner");
  } finally {
    f.store.close();
  }
});

test("a merge's conflicts and questions wait for the owner instead of retrying", () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    const integration = f.domain.claim()!;
    f.domain.complete(
      integration.execution.id,
      integration.execution.leaseToken!,
      {
        status: "failed",
        output: "",
        error: "Could not finish resolving",
        conflictPaths: ["code.ts"],
      },
    );
    const stopped = f.store.require("deliveries", d.id);
    assert.equal(stopped.status, "blocked");
    assert.deepEqual(stopped.conflictPaths, ["code.ts"]);
    assert.equal(stopped.autoRetry, undefined);
    assert.equal(f.domain.claim(), null);
  } finally {
    f.store.close();
  }
});

test("a retry repairs open findings after a conflicted integration the owner's reply finishes", () => {
  const f = fixture();
  try {
    const first = ["code.ts:1: wrong filter"];
    const open = ratedLines({ L1: first[0] });
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      autoRetry: "spent",
    });
    const clean = { mainRevision: "c".repeat(40), conflictPaths: [] };
    f.finish(f.domain.claim()!, clean);
    f.finish(f.domain.claim()!, rated({ L1: first[0] }));
    f.finish(f.domain.claim()!);
    f.finish(f.domain.claim()!, rated({ L1: first[0] }, ["L1"]));
    f.domain.retryDeliveryReview(f.session.id, "local-owner", "retry");
    f.finish(f.domain.claim()!, {
      mainRevision: "d".repeat(40),
      conflictPaths: ["code.ts"],
      question: true,
    });
    const waiting = f.store.require("deliveries", d.id);
    assert.equal(waiting.status, "awaiting_input");
    assert.deepEqual(waiting.findings, open);
    f.domain.message(f.session.id, "local-owner", {
      content: "Keep main's label",
      attachments: [],
      requestId: "reply",
      mode: "build",
    });
    const reply = f.domain.claim()!;
    assert.equal(reply.execution.kind, "integration");
    f.finish(reply, { mainRevision: "d".repeat(40), conflictPaths: [] });
    const repair = f.domain.claim()!;
    assert.equal(repair.execution.kind, "repair");
    assert.ok(
      f.store
        .require("messages", repair.execution.messageId)
        .content.includes(open[0]),
    );
  } finally {
    f.store.close();
  }
});

test("a retry without open findings integrates and reviews as before, and handled findings are not repaired again", () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "local-owner", "merge");
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      autoRetry: "spent",
    });
    const clean = { mainRevision: "c".repeat(40), conflictPaths: [] };
    f.finish(f.domain.claim()!, clean);
    f.finish(f.domain.claim()!, rated({ L1: "code.ts:1: bug" }));
    f.finish(f.domain.claim()!);
    f.finish(f.domain.claim()!, rated({ L1: "code.ts:1: bug" }, ["L1"]));
    f.domain.retryDeliveryReview(f.session.id, "local-owner", "first");
    f.finish(f.domain.claim()!, clean);
    f.finish(f.domain.claim()!, { revision: "b".repeat(40) });
    // The review after the retry's repair stops before reporting.
    const review = f.domain.claim()!;
    assert.equal(review.execution.kind, "review");
    f.domain.complete(review.execution.id, review.execution.leaseToken!, {
      status: "failed",
      output: "",
      error: "Provider returned no response",
    });
    const stopped = f.store.require("deliveries", d.id);
    assert.equal(stopped.status, "blocked");
    assert.deepEqual(stopped.findings, []);
    f.domain.retryDeliveryReview(f.session.id, "local-owner", "second");
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    assert.match(
      f.store.require("messages", integration.execution.messageId).content,
      /reuse a passing review for unchanged code/,
    );
    f.finish(integration, { ...clean, revision: "b".repeat(40) });
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a review's rated items survive the worker's completion and saved turn state", async () => {
  const f = fixture();
  try {
    const requested = await f.request(
      `/api/sessions/${f.session.id}/review-fix`,
      { requestId: "rated" },
    );
    assert.equal(requested.status, 201);
    const review = f.domain.claim()!;
    assert.equal(review.execution.kind, "review");
    // What the worker parses from the reviewer's output, as it sends it.
    const verdict = reviewVerdict(
      JSON.stringify({
        items: [
          {
            id: "F1",
            severity: "P2",
            introduced: true,
            text: `app.ts:3: ${"slow ".repeat(2000)}`,
          },
        ],
        notes: ["Checks passed"],
      }),
    )!;
    assert.equal(verdict.passed, true);
    assert.equal(verdict.items![0].text.length, 4800);
    const result = {
      status: "succeeded",
      output: "{}",
      revision: "a".repeat(40),
      review: verdict,
    };
    // A recovered attempt reuses its saved result, so the turn state keeps it.
    assert.deepEqual(
      turnStateSchema.parse({ result }).result?.review?.items,
      verdict.items,
    );
    const complete = await f.request(
      `/api/worker/executions/${review.execution.id}/complete`,
      { leaseToken: review.execution.leaseToken, ...result },
      true,
    );
    assert.equal(complete.status, 200);
    const stored = f.store
      .latestArtifacts(f.session.id)
      .filter((a) => a.kind === "review")
      .at(-1)!;
    assert.deepEqual(JSON.parse(stored.content).items, verdict.items);
    assert.deepEqual(reviewVerdict(stored.content), verdict);
  } finally {
    f.store.close();
  }
});
