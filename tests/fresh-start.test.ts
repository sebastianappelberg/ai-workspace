// A continuing session starts a new native conversation at events in its work,
// and the new conversation can carry on from the session's durable state alone.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import {
  coldAfterMs,
  freshReason,
  fullContext,
} from "../server/fresh-start.ts";
import { contextFor, promptFor } from "../server/turn-context.ts";
import { freshStartLine } from "../shared/usage.ts";
import { turn as workerTurn } from "./turn-fixture.ts";
import type { Job, TokenUsage } from "../shared/types.ts";
import { config, configured, model } from "./fixtures.ts";

const owner = "owner";
const usage = (closing: number): TokenUsage => ({
  input: 0,
  cacheRead: closing,
  cacheWrite: 0,
  output: 10,
  reasoning: 0,
  calls: 1,
  peakContext: closing,
  closing,
});
function setup(workspace = false) {
  const domain = new Domain(new Store()),
    store = domain.store;
  configured(store);
  const project = workspace
    ? domain.workspace(owner)
    : domain.createProject(owner, "Project");
  if (!workspace) {
    project.sources = [
      {
        id: "repo",
        name: "owner/app",
        profile: "git_source",
        remote: "https://github.com/owner/app",
      },
    ];
    store.put("projects", project);
  }
  const session = domain.createSession(owner, {
    projectId: project.id,
    ...(workspace ? {} : { sourceId: "repo" }),
    prompt: "Start",
    requestId: "start",
    model: model("claude"),
    mode: "build",
  });
  /** Runs a claimed turn to the end under a native conversation. */
  const finish = (job: Job, native: string, closing = 1000) => {
    domain.saveTurn(job.execution.id, job.execution.leaseToken!, {
      native: { harness: job.execution.harness, id: native },
      context: {
        messageIds: job.messages.map((m) => m.id),
        artifactIds: job.artifacts.map((a) => a.id),
      },
    });
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: `Reply in ${native}`,
      usage: usage(closing),
    });
  };
  const next = (content: string, mode: "plan" | "build" = "build") => {
    domain.message(session.id, owner, {
      content,
      attachments: [],
      requestId: content,
      mode,
    });
    return domain.claim()!;
  };
  /** Rewrites a record as it is; `put` would stamp its update time as now. */
  const rewrite = (
    kind: "executions" | "messages",
    record: { id: string; updatedAt: string },
  ) =>
    store.db
      .prepare("UPDATE records SET data=? WHERE kind=? AND id=?")
      .run(JSON.stringify(record), kind, record.id);
  /** Moves the session's runs and their replies into the past. */
  const age = (ms: number) => {
    const at = new Date(Date.now() - ms).toISOString();
    for (const e of store.all("executions", { sessionId: session.id })) {
      rewrite("executions", {
        ...e,
        updatedAt: at,
        ...(e.ranAt && { ranAt: at }),
      });
      const reply = store.get("messages", `reply-${e.id}`);
      if (reply) rewrite("messages", { ...reply, updatedAt: at });
    }
  };
  /** Turns the session's runs into records saved before they had `ranAt`. */
  const legacy = () => {
    for (const e of store.all("executions", { sessionId: session.id })) {
      const { ranAt, ...old } = e;
      rewrite("executions", old);
    }
  };
  /** Saves a finished run unchanged, as a data migration does. */
  const resave = (job: Job) =>
    store.put("executions", store.require("executions", job.execution.id));
  const merged = () => {
    const d = domain.requestDelivery(session.id, owner, undefined, "draft_pr");
    const review = domain.claim()!;
    domain.complete(review.execution.id, review.execution.leaseToken!, {
      status: "succeeded",
      output: "Reviewed",
      revision: "a".repeat(40),
      review: { passed: true, findings: [] },
    });
    store.put("deliveries", {
      ...store.require("deliveries", d.id),
      prNumber: 1,
      prUrl: "https://github.com/owner/app/pull/1",
      status: "draft" as const,
      revision: "a".repeat(40),
    });
    domain.updateDelivery(d.id, { status: "merged" });
    return store.require("deliveries", d.id);
  };
  const setHarness = (harness: "codex" | "claude") =>
    store.put("sessions", {
      ...store.require("sessions", session.id),
      model: model(harness),
    });
  const summary = (content: string, remaining?: string) =>
    domain.systemArtifact(store.require("sessions", session.id), "summary", {
      kind: "summary",
      name: "Session summary",
      mime: "text/markdown",
      content,
      ...(remaining && { remaining }),
    });
  return {
    domain,
    store,
    session,
    finish,
    next,
    age,
    legacy,
    resave,
    merged,
    setHarness,
    summary,
  };
}

