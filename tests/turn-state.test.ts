// A turn's saved progress lives with its execution: native conversations are
// continued from the store, saves need the turn's lease, and a turn whose
// model already finished resumes by itself once after its worker stopped.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import {
  materializeAttachments,
  releaseJobPayloads,
  replayedResult,
  savedResult,
  savedProviderRun,
  turnFollow,
  turnMain,
  asksOwner,
  waitsForOwner,
  integrationRecovery,
} from "../server/turn.ts";
import { turnStateSchema, type TurnState } from "../server/protocol.ts";
import type { Job } from "../shared/types.ts";
import { findingLine } from "../shared/review.ts";
import { reviewVerdict } from "../server/providers.ts";
import { redact } from "../contract/redact.ts";
import { configured, model } from "./fixtures.ts";

const owner = "owner";
function setup() {
  const domain = new Domain(new Store()),
    store = domain.store;
  configured(store);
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

test("a turn state saved under an earlier review protocol still loads, and never replays as a pass it wasn't", () => {
  const item = { id: "F1", severity: "P1", introduced: true, text: "x" };
  const state = turnStateSchema.parse({
    provider: {
      harness: "claude",
      revision: "a".repeat(40),
      output: "{}",
      fullBar: true,
    },
    result: {
      status: "succeeded",
      output: "{}",
      review: {
        passed: true,
        findings: [],
        items: [{ ...item, late: true, reproduction: "steps" }],
      },
    },
  });
  assert.equal(state.provider!.output, "{}");
  const replayed = replayedResult(state.result!).review!;
  assert.equal(replayed.passed, false);
  assert.deepEqual(replayed.items, [item]);
});

test("a saved review result is stored redacted, like the completed one", () => {
  const f = setup();
  const job = f.domain.claim()!;
  f.save(job, {
    provider: {
      harness: "claude",
      revision: "a".repeat(40),
      output: "{}",
    },
    result: {
      status: "succeeded",
      output: "{}",
      review: {
        passed: false,
        findings: ["F1 (P1): x"],
        items: [
          {
            id: "F1",
            severity: "P1",
            introduced: true,
            text: "x",
            evidence: "password=hunter2 then npm test failed",
          },
        ],
        prior: [{ id: "F0", status: "withdrawn", why: "Bearer abcdef" }],
        // At its bound, ending in a credential the marker is longer than.
        notes: ["n".repeat(4988) + " password=a1"],
      },
    },
  });
  const record = JSON.stringify(
    f.store.require("executions", job.execution.id).turn,
  );
  assert.doesNotMatch(record, /hunter2|abcdef/);
  const review = f.domain.turnOf(
    f.store.require("executions", job.execution.id),
  ).result!.review!;
  // Masked values never grow past what the saved state is checked against.
  assert.equal(
    review.items![0].evidence,
    "password=[redacted] then npm test fai",
  );
  assert.equal(review.prior![0].why, "[redacted]");
  assert.equal(review.notes![0].length, 5000);
  assert.doesNotMatch(review.notes![0], /=a1/);
});

test("a review interrupted between its provider save and its final save recovers the same verdict", () => {
  const f = setup();
  const job = f.domain.claim()!;
  const verdict = {
    items: [
      {
        id: "F1",
        severity: "P1",
        introduced: true,
        text: "x.ts:1 token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      },
      { id: "P2", severity: "P2", introduced: false, text: "Bearer abc" },
    ],
    prior: [{ id: "L3", status: "withdrawn", why: "sk-abcdefghijklmnopqrstu" }],
  };
  // The worker saves the model's output as masked text, then stops before
  // it saves the final result.
  const raw = JSON.stringify(verdict);
  f.save(job, {
    provider: {
      harness: "claude",
      revision: "a".repeat(40),
      output: redact(raw).slice(-200_000),
    },
  });
  f.expire(job);
  f.domain.recover();
  const resumed = f.domain.claim()!;
  assert.equal(resumed.execution.id, job.execution.id);
  const replayed = savedProviderRun(
    f.domain.turnOf(resumed.execution),
    { harness: "claude", kind: "review" },
    "a".repeat(40),
  )!;
  assert.doesNotMatch(replayed.output, /ghp_abcdef|sk-abcdef|Bearer abc/);
  // Masking changed the text but never an id: the same verdict is recovered.
  const recovered = reviewVerdict(replayed.output)!;
  const fresh = reviewVerdict(raw)!;
  assert.deepEqual(
    recovered.items!.map(({ text: _, ...i }) => i),
    fresh.items!.map(({ text: _, ...i }) => i),
  );
  assert.deepEqual(
    recovered.prior!.map((p) => [p.id, p.status]),
    [["L3", "withdrawn"]],
  );
  assert.equal(recovered.passed, fresh.passed);
});

test("a saved result alone resumes by itself after its worker stops", () => {
  const f = setup();
  const job = f.domain.claim()!;
  // The provider checkpoint never landed, but the final result did.
  f.save(job, { result: { status: "succeeded", output: "Done" } });
  f.expire(job);
  f.domain.recover();
  const queued = f.store.require("executions", job.execution.id);
  assert.equal(queued.status, "queued");
  assert.equal(queued.autoResumes, 1);
});

test("a saved review result stores its rated items once and replays the same verdict", () => {
  const item = (id: string, text: string) => ({
    id,
    severity: "P1" as const,
    introduced: true,
    text,
    evidence: "e".repeat(2000),
  });
  const items = Array.from({ length: 100 }, (_, i) =>
    item(`F${i}`, "t".repeat(4800)),
  );
  const review = {
    passed: false,
    findings: items.map(findingLine),
    items,
    notes: ["n"],
  };
  const completion = {
    status: "succeeded" as const,
    output: "{}",
    revision: "a".repeat(40),
    review,
  };
  const saved = savedResult(completion);
  // Findings are derived from the items, so the text isn't stored twice.
  assert.deepEqual(saved.review!.findings, []);
  assert.ok(
    JSON.stringify(saved).length < JSON.stringify(completion).length * 0.6,
  );
  // The saved state still fits its schema, through the application's save.
  const f = setup();
  const job = f.domain.claim()!;
  f.save(job, { result: saved });
  const stored = f.domain.turnOf(
    f.store.require("executions", job.execution.id),
  ).result!;
  assert.deepEqual(replayedResult(stored), completion);
  // A result without rated items is saved and replayed as it was.
  const legacy = {
    ...completion,
    review: { passed: false, findings: ["Broken"] },
  };
  assert.deepEqual(replayedResult(savedResult(legacy)), legacy);
});

test("a recovered turn never follows a newer main once its safe point finished or model work began", () => {
  const follow = { code: "follow" as const, conflicts: "resolve" as const };
  const sha = (c: string) => c.repeat(40);
  const update = (status: "merging" | "conflicted" | "done") => ({
    kind: "merge" as const,
    mainRevision: sha("a"),
    branch: "main",
    before: sha("b"),
    oldBase: sha("c"),
    status,
  });
  const provider = {
    harness: "claude" as const,
    revision: sha("d"),
    output: "Done",
  };
  // A first attempt, and one interrupted mid-update before the model ran.
  assert.deepEqual(turnFollow(follow, {}), { follow });
  assert.deepEqual(turnFollow(follow, { update: update("merging") }), {
    follow,
    resume: update("merging"),
  });
  assert.equal(turnFollow({ ...follow, code: "skip" }, {}), undefined);
  assert.equal(turnFollow(undefined, {}), undefined);
  // After the safe point, or once the model started or finished: no fresh update.
  for (const begun of [
    { followed: true },
    { provider },
    { native: { harness: "claude" as const, id: "native" } },
  ] satisfies TurnState[]) {
    assert.equal(turnFollow(follow, begun), undefined);
    assert.equal(
      turnFollow(follow, { ...begun, update: update("done") }),
      undefined,
    );
    // Its own pending update is only finished, locally, never replanned.
    assert.deepEqual(
      turnFollow(follow, { ...begun, update: update("conflicted") }),
      {
        follow: { ...follow, code: "resolve" },
        resume: update("conflicted"),
      },
    );
  }
  // The store keeps the marker for the next attempt.
  const f = setup();
  const job = f.domain.claim()!;
  f.save(job, { followed: true });
  assert.equal(
    f.domain.turnOf(f.store.require("executions", job.execution.id)).followed,
    true,
  );
});

test("a recovered turn tells the agent what its first safe point found, without following again", () => {
  const follow = { code: "follow" as const, conflicts: "resolve" as const };
  const told = {
    branch: "main",
    revision: "a".repeat(40),
    since: "b".repeat(40),
    commits: 2,
    untrustedCommitSubjects: ["Add a", "Add b"],
    areas: [{ path: "server/", files: 2 }],
    status: "updated" as const,
  };
  // The first attempt's own findings.
  assert.equal(turnMain(follow, { follow }, undefined, told), told);
  // A recovered attempt that doesn't follow again keeps what was said.
  assert.equal(turnMain(follow, undefined, told, undefined), told);
  // One that only finishes its own update keeps the movement, with the new status.
  const conflicted = {
    branch: "main",
    commits: 0,
    status: "conflicted" as const,
    conflictPaths: ["code.txt"],
  };
  assert.deepEqual(
    turnMain(
      follow,
      { follow: { ...follow, code: "resolve" }, resume: undefined },
      { ...told, status: "conflicted", conflictPaths: ["code.txt", "x"] },
      conflicted,
    ),
    { ...told, status: "conflicted", conflictPaths: ["code.txt"] },
  );
  // Nothing saved, or a session that doesn't follow: the fresh result.
  assert.equal(turnMain(follow, undefined, undefined, undefined), undefined);
  assert.equal(
    turnMain({ ...follow, code: "skip" }, undefined, told, undefined),
    undefined,
  );
  // The store keeps it, for the recovered attempt.
  const f = setup();
  const job = f.domain.claim()!;
  f.save(job, { followed: true, main: told });
  assert.deepEqual(
    f.domain.turnOf(f.store.require("executions", job.execution.id)).main,
    told,
  );
  assert.throws(
    () => f.save(job, { main: { ...told, extra: 1 } } as TurnState),
    /unrecognized/i,
  );
});

test("a reply asks the owner when its closing blocks hold a question", () => {
  // A sub-session's plan whose last question runs on with an explanation.
  assert.equal(
    asksOwner(
      "## Plan\nAdd a feed.\n\n## Questions\n1. **Which events count?** Any live listing, I'd suggest.\n2. **Sources with nothing upcoming:** should they still get a link? The feed would return an empty calendar.",
    ),
    true,
  );
  // A closing line after the questions.
  assert.equal(
    asksOwner(
      'Your answers decide what happens next:\n1. Error or warning?\n2. Is 60 right?\n\nIf you\'d rather not decide, say "use defaults".',
    ),
    true,
  );
  assert.equal(asksOwner("Done. Want me to open a draft PR?\n"), true);
  assert.equal(asksOwner("Should it be **strict?**"), true);
  // Finished replies: a question long before the end, or `?` in code or URLs.
  assert.equal(
    asksOwner(
      "Why did it fail? The cache was stale.\n\nI fixed it.\n\nValidation: `npm run verify` passed.",
    ),
    false,
  );
  assert.equal(
    asksOwner(
      "Added `/search?q=` and https://example.org/?a=b.\n\n```ts\nconst x = a ? b : c;\nok?\n```\n",
    ),
    false,
  );
  assert.equal(asksOwner("The tests pass."), false);
});

test("the agent's needs_owner answer decides over its wording, and conflicts over both", () => {
  const asks = "Done. Want me to open a draft PR?";
  const states = "The deploy key is missing.";
  assert.equal(waitsForOwner({ needsOwner: { needed: true } }, states), true);
  assert.equal(waitsForOwner({ needsOwner: { needed: false } }, asks), false);
  // Without an answer, or with a cleared one, the reply's wording decides.
  for (const state of [{}, { needsOwner: null }]) {
    assert.equal(waitsForOwner(state, asks), true);
    assert.equal(waitsForOwner(state, states, []), false);
  }
  assert.equal(
    waitsForOwner({ needsOwner: { needed: false } }, states, ["code.ts"]),
    true,
  );
});

test("a recovered main integration never skips a question its agent left", () => {
  const run = (output: string, needed?: boolean) => ({
    provider: {
      harness: "claude" as const,
      revision: "a".repeat(40),
      output,
      ...(needed !== undefined && { needsOwner: { needed } }),
    },
  });
  // A finished run that asked, by its answer or its wording, is reported.
  assert.equal(integrationRecovery(run("Resolved.", true)), "report");
  assert.equal(integrationRecovery(run("Keep both?")), "report");
  // One cut short after asking left no reply to report: it runs again, also
  // when that rerun cleared the answer and was cut short itself.
  for (const needsOwner of [{ needed: true }, null])
    assert.equal(integrationRecovery({ needsOwner }), "rerun");
  // Otherwise a merge that is clean by now goes on without the agent.
  for (const state of [
    {},
    run("Resolved."),
    run("Resolved. Anything else?", false),
    // A finished fix round that gave no answer after an earlier one's.
    { ...run("Resolved."), needsOwner: null },
    { needsOwner: { needed: false } },
  ])
    assert.equal(integrationRecovery(state), undefined);
});

test("a needs_owner answer is saved with the turn, and a fix round's clearing survives recovery", () => {
  const f = setup();
  const job = f.domain.claim()!;
  const saved = () =>
    f.domain.turnOf(f.store.require("executions", job.execution.id));
  // A turn saved before the field existed still loads.
  f.save(job, { fixRounds: 0, commitMessage: "Add it" });
  assert.equal(saved().needsOwner, undefined);
  f.save(job, { needsOwner: { needed: true, reason: "Pick a region" } });
  assert.deepEqual(saved().needsOwner, {
    needed: true,
    reason: "Pick a region",
  });
  // As the worker sends it: JSON, which would drop an undefined value.
  f.save(job, JSON.parse(JSON.stringify({ fixRounds: 1, needsOwner: null })));
  assert.equal(saved().needsOwner, null);
  assert.equal(saved().commitMessage, "Add it");
  assert.equal(waitsForOwner(saved(), "Fixed."), false);
});

test("materializeAttachments fetches missing binaries once, caches them, handles inline/empty, and cleans temp files", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-attach-"));
  try {
    const cacheDir = resolve(root, "cache");
    const firstDir = resolve(root, "exec-1", "attachments");
    const secondDir = resolve(root, "exec-2", "attachments");
    const fetched: string[] = [];
    const remoteBytes = Buffer.from("downloaded-png-bytes");
    const inlineBytes = Buffer.from("inline-bytes");
    const artifacts = [
      {
        id: "remote-1",
        artifactId: "r",
        kind: "screenshot",
        name: "Remote",
        content: "",
        contentLength: remoteBytes.toString("base64").length,
      },
      {
        id: "inline-1",
        artifactId: "i",
        kind: "attachment",
        name: "Inline",
        content: inlineBytes.toString("base64"),
      },
      {
        id: "empty-1",
        artifactId: "e",
        kind: "attachment",
        name: "Empty",
        content: "",
        contentLength: 0,
      },
    ] as Job["artifacts"];
    const fetcher = async (id: string, dest: string) => {
      fetched.push(id);
      writeFileSync(dest, remoteBytes);
    };
    await materializeAttachments(artifacts, firstDir, cacheDir, fetcher);
    assert.deepEqual(fetched, ["remote-1"]);
    assert.deepEqual(readFileSync(resolve(firstDir, "remote-1")), remoteBytes);
    assert.deepEqual(readFileSync(resolve(firstDir, "inline-1")), inlineBytes);
    assert.equal(readFileSync(resolve(firstDir, "empty-1")).length, 0);

    // Next turn reuses session cache without downloading again.
    await materializeAttachments(artifacts, secondDir, cacheDir, fetcher);
    assert.deepEqual(fetched, ["remote-1"]);
    assert.deepEqual(readFileSync(resolve(secondDir, "remote-1")), remoteBytes);

    // Failed download cleans up its temp file.
    await assert.rejects(
      () =>
        materializeAttachments(
          [
            {
              id: "fail-1",
              artifactId: "f",
              kind: "attachment",
              name: "Fail",
              content: "",
              contentLength: 100,
            },
          ] as Job["artifacts"],
          firstDir,
          cacheDir,
          async (_id, dest) => {
            writeFileSync(dest, "partial");
            throw new Error("network down");
          },
        ),
      /network down/,
    );
    assert.equal(existsSync(resolve(cacheDir, "fail-1")), false);
    assert.deepEqual(
      readdirSync(cacheDir).filter((n) => n.startsWith(".tmp-")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("releaseJobPayloads clears bulky arrays on both job and resumable copy", () => {
  const f = setup();
  const job = f.domain.claim()!;
  job.artifacts = [
    {
      id: "a1",
      artifactId: "a",
      projectId: job.project.id,
      sessionId: job.session.id,
      kind: "document",
      name: "Doc",
      content: "big",
      mime: "text/plain",
      version: 1,
      createdAt: "",
      updatedAt: "",
    },
  ];
  job.summary = job.artifacts[0];
  job.plans = [
    {
      id: "p1",
      artifactId: "p",
      kind: "plan",
      name: "Plan",
      version: 1,
      createdAt: "",
    },
  ];
  const resumable: Job = { ...job, continuation: undefined };
  releaseJobPayloads(job, resumable);
  for (const target of [job, resumable]) {
    assert.deepEqual(target.artifacts, []);
    assert.deepEqual(target.messages, []);
    assert.equal(target.summary, undefined);
    assert.equal(target.plans, undefined);
  }
  assert.equal(job.execution.id, resumable.execution.id);
});
