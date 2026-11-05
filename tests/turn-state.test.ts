// A turn's saved progress lives with its execution: native conversations are
// continued from the store, saves need the turn's lease, and a turn whose
// model already finished resumes by itself once after its worker stopped.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { savedProviderRun } from "../server/turn.ts";
import type { TurnState } from "../server/protocol.ts";
import type { Job } from "../shared/types.ts";

const owner = "owner";
function setup() {
  const domain = new Domain(new Store()),
    store = domain.store;
  const model = (harness: "codex" | "claude") => ({
    harness,
    model: "fixture",
    effort: "high" as const,
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: { codex: model("codex"), claude: model("claude") },
    review: model("codex"),
  });
  const project = domain.createProject(owner, "Project");
  const session = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Start",
    requestId: "start",
    model: model("claude"),
    mode: "build",
  });
  const save = (job: Job, turn: TurnState) =>
    domain.saveTurn(job.execution.id, job.execution.leaseToken!, turn);
  const finish = (job: Job, status: "succeeded" | "failed" = "succeeded") =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status,
      output: "Done",
    });
  const next = (content: string) => {
    domain.message(session.id, owner, {
      content,
      attachments: [],
      requestId: content,
      mode: "build",
    });
    return domain.claim()!;
  };
  const expire = (job: Job) =>
    store.put("executions", {
      ...store.require("executions", job.execution.id),
      leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    });
  return { domain, store, session, save, finish, next, expire };
}

test("a new turn continues the session's latest conversation on its provider, with what it was given", () => {
  const f = setup();
  const first = f.domain.claim()!;
  assert.equal(first.continuation, undefined);
  const history = { messageIds: ["m1"], artifactIds: [] };
  f.save(first, { native: { harness: "claude", id: "one" }, context: history });
  f.finish(first);
  const second = f.next("Continue");
  assert.deepEqual(second.continuation, { nativeId: "one", history });
  f.save(second, { native: { harness: "claude", id: "two" } });
  f.finish(second);
  // Switching provider starts that provider's own conversation.
  f.store.put("sessions", {
    ...f.store.require("sessions", f.session.id),
    model: { harness: "codex", model: "fixture", effort: "high" },
  });
  const codex = f.next("Try Codex");
  assert.equal(codex.continuation, undefined);
  // It never got far enough to have a conversation, so nothing moved on.
  f.finish(codex);
  f.store.put("sessions", {
    ...f.store.require("sessions", f.session.id),
    model: { harness: "claude", model: "fixture", effort: "high" },
  });
  assert.equal(f.next("Back to Claude").continuation?.nativeId, "two");
});

test("a retry continues only its own conversation, and reviews never continue one", () => {
  const f = setup();
  const first = f.domain.claim()!;
  f.save(first, { native: { harness: "claude", id: "earlier" } });
  f.finish(first);
  const turn = f.next("Change it");
  // Interrupted before the harness reported a conversation: the retry starts fresh.
  f.expire(turn);
  f.domain.resume(f.session.id, owner);
  const retry = f.domain.claim()!;
  assert.equal(retry.execution.id, turn.execution.id);
  assert.equal(retry.continuation, undefined);
  f.save(retry, { native: { harness: "claude", id: "own" } });
  f.expire(retry);
  f.domain.resume(f.session.id, owner);
  const again = f.domain.claim()!;
  // Its own conversation, with the context rebuilt in full.
  assert.deepEqual(again.continuation, { nativeId: "own" });
  f.finish(again);
  f.domain.requestDelivery(f.session.id, owner);
  const review = f.domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.continuation, undefined);
});

test("a conversation that failed without a response is abandoned, and a fresh one resumes later", () => {
  const f = setup();
  const first = f.domain.claim()!;
  f.save(first, { native: { harness: "claude", id: "broken" } });
  f.finish(first);
  const second = f.next("Continue");
  assert.equal(second.continuation?.nativeId, "broken");
  f.save(second, { abandoned: { harness: "claude", id: "broken" } });
  f.finish(second, "failed");
  const third = f.next("Try again");
  assert.equal(third.continuation, undefined);
  f.save(third, { native: { harness: "claude", id: "fresh" } });
  f.finish(third);
  assert.equal(f.next("Go on").continuation?.nativeId, "fresh");
});