const quiet = {
  harness: "claude" as "claude" | "codex",
  editable: true,
  workspace: false,
  lastRunAt: new Date(1_000_000_000_000).toISOString(),
  lastRunEditable: true,
  contextTokens: 900_000,
  otherProviderSince: false,
  now: 1_000_000_000_000 + 60_000,
};
test("each rule starts a new conversation only at its event, and size alone never does", () => {
  const cases: [string, Partial<typeof quiet & { mergedAt: string }>, any][] = [
    ["warm and very full resumes", {}, undefined],
    [
      "merged since the last run",
      {
        mergedAt: new Date(quiet.now).toISOString(),
        contextTokens: 10,
      },
      "merged",
    ],
    [
      "merged before the last run",
      { mergedAt: new Date(0).toISOString() },
      undefined,
    ],
    [
      "another provider ran since",
      { otherProviderSince: true, contextTokens: 10 },
      "provider",
    ],
    [
      "cold and full",
      {
        now: Date.parse(quiet.lastRunAt) + coldAfterMs,
        contextTokens: fullContext,
      },
      "cold",
    ],
    [
      "not quite cold",
      { now: Date.parse(quiet.lastRunAt) + coldAfterMs - 1 },
      undefined,
    ],
    [
      "cold under the size",
      {
        now: Date.parse(quiet.lastRunAt) + coldAfterMs,
        contextTokens: fullContext - 1,
      },
      undefined,
    ],
    [
      "cold on Codex, whose cache is unknown",
      { harness: "codex", now: Date.parse(quiet.lastRunAt) + coldAfterMs },
      undefined,
    ],
    [
      "cold in a Workspace session",
      { workspace: true, now: Date.parse(quiet.lastRunAt) + coldAfterMs },
      "cold",
    ],
    [
      "Build after Plan when full",
      { lastRunEditable: false, contextTokens: fullContext },
      "build",
    ],
    [
      "Build after Plan on Codex",
      { harness: "codex", lastRunEditable: false },
      "build",
    ],
    [
      "Build after Plan under the size",
      { lastRunEditable: false, contextTokens: fullContext - 1 },
      undefined,
    ],
    ["Plan after Plan", { editable: false, lastRunEditable: false }, undefined],
    [
      "Build means only writable in a Workspace session",
      { workspace: true, lastRunEditable: false },
      undefined,
    ],
  ];
  for (const [name, change, expected] of cases)
    assert.equal(freshReason({ ...quiet, ...change }), expected, name);
});

test("a question on a large conversation after the cache expired starts fresh and then resumes", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "large", 600_000);
  const warm = f.next("A question soon after");
  assert.equal(warm.continuation?.nativeId, "large");
  assert.equal(warm.freshStart, undefined);
  f.finish(warm, "large", 600_000);
  f.age(coldAfterMs + 1000);
  const cold = f.next("A question later");
  assert.equal(cold.continuation, undefined);
  assert.deepEqual(cold.freshStart, { reason: "cold" });
  f.finish(cold, "new", 20_000);
  const after = f.next("Another");
  assert.equal(after.continuation?.nativeId, "new");
  assert.equal(after.freshStart, undefined);
});

