import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { followLine, followMain } from "../server/follow-main.ts";
import { forgetRemoteHeads } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import { filesDiffer } from "../server/turn.ts";
import { afterFollow, definitionHash } from "../server/follow-machine.ts";
import { turnStateSchema } from "../server/protocol.ts";
import { mainHint } from "../server/turn-context.ts";
import type { Environment, FollowJob, Job } from "../shared/types.ts";
import { fixture } from "./follow-main-fixture.ts";

test("a session without its own changes moves to the new main, checkpointed, with the base following", async () => {
  const f = await fixture();
  try {
    await f.upstream("a.txt", "a\n", "Add a");
    const M = await f.upstream("server/b.txt", "b\n", "Add b");
    const r = await f.follow();
    assert.equal(r.report?.status, "current");
    assert.deepEqual(r.report?.moved, { from: f.base, to: M, commits: 2 });
    assert.equal(await f.head(), M);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.equal(
      r.checkpoints.at(-1)?.label,
      `Updated to main ${M.slice(0, 7)} (+2 commits)`,
    );
    assert.equal(r.checkpoints.at(-1)?.update?.kind, "after");
    assert.equal(r.main?.status, "updated");
    assert.equal(r.main?.commits, 2);
    assert.deepEqual(r.main?.untrustedCommitSubjects, ["Add b", "Add a"]);
    assert.ok(r.main?.areas?.some((a) => a.path === "server/"));
    assert.equal((await f.runtime.diff("session")).content, "");
    assert.match(followLine(r.report!)!, /Updated to main/);
    assert.match(
      mainHint({
        main: r.main,
        execution: { kind: "turn", editable: true },
      } as Job),
      /moved 2 commits since your last turn.*reread it/,
    );
    // Nothing new: no move, no checkpoint.
    const again = await f.follow({}, "turn", {
      ...f.environment(),
      upstream: {
        sourceId: "repo",
        branch: "main",
        status: "current",
        revision: M,
        reportedRevision: M,
      },
    });
    assert.equal(again.report?.moved, undefined);
    assert.equal(again.main?.commits, 0);
    assert.equal(again.checkpoints.length, 0);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("own changes merge main cleanly, so the diff shows only the session's own work", async () => {
  const f = await fixture();
  try {
    const own = await f.edit("feature.txt", "feature\n");
    const M = await f.upstream("code.txt", "upstream\n");
    const r = await f.follow();
    assert.equal(r.report?.status, "current");
    assert.deepEqual(
      r.checkpoints.map((c) => [c.label, c.update?.kind]),
      [
        ["Before updating to main", "before"],
        [`Updated to main ${M.slice(0, 7)} (+1 commit)`, "after"],
      ],
    );
    assert.equal(r.checkpoints[0].revision, own.revision);
    assert.equal(r.checkpoints[0].baseRevision, f.base);
    assert.equal(f.read("code.txt"), "upstream\n");
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    const diff = (await f.runtime.diff("session")).content;
    assert.match(diff, /feature\.txt/);
    assert.doesNotMatch(diff, /code\.txt/);
    // Undo: restoring the checkpoint before the update restores its base too.
    await f.runtime.restore(
      "session",
      own.revision,
      r.checkpoints[0].baseRevision,
    );
    assert.equal(f.runtime.state("session")!.baseRevision, f.base);
    assert.equal(f.read("code.txt"), "base\n");
    // An older checkpoint without a recorded base falls back to the common ancestor.
    await f.follow();
    await f.runtime.restore("session", own.revision);
    assert.equal(f.runtime.state("session")!.baseRevision, f.base);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a held session observes main without moving; an unreachable remote never fails the safe point", async () => {
  const f = await fixture();
  try {
    await f.upstream("code.txt", "upstream\n");
    const before = await f.head();
    const held = await f.follow({ code: "hold", heldBy: "draft_pr" });
    assert.equal(held.report?.status, "held");
    assert.equal(held.main?.commits, 1);
    assert.equal(await f.head(), before);
    assert.match(
      mainHint({
        main: held.main,
        execution: { kind: "turn", editable: false },
      } as Job),
      /draft pull request is open/,
    );
    f.project.sources[0].remote = pathToFileURL(
      resolve(f.root, "missing.git"),
    ).href;
    forgetRemoteHeads();
    const down = await f.follow();
    assert.equal(down.report?.status, "unreachable");
    assert.ok(down.report?.error);
    assert.equal(await f.head(), before);
    // Skipped sessions report nothing.
    assert.deepEqual(await f.follow({ code: "skip" }), { checkpoints: [] });
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an unchanged main is not fetched again, and sessions fetch through the shared mirror", async () => {
  const f = await fixture();
  try {
    const M = await f.upstream("code.txt", "upstream\n");
    const calls: string[][] = [];
    const run = f.runtime.run;
    f.runtime.run = (exe, args, options) => {
      if (exe === "git") calls.push(args);
      return run(exe, args, options);
    };
    await f.follow();
    const fetches = () => calls.filter((a) => a.includes("fetch"));
    assert.ok(
      fetches().some((a) =>
        a.includes(f.runtime.mirror(f.project.sources[0].remote)),
      ),
    );
    assert.ok(existsSync(f.runtime.mirror(f.project.sources[0].remote)));
    calls.length = 0;
    // The cached ls-remote answer and the commit already present: no network at all.
    await f.follow();
    assert.equal(fetches().length, 0);
    assert.equal(calls.filter((a) => a.includes("ls-remote")).length, 0);
    assert.equal(await f.head(), M);
    // No credential ever lands in the session's Git config.
    assert.doesNotMatch(
      readFileSync(
        resolve(f.runtime.directory("session"), "git", "config"),
        "utf8",
      ),
      /credential|token|extraheader/i,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a dependency change from main makes setup run again", async () => {
  const f = await fixture();
  try {
    await f.upstream("package.json", '{"dependencies":{}}\n');
    await f.follow();
    assert.ok(
      existsSync(resolve(f.runtime.directory("session"), "setup.stale")),
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an untuned session adopts the project's definition before the first preparation", async () => {
  const f = await fixture();
  try {
    rmSync(resolve(f.runtime.directory("session"), "runtime.json"));
    const definition = { ...f.project.definition, test: "npm test" };
    const env = f.environment.bind(null);
    const target = {
      session: f.session,
      project: f.project,
      environment: {
        ...({} as Environment),
        definition: f.project.definition,
      } as Environment,
      follow: {
        code: "follow",
        conflicts: "resolve",
        adopt: { definition, basis: definitionHash(definition) },
      } as FollowJob,
    };
    void env;
    const r = await followMain(
      f.runtime,
      target,
      sourceFor(f.runtime, target.project, target.session.sourceId),
      { point: "turn" },
    );
    assert.deepEqual(r.report?.definition, {
      basis: definitionHash(definition),
      changed: ["test"],
      removedVolumes: [],
    });
    assert.equal(target.environment.definition.test, "npm test");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a prepared session adopts an empty project definition as it is", async () => {
  const f = await fixture();
  try {
    // The checkout has a package.json; nothing is guessed from it.
    const definition = { ...f.project.definition, setup: "" };
    const target = {
      session: f.session,
      project: { ...f.project, definition },
      environment: f.environment(),
      follow: {
        code: "follow",
        conflicts: "resolve",
        adopt: { definition, basis: definitionHash(definition) },
      } as FollowJob,
    };
    const r = await followMain(
      f.runtime,
      target,
      sourceFor(f.runtime, target.project, target.session.sourceId),
      { point: "turn" },
    );
    assert.deepEqual(r.report?.definition?.changed, ["setup"]);
    assert.deepEqual(f.runtime.state("session")!.definition, definition);
    assert.deepEqual(target.environment.definition, definition);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a session whose edit was reverted has its base's files again, whatever its commits", async () => {
  const f = await fixture();
  try {
    const base = f.runtime.state("session")!.baseRevision!;
    const differs = (revision: string) =>
      filesDiffer(f.runtime, "session", revision);
    assert.equal(await differs(base), false);
    const edited = await f.edit("code.txt", "edited\n");
    assert.equal(await differs(edited.revision), true);
    const reverted = await f.edit("code.txt", "base\n");
    assert.notEqual(reverted.revision, base);
    assert.equal(await differs(reverted.revision), false);
    // A lookup that fails is no evidence of a difference.
    assert.equal(await differs("0".repeat(40)), false);
    const failing = {
      state: (id: string) => f.runtime.state(id),
      gitResult: async () => ({ code: 128, stdout: "", stderr: "busy" }),
    } as any;
    assert.equal(await filesDiffer(failing, "session", edited.revision), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a cached main older than one already fetched never rewinds the session", async () => {
  const f = await fixture();
  try {
    const A = await f.upstream("a.txt", "a\n", "Add a");
    // ls-remote answers A, then main advances to B before the mirror fetch.
    const head = await sourceFor(f.runtime, f.project)!.head(
      f.runtime.directory("session"),
    );
    assert.equal(head.revision, A);
    writeFileSync(resolve(f.source, "b.txt"), "b\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Add b"]);
    await f.git(["push", f.remote, "main"]);
    const B = await f.git(["rev-parse", "HEAD"]);
    const first = await f.follow();
    assert.equal(first.report?.status, "current");
    assert.equal(await f.head(), B);
    // The next safe point within the cache window must not reset B to A.
    const next = await f.follow({}, "wake");
    assert.equal(next.report?.status, "current", JSON.stringify(next.report));
    assert.equal(await f.head(), B);
    assert.equal(f.read("b.txt"), "b\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a cached answer that looks like a rewrite is confirmed with GitHub first", async () => {
  const f = await fixture();
  try {
    const A = await f.upstream("a.txt", "a\n", "Add a");
    await f.follow();
    assert.equal(await f.head(), A);
    // The cache still says A while the session reaches B another way.
    writeFileSync(resolve(f.source, "b.txt"), "b\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Add b"]);
    await f.git(["push", f.remote, "main"]);
    const B = await f.git(["rev-parse", "HEAD"]);
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await f.runtime.git("session", ["reset", "--hard", B]);
    f.runtime.save("session", {
      ...f.runtime.state("session")!,
      baseRevision: B,
      revision: B,
    });
    const r = await f.follow({ conflicts: "defer" }, "wake");
    assert.equal(r.report?.status, "current", JSON.stringify(r.report));
    assert.equal(r.report?.seenRevision, B);
    assert.equal(await f.head(), B);
    assert.equal(f.read("b.txt"), "b\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("updates a wake adopted are reported to the next turn as already merged, with or without a recorded baseline", async () => {
  for (const recorded of [false, true]) {
    const f = await fixture();
    try {
      const hint = (main: Job["main"]) =>
        mainHint({
          main,
          execution: { kind: "turn", editable: true },
        } as Job);
      let upstream: Environment["upstream"];
      if (recorded) {
        // A turn told the agent about the base it started from.
        const told = await f.follow();
        upstream = afterFollow(undefined, told.report!).upstream;
        assert.equal(upstream.reportedRevision, f.base);
      }
      const A = await f.upstream("a.txt", "a\n", "Add a");
      const wake = await f.follow({}, "wake", {
        ...f.environment(),
        upstream,
      });
      assert.deepEqual(wake.report?.moved, { from: f.base, to: A, commits: 1 });
      upstream = afterFollow(upstream, wake.report!).upstream;
      // The agent's baseline survives the wake.
      assert.equal(upstream.reportedRevision, f.base);
      const B = await f.upstream("b.txt", "b\n", "Add b");
      // A second wake that only holds keeps the baseline too.
      const held = await f.follow(
        { code: "hold", heldBy: "delivery" },
        "wake",
        { ...f.environment(), upstream },
      );
      upstream = afterFollow(upstream, held.report!).upstream;
      assert.equal(upstream.reportedRevision, f.base);
      // A held turn: one commit adopted by the wake, one still waiting.
      const partial = await f.follow(
        { code: "hold", heldBy: "delivery" },
        "turn",
        { ...f.environment(), upstream },
      );
      assert.equal(partial.main?.commits, 2);
      assert.equal(partial.main?.adopted, 1);
      assert.match(
        hint(partial.main),
        /moved 2 commits.*already merged 1 commit of them.*reread it/,
      );
      // The turn that follows: everything adopted, described as merged.
      const turn = await f.follow({}, "turn", { ...f.environment(), upstream });
      assert.equal(turn.main?.commits, 2, JSON.stringify(turn.main));
      assert.equal(await f.head(), B);
      assert.match(
        hint(turn.main),
        /moved 2 commits since your last turn.*merged them into this session.*reread it/,
      );
      assert.doesNotMatch(hint(turn.main), /not taken them/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("without a recorded baseline, a wake's update is still reported to the next turn", async () => {
  const hint = (main: Job["main"]) =>
    mainHint({ main, execution: { kind: "turn", editable: true } } as Job);
  const wakeOnly = await fixture();
  try {
    const C = await wakeOnly.upstream("c.txt", "c\n", "Add c");
    const w = await wakeOnly.follow({}, "wake");
    const u = afterFollow(undefined, w.report!).upstream;
    assert.equal(await wakeOnly.head(), C);
    const t = await wakeOnly.follow({}, "turn", {
      ...wakeOnly.environment(),
      upstream: u,
    });
    assert.equal(t.main?.commits, 1);
    assert.equal(t.main?.adopted, 1);
    assert.match(
      hint(t.main),
      /moved 1 commit since your last turn.*merged them/,
    );
  } finally {
    rmSync(wakeOnly.root, { recursive: true, force: true });
  }
});

test("a turn that couldn't reach GitHub keeps the agent's baseline, so the next turn still hears about a wake's update", async () => {
  const f = await fixture();
  try {
    const hint = (main: Job["main"]) =>
      mainHint({ main, execution: { kind: "turn", editable: true } } as Job);
    const told = await f.follow();
    let upstream = afterFollow(undefined, told.report!).upstream;
    assert.equal(upstream.reportedRevision, f.base);
    const A = await f.upstream("a.txt", "a\n", "Add a");
    const wake = await f.follow({}, "wake", { ...f.environment(), upstream });
    upstream = afterFollow(upstream, wake.report!).upstream;
    assert.equal(await f.head(), A);
    assert.equal(upstream.reportedRevision, f.base);
    // GitHub is unreachable for the next turn.
    const remote = f.project.sources[0].remote;
    f.project.sources[0].remote = pathToFileURL(
      resolve(f.root, "missing.git"),
    ).href;
    forgetRemoteHeads();
    const outage = await f.follow({}, "turn", { ...f.environment(), upstream });
    assert.equal(outage.report?.status, "unreachable");
    assert.equal(outage.report?.reported, false);
    upstream = afterFollow(upstream, outage.report!).upstream;
    assert.equal(upstream.reportedRevision, f.base);
    // Once it answers, the turn is told about the commit the wake took.
    f.project.sources[0].remote = remote;
    forgetRemoteHeads();
    const turn = await f.follow({}, "turn", { ...f.environment(), upstream });
    assert.equal(turn.main?.commits, 1, JSON.stringify(turn.main));
    assert.equal(turn.main?.adopted, 1);
    assert.match(
      hint(turn.main),
      /moved 1 commit since your last turn.*merged them.*reread it/,
    );
    assert.equal(
      afterFollow(upstream, turn.report!).upstream.reportedRevision,
      A,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("what a safe point tells the agent can be saved with the turn for a recovered attempt", async () => {
  const f = await fixture();
  try {
    await f.edit("package.json", '{"name":"ours"}\n');
    await f.upstream("a.txt", "a\n", "Add a");
    const moved = await f.follow();
    await f.upstream("package.json", '{"name":"theirs"}\n');
    const conflicted = await f.follow();
    assert.equal(conflicted.main?.status, "conflicted");
    for (const main of [moved.main, conflicted.main]) {
      assert.ok(main);
      turnStateSchema.parse({ followed: true, main });
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("the first update, cut short before its report reached the application, is still described to the agent", async () => {
  const f = await fixture();
  try {
    const hint = (main: Job["main"]) =>
      mainHint({ main, execution: { kind: "turn", editable: true } } as Job);
    const A = await f.upstream("server/a.txt", "a\n", "Change server");
    // The first turn moves the checkout, then dies before its evidence
    // persists: the application still has no upstream record at all.
    const lost = await f.follow();
    assert.equal(lost.main?.commits, 1);
    assert.equal(await f.head(), A);
    assert.equal(f.runtime.state("session")!.baseRevision, A);
    const recovered = await f.follow();
    assert.equal(recovered.main?.commits, 1, JSON.stringify(recovered.main));
    assert.equal(recovered.main?.adopted, 1);
    assert.deepEqual(
      recovered.main?.areas?.map((a) => a.path),
      ["server/"],
    );
    assert.match(
      hint(recovered.main),
      /moved 1 commit since your last turn.*merged them.*reread it/,
    );
    // Once the application records the baseline, the runtime's copy goes.
    const upstream = afterFollow(undefined, recovered.report!).upstream;
    assert.equal(upstream.reportedRevision, A);
    await f.follow({}, "wake", { ...f.environment(), upstream });
    assert.equal(f.runtime.followBaseline("session", "repo"), undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a wake that moves on after a lost report keeps the agent's original baseline", async () => {
  const f = await fixture();
  try {
    await f.upstream("server/a.txt", "a\n", "Change server");
    // A wake's report is lost after it moved the checkout.
    await f.follow({}, "wake");
    const B = await f.upstream("b.txt", "b\n", "Add b");
    const wake = await f.follow({}, "wake");
    assert.equal(await f.head(), B);
    const upstream = afterFollow(undefined, wake.report!).upstream;
    assert.equal(upstream.reportedRevision, f.base);
    const turn = await f.follow({}, "turn", { ...f.environment(), upstream });
    assert.equal(turn.main?.commits, 2, JSON.stringify(turn.main));
    assert.equal(turn.main?.adopted, 2);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("code a held turn only mentioned is described again once a later turn takes it", async () => {
  const f = await fixture();
  try {
    const hint = (main: Job["main"]) =>
      mainHint({ main, execution: { kind: "turn", editable: true } } as Job);
    const first = await f.follow();
    let upstream = afterFollow(undefined, first.report!).upstream;
    const A = await f.upstream("server/a.txt", "a\n", "Change server");
    // A Plan turn under a hold is told about A, which the session doesn't take.
    const held = await f.follow({ code: "hold", heldBy: "delivery" }, "turn", {
      ...f.environment(),
      upstream,
    });
    assert.equal(held.main?.commits, 1);
    assert.match(hint(held.main), /not taken them yet/);
    upstream = afterFollow(upstream, held.report!).upstream;
    assert.equal(upstream.reportedRevision, A);
    assert.equal(upstream.reportedBase, f.base);
    // The next Build turn adopts A: the agent hears it, with what changed.
    const build = await f.follow({}, "turn", { ...f.environment(), upstream });
    assert.equal(await f.head(), A);
    assert.equal(build.main?.status, "updated");
    assert.equal(build.main?.commits, 1, JSON.stringify(build.main));
    assert.equal(build.main?.described, 1);
    assert.deepEqual(
      build.main?.areas?.map((a) => a.path),
      ["server/"],
    );
    assert.match(
      hint(build.main),
      /moved 1 commit since your last turn.*merged them.*reread it.*One of them was already mentioned in an earlier turn/,
    );
    // Told and taken: the turn after has nothing new.
    upstream = afterFollow(upstream, build.report!).upstream;
    assert.equal(upstream.reportedBase, A);
    const after = await f.follow({}, "turn", { ...f.environment(), upstream });
    assert.equal(after.main?.commits, 0);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