test("saving a turn's progress needs its lease and merges into what it saved", () => {
  const f = setup();
  const job = f.domain.claim()!;
  f.save(job, { commitMessage: "Add the feature" });
  f.save(job, { summary: "Adds the feature." });
  assert.deepEqual(
    f.domain.turnOf(f.store.require("executions", job.execution.id)),
    { commitMessage: "Add the feature", summary: "Adds the feature." },
  );
  assert.throws(
    () => f.domain.saveTurn(job.execution.id, "stale", { fixRounds: 1 }),
    /lease is no longer valid/,
  );
  assert.throws(
    () => f.save(job, { unknown: true } as TurnState),
    /unrecognized/i,
  );
  f.finish(job);
  assert.throws(
    () => f.save(job, { fixRounds: 1 }),
    /lease is no longer valid/,
  );
});

test("after its worker stops, a turn whose model finished resumes once by itself; others pause", () => {
  const f = setup();
  const job = f.domain.claim()!;
  f.save(job, {
    provider: { harness: "claude", revision: "a".repeat(40), output: "Done" },
    commitMessage: "Add the feature",
  });
  f.expire(job);
  f.domain.recover();
  const queued = f.store.require("executions", job.execution.id);
  assert.equal(queued.status, "queued");
  assert.equal(queued.autoResumes, 1);
  assert.equal(f.store.require("sessions", f.session.id).writer, null);
  // The next attempt keeps everything the turn saved.
  const resumed = f.domain.claim()!;
  assert.equal(resumed.execution.id, job.execution.id);
  assert.equal(resumed.execution.attempt, 2);
  assert.equal(
    f.domain.turnOf(resumed.execution).commitMessage,
    "Add the feature",
  );
  // A stop that repeats waits for the owner.
  f.expire(resumed);
  f.domain.recover();
  assert.equal(
    f.store.require("executions", job.execution.id).status,
    "paused",
  );
  assert.equal(f.store.require("sessions", f.session.id).status, "paused");

  // A turn the owner interrupted, or whose model had not finished, pauses.
  f.domain.resume(f.session.id, owner);
  const interrupted = f.domain.claim()!;
  f.domain.interrupt(f.session.id, owner);
  f.expire(interrupted);
  f.domain.recover();
  assert.equal(
    f.store.require("executions", interrupted.execution.id).status,
    "paused",
  );
  f.domain.resume(f.session.id, owner);
  const unfinished = f.domain.claim()!;
  f.store.put("executions", {
    ...f.store.require("executions", unfinished.execution.id),
    turn: {},
    autoResumes: 0,
  });
  f.expire(unfinished);
  f.domain.recover();
  assert.equal(
    f.store.require("executions", unfinished.execution.id).status,
    "paused",
  );
});

test("a delivery step resumed by itself keeps its delivery waiting instead of blocking it", () => {
  const f = setup();
  f.finish(f.domain.claim()!);
  const d = f.domain.requestDelivery(f.session.id, owner);
  const review = f.domain.claim()!;
  f.save(review, {
    provider: { harness: "codex", revision: "a".repeat(40), output: "{}" },
  });
  f.expire(review);
  f.domain.recover();
  assert.equal(f.store.require("deliveries", d.id).status, "reviewing");
  assert.equal(f.domain.claim()!.execution.id, review.execution.id);
});

test("a finished model run is reused only by the same provider, and for reviews only on the same revision", () => {
  const state: TurnState = {
    provider: {
      harness: "claude",
      revision: "a".repeat(40),
      output: "Implemented",
      nativeId: "native",
    },
  };
  assert.deepEqual(
    savedProviderRun(
      state,
      { harness: "claude", kind: "turn" },
      "b".repeat(40),
    ),
    {
      output: "Implemented",
      nativeId: "native",
      actualModel: undefined,
      failed: false,
      limited: false,
    },
  );
  assert.equal(
    savedProviderRun(state, { harness: "codex", kind: "turn" }, "a".repeat(40)),
    undefined,
  );
  assert.equal(
    savedProviderRun(
      state,
      { harness: "claude", kind: "review" },
      "b".repeat(40),
    ),
    undefined,
  );
  assert.ok(
    savedProviderRun(
      state,
      { harness: "claude", kind: "review" },
      "a".repeat(40),
    ),
  );
  assert.equal(
    savedProviderRun({}, { harness: "claude", kind: "turn" }, "a".repeat(40)),
    undefined,
  );
});