for (const records of ["current", "legacy"] as const) {
  const prepare = (f: ReturnType<typeof setup>) => {
    if (records === "legacy") f.legacy();
  };
  test(`re-saving an older small turn leaves a large cold conversation cold (${records} records)`, () => {
    const f = setup();
    const small = f.domain.claim()!;
    f.finish(small, "large", 128_000);
    const large = f.next("Keep going");
    f.finish(large, "large", 618_000);
    prepare(f);
    f.age(37 * 60 * 60_000);
    f.resave(small);
    const later = f.next("A question later");
    assert.equal(later.continuation, undefined);
    assert.deepEqual(later.freshStart, { reason: "cold" });
  });
  test(`re-saving an older turn while the cache is warm resumes with the latest turn's history (${records} records)`, () => {
    const f = setup();
    const older = f.domain.claim()!;
    f.finish(older, "warm", 128_000);
    const latest = f.next("Keep going");
    f.finish(latest, "warm", 618_000);
    prepare(f);
    f.age(60_000);
    f.resave(older);
    const next = f.next("Go on");
    assert.equal(next.freshStart, undefined);
    assert.deepEqual(next.continuation, {
      nativeId: "warm",
      history: {
        messageIds: latest.messages.map((m) => m.id),
        artifactIds: latest.artifacts.map((a) => a.id),
      },
    });
    assert.ok(latest.messages.length > older.messages.length);
  });
  test(`an older turn that really ran again is the latest activity (${records} records)`, () => {
    const f = setup();
    const older = f.domain.claim()!;
    f.domain.saveTurn(older.execution.id, older.execution.leaseToken!, {
      native: { harness: "claude", id: "older" },
    });
    f.domain.complete(older.execution.id, older.execution.leaseToken!, {
      status: "paused",
      output: "Paused",
      usage: usage(1000),
    });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
    });
    f.finish(f.next("Meanwhile"), "later", 1000);
    f.age(60_000);
    f.domain.requeue(f.store.require("executions", older.execution.id));
    const again = f.domain.claim()!;
    assert.equal(again.execution.id, older.execution.id);
    f.finish(again, "older", 1000);
    prepare(f);
    assert.equal(f.next("Go on").continuation?.nativeId, "older");
  });
}

test("the size is where the conversation ended, not its peak, so a compacted one can resume", () => {
  const f = setup();
  const first = f.domain.claim()!;
  f.domain.saveTurn(first.execution.id, first.execution.leaseToken!, {
    native: { harness: "claude", id: "compacted" },
  });
  f.domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    usage: { ...usage(40_000), peakContext: 900_000 },
  });
  f.age(coldAfterMs + 1000);
  assert.equal(f.next("Later").continuation?.nativeId, "compacted");
});

test("the first Build turn after Plan starts fresh when full, and later ones don't", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "planning", 1000);
  const plan = f.next("Plan it", "plan");
  assert.equal(plan.continuation?.nativeId, "planning");
  f.finish(plan, "planning", 378_000);
  const build = f.next("Go ahead");
  assert.deepEqual(build.freshStart, { reason: "build" });
  f.finish(build, "building", 300_000);
  // It has been building, so more building resumes however full it gets.
  assert.equal(f.next("Now the rest").continuation?.nativeId, "building");
});

test("returning to a provider after another worked starts fresh", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "claude-one");
  f.setHarness("codex");
  const codex = f.next("Try Codex");
  assert.equal(codex.continuation, undefined);
  assert.deepEqual(codex.freshStart, { reason: "provider" });
  f.finish(codex, "codex-one");
  f.setHarness("claude");
  const back = f.next("Back to Claude");
  assert.equal(back.continuation, undefined);
  assert.deepEqual(back.freshStart, { reason: "provider" });
  f.finish(back, "claude-two");
  assert.equal(f.next("Stay").continuation?.nativeId, "claude-two");
});

test("integrations and retries always keep their conversation", () => {
  for (const kind of ["integration"] as const) {
    const f = setup();
    f.finish(f.domain.claim()!, "own", 600_000);
    const later = f.next("Later");
    f.finish(later, "own", 600_000);
    f.age(coldAfterMs + 1000);
    f.domain.message(f.session.id, owner, {
      content: "Fix it",
      attachments: [],
      requestId: "fix",
      mode: "build",
    });
    const queued = f.store.all("executions", { status: "queued" })[0];
    f.store.put("executions", { ...queued, kind });
    const job = f.domain.claim()!;
    assert.equal(job.execution.kind, kind);
    assert.equal(job.continuation?.nativeId, "own");
    assert.equal(job.freshStart, undefined);
  }
  const f = setup();
  const first = f.domain.claim()!;
  f.finish(first, "own", 600_000);
  f.age(coldAfterMs + 1000);
  const turn = f.next("Later");
  assert.deepEqual(turn.freshStart, { reason: "cold" });
  // Interrupted after it reported its conversation: the retry continues that.
  f.domain.saveTurn(turn.execution.id, turn.execution.leaseToken!, {
    native: { harness: "claude", id: "fresh" },
  });
  f.domain.complete(turn.execution.id, turn.execution.leaseToken!, {
    status: "paused",
    output: "",
  });
  f.domain.resume(f.session.id, owner);
  const retry = f.domain.claim()!;
  assert.equal(retry.execution.id, turn.execution.id);
  assert.deepEqual(retry.continuation, { nativeId: "fresh" });
  assert.equal(retry.freshStart, undefined);
});

/** A session whose conversation ended at `closing`, then a review that failed. */
function failedReview(closing: number) {
  const f = setup();
  f.finish(f.domain.claim()!, "own", closing);
  f.domain.requestDelivery(f.session.id, owner, undefined, "draft_pr");
  const review = f.domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.continuation, undefined);
  f.domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Reviewed",
    revision: "a".repeat(40),
    review: { passed: false, findings: ["file.ts:1: the bug"] },
  });
  const repair = f.domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  return { ...f, review, repair };
}
test("a repair resumes its conversation below the full size and starts fresh from the findings at it", () => {
  const below = failedReview(fullContext - 1).repair;
  assert.equal(below.continuation?.nativeId, "own");
  assert.equal(below.freshStart, undefined);
  assert.doesNotMatch(promptFor(below), /no memory of earlier turns/);

  const f = failedReview(fullContext);
  const { repair, review } = f;
  assert.equal(repair.continuation, undefined);
  assert.deepEqual(repair.freshStart, { reason: "repair" });
  // The reason is saved with the turn, so its record says why it began anew.
  assert.equal(
    f.domain.turnOf(f.store.require("executions", repair.execution.id))
      .freshStart?.reason,
    "repair",
  );
  // Linked to its delivery and the review whose findings it repairs.
  assert.equal(repair.execution.deliveryId, review.execution.deliveryId);
  assert.equal(repair.execution.parentExecutionId, review.execution.id);
  // The same full context a review gets, with the findings as the latest message.
  const supplied = contextFor(repair, {}, {});
  assert.deepEqual(supplied.freshStart, { reason: "repair" });
  assert.deepEqual(
    supplied.messages.map((m) => m.content),
    f.store
      .transcript(f.session.id, repair.execution.messageId)
      .map((m) => m.content),
  );
  assert.match(supplied.messages.at(-1)!.content, /file\.ts:1: the bug/);
  const prompt = promptFor(repair);
  assert.match(
    prompt,
    /This repair starts a new conversation because the one it would continue had reached 200k tokens/,
  );
  assert.match(prompt, /environment\.baseRevision/);
  assert.match(freshStartLine("repair"), /for the repair/);
});

test("a retry of a fresh repair resumes its own conversation, however large", () => {
  const f = failedReview(600_000);
  const { repair } = f;
  assert.equal(repair.freshStart?.reason, "repair");
  f.domain.saveTurn(repair.execution.id, repair.execution.leaseToken!, {
    native: { harness: "claude", id: "repair-fresh" },
  });
  f.domain.complete(repair.execution.id, repair.execution.leaseToken!, {
    status: "paused",
    output: "",
    usage: usage(600_000),
  });
  f.domain.resume(f.session.id, owner);
  const retry = f.domain.claim()!;
  assert.equal(retry.execution.id, repair.execution.id);
  assert.ok(retry.execution.attempt > 1);
  assert.deepEqual(retry.continuation, { nativeId: "repair-fresh" });
  assert.equal(retry.freshStart, undefined);
});

test("a normal turn on a large warm conversation still resumes", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "own", 600_000);
  const turn = f.next("More");
  assert.equal(turn.execution.kind, "turn");
  assert.equal(turn.continuation?.nativeId, "own");
  assert.equal(turn.freshStart, undefined);
});

test("a fresh turn that dies before saving its identity decides fresh again", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "before", 500);
  f.summary("Built M1", "M2");
  f.merged();
  const fresh = f.next("Go ahead with M2");
  assert.equal(fresh.freshStart?.reason, "merged");
  // Stopped before the harness said who it was: its retry starts over, and
  // still knows why.
  f.domain.complete(fresh.execution.id, fresh.execution.leaseToken!, {
    status: "paused",
    output: "",
  });
  f.domain.resume(f.session.id, owner);
  const retry = f.domain.claim()!;
  assert.equal(retry.execution.id, fresh.execution.id);
  assert.equal(retry.continuation, undefined);
  assert.equal(retry.freshStart?.reason, "merged");
  f.domain.complete(retry.execution.id, retry.execution.leaseToken!, {
    status: "failed",
    output: "",
    error: "Launch failed",
  });
  // A new turn doesn't fall back to the merged conversation either.
  const again = f.next("Try once more");
  assert.equal(again.continuation, undefined);
  assert.equal(again.freshStart?.reason, "merged");
});

test("a later update to a merged delivery doesn't start another conversation", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "before");
  f.summary("Built M1", "M2");
  const d = f.merged();
  const fresh = f.next("M2");
  f.finish(fresh, "after");
  f.store.put("deliveries", {
    ...f.store.require("deliveries", d.id),
    descriptionError: "Touched later",
  });
  assert.equal(f.next("M3").continuation?.nativeId, "after");
});

test("a Workspace session starts fresh when cold, with its own instruction, and never for Build", () => {
  const f = setup(true);
  const first = f.domain.claim()!;
  f.finish(first, "workspace-old", 400_000);
  const plan = f.next("Look around", "plan");
  f.finish(plan, "workspace-old", 400_000);
  const build = f.next("Change a setting");
  assert.equal(build.continuation?.nativeId, "workspace-old");
  f.finish(build, "workspace-old", 400_000);
  f.age(coldAfterMs + 1000);
  const cold = f.next("Back after lunch");
  assert.deepEqual(cold.freshStart, { reason: "cold" });
  const prompt = promptFor(cold);
  assert.match(prompt, /new conversation in your continuing Workspace session/);
  assert.doesNotMatch(prompt, /contentTruncated holds only its end/);
  assert.deepEqual(
    contextFor(cold, {}, {}).messages.map((m) => m.content),
    cold.messages.map((m) => m.content),
  );
});

test("a turn resumed as normal is told nothing about fresh starts", () => {
  const f = setup();
  f.finish(f.domain.claim()!, "same");
  const job = f.next("More");
  assert.equal("freshStart" in contextFor(job, {}, {}), false);
  assert.doesNotMatch(promptFor(job), /no memory of earlier turns/);
  // The very first turn has nothing earlier to rebuild.
  const first = setup().domain.claim()!;
  assert.equal(first.freshStart, undefined);
  assert.doesNotMatch(promptFor(first), /no memory of earlier turns/);
});

test("a fresh conversation continues a multi-milestone plan from durable state alone", async () => {
  const f = setup();
  const app = createApp(f.store, config, { call: async () => ({ ok: true }) });
  const worker = async (job: Job, name: string, body: object) => {
    const r = await app.request(
      `${config.origin}/api/worker/executions/${job.execution.id}/${name}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${config.workerToken}`,
        },
        body: JSON.stringify({
          leaseToken: job.execution.leaseToken,
          ...body,
        }),
      },
    );
    assert.equal(r.status, 200);
    return r.json() as Promise<any>;
  };
  // Planning: M2's instructions sit in the plan's opening, and one decision
  // exists only in an earlier reply, not in the plan.
  const plan =
    "# Plan\n\n## M1\nBuild the importer.\n\n## M2\nAdd retries with MARKER-M2-BACKOFF.\n\n" +
    "Detail. ".repeat(9000) +
    "\n\n## M3\nAdd the report.\n";
  assert.ok(plan.length > 70_000);
  const first = f.domain.claim()!;
  f.domain.artifact(f.store.require("sessions", f.session.id), {
    kind: "plan",
    name: "Milestones",
    mime: "text/markdown",
    content: plan,
    executionId: first.execution.id,
  });
  f.domain.saveTurn(first.execution.id, first.execution.leaseToken!, {
    native: { harness: "claude", id: "first" },
    context: { messageIds: first.messages.map((m) => m.id), artifactIds: [] },
  });
  f.domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Decided: retries stop after MARKER-DECISION-5 attempts.",
    usage: usage(1000),
  });
  // M1 is built and merged, with the rest declared as remaining.
  const m1 = f.next("Go ahead with M1");
  assert.equal(m1.continuation?.nativeId, "first");
  f.finish(m1, "first");
  f.summary("Built the M1 importer.", "M2 and M3");
  const delivery = f.merged();
  assert.equal(
    f.store.require("sessions", f.session.id).archivedAt,
    undefined,
    "the session continues after the merge",
  );

  // The next turn has no native conversation to lean on.
  const m2 = f.next("Go ahead with M2");
  assert.equal(m2.continuation, undefined);
  assert.deepEqual(m2.freshStart, {
    reason: "merged",
    revision: delivery.revision,
  });
  const context = contextFor(m2, {}, {});
  assert.equal(context.continuation, false);
  assert.equal(context.freshStart?.reason, "merged");
  const text = context.messages.map((m) => m.content).join("\n");
  for (const said of [
    "Start",
    "MARKER-DECISION-5",
    "Go ahead with M1",
    "Go ahead with M2",
  ])
    assert.match(text, new RegExp(said), said);
  assert.equal(context.summary?.content, "Built the M1 importer.");
  assert.equal(context.summary?.remaining, "M2 and M3");
  assert.equal(context.summary?.merged, true);
  // The plan arrives truncated from its start, so the instruction matters.
  const inContext = context.artifacts.find((a) => a.name === "Milestones")!;
  assert.equal(inContext.contentTruncated, true);
  assert.doesNotMatch(inContext.content!, /MARKER-M2-BACKOFF/);
  const prompt = promptFor(m2);
  assert.match(prompt, /no memory of earlier turns/);
  assert.match(prompt, /in full/);
  assert.match(prompt, /read it from offset 0/);
  assert.match(prompt, /don't redo or deliver it again/);
  assert.match(prompt, /summary describes work already merged/);
  // Following nextOffset rebuilds the plan exactly.
  const listed = await worker(m2, "artifacts", {
    artifact: { action: "list", kind: "plan" },
  });
  let read = "",
    offset: number | undefined = 0,
    pages = 0;
  while (offset !== undefined) {
    const page: any = await worker(m2, "artifacts", {
      artifact: {
        action: "read",
        id: listed.items[0].id,
        offset,
        limit: 30_000,
      },
    });
    read += page.content;
    offset = page.nextOffset;
    pages++;
  }
  assert.equal(read, plan);
  assert.ok(pages > 1);

  // The new conversation then resumes, given only what is new.
  f.finish(m2, "second");
  const m3 = f.next("Go ahead with M3");
  assert.equal(m3.continuation?.nativeId, "second");
  assert.equal(m3.freshStart, undefined);
  const resumed = contextFor(m3, {}, {}, m3.continuation?.history);
  assert.deepEqual(
    resumed.messages.map((m) => m.role),
    ["assistant", "user"],
  );
  assert.equal(resumed.messages.at(-1)?.content, "Go ahead with M3");
  f.store.close();
});

test("messages past the latest 200 can be paged in order, without later queued ones", async () => {
  const f = setup();
  const app = createApp(f.store, config, { call: async () => ({ ok: true }) });
  const job = f.domain.claim()!;
  for (let i = 0; i < 210; i++)
    f.store.put("messages", {
      id: `old-${i}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      projectId: f.session.projectId,
      sessionId: f.session.id,
      role: "assistant",
      content: `Old reply ${i}`,
      attachments: [],
      state: "complete",
      intent: "discuss",
    });
  f.domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const current = f.next("Current");
  f.domain.message(f.session.id, owner, {
    content: "Queued after it",
    attachments: [],
    requestId: "later",
    mode: "plan",
  });
  const context = contextFor(current, {}, {});
  assert.equal(current.messages.length, 200);
  assert.ok(current.olderMessages! > 0);
  assert.deepEqual(context.transcript, {
    total: current.olderMessages! + 200,
    included: 200,
  });
  // On resume the native conversation has them, so nothing is said.
  assert.equal(
    "transcript" in
      contextFor(current, {}, {}, { messageIds: [], artifactIds: [] }),
    false,
  );
  const page = async (offset: number) => {
    const r = await app.request(
      `${config.origin}/api/worker/executions/${current.execution.id}/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${config.workerToken}`,
        },
        body: JSON.stringify({
          leaseToken: current.execution.leaseToken,
          offset,
          limit: 50,
        }),
      },
    );
    assert.equal(r.status, 200);
    return r.json() as Promise<any>;
  };
  const seen: string[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const p: any = await page(offset);
    seen.push(...p.items.map((m: any) => m.content));
    assert.equal(p.total, context.transcript!.total);
    offset = p.nextOffset;
  }
  assert.equal(seen.length, context.transcript!.total);
  assert.equal(seen[0], "Start");
  assert.equal(seen.at(-1), "Current");
  assert.ok(seen.includes("Done"));
  assert.ok(seen.includes("Current"));
  assert.ok(!seen.includes("Queued after it"));
  assert.equal(seen.indexOf("Old reply 0") + 1, seen.indexOf("Old reply 1"));
  f.store.close();
});

test(
  "the worker starts a fresh conversation without resuming, says so quietly and records compaction",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await workerTurn(
      0,
      [],
      true,
      {},
      {
        job: {
          freshStart: { reason: "merged", revision: "a".repeat(40) },
          messages: [
            {
              id: "earlier",
              role: "assistant",
              content: "MARKER-DECISION",
              attachments: [],
            },
            { id: "now", role: "user", content: "Go on", attachments: [] },
          ],
        },
        rollout: [
          {
            type: "event_msg",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 250_000 } },
            },
          },
          {
            type: "compacted",
            payload: { message: "Summary of the work" },
          },
        ],
      },
    );
    // The first run has no `resume`; only its fix rounds continue.
    assert.equal(r.runs[0].includes("resume"), false);
    assert.equal(r.context.freshStart.reason, "merged");
    assert.match(r.context.messages[0].content, /MARKER-DECISION/);
    assert.match(r.runs[0].at(-1)!, /no memory of earlier turns/);
    assert.equal(r.completed.context.resumed, false);
    assert.equal(r.completed.context.freshStart, "merged");
    assert.ok(
      r.activity.some((a: any) => a.title === freshStartLine("merged")),
      "a quiet activity line",
    );
    assert.deepEqual(r.completed.context.conversation.compaction, {
      count: 1,
      preTokens: 250_000,
    });
    assert.ok(
      r.activity.some((a: any) =>
        /Harness compacted the conversation at 250k/.test(a.title),
      ),
    );
  },
);
