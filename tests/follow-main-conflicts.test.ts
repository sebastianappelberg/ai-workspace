import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { integrateMain } from "../server/main-delivery.ts";
import { forgetRemoteHeads } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import { runTool } from "../server/agent-tools.ts";
import { entity } from "../server/store.ts";
import type { ActiveTurn } from "../server/turn.ts";
import type { AppCall } from "../server/app-client.ts";
import type { Job } from "../shared/types.ts";
import { fixture } from "./follow-main-fixture.ts";

test("a Build turn leaves conflicts to resolve first; a wake only probes and leaves the checkout alone", async () => {
  const f = await fixture();
  try {
    await f.edit("code.txt", "ours\n");
    const M = await f.upstream("code.txt", "theirs\n");
    const before = await f.head();
    const wake = await f.follow({ conflicts: "defer" }, "wake");
    assert.equal(wake.report?.status, "deferred");
    assert.deepEqual(wake.report?.conflictPaths, ["code.txt"]);
    assert.equal(wake.report?.reported, false);
    assert.equal(await f.head(), before);
    assert.equal(await f.runtime.mergeHead("session"), undefined);
    assert.equal(f.read("code.txt"), "ours\n");

    const r = await f.follow();
    assert.equal(r.report?.status, "conflicted");
    assert.deepEqual(r.report?.conflictPaths, ["code.txt"]);
    assert.equal(await f.runtime.mergeHead("session"), M);
    // The base waits for the merge to land.
    assert.equal(f.runtime.state("session")!.baseRevision, f.base);
    // A resumed turn finds its own pending merge and keeps the conflicts.
    const resumed = await f.follow();
    assert.equal(resumed.report?.status, "conflicted");
    assert.equal(resumed.report?.moved, undefined);
    writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "both\n");
    assert.deepEqual(
      (await f.runtime.resolveMergeConflicts("session", ["code.txt"]))
        .conflicts,
      [],
    );
    assert.equal(resumed.update?.mainRevision, M);
    const landed = await f.runtime.finishUpdate(
      "session",
      "main",
      resumed.update!,
      ["code.txt"],
    );
    assert.equal(landed?.label, `Updated to main ${M.slice(0, 7)} (+1 commit)`);
    assert.equal(landed?.baseRevision, M);
    assert.equal(await f.runtime.mergeHead("session"), undefined);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    const parents = await f.runtime.git("session", [
      "rev-list",
      "--parents",
      "-n",
      "1",
      "HEAD",
    ]);
    assert.equal(parents.split(" ").length, 3);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a rewritten main is never merged: wakes report it, a Build turn moves the session's changes onto it", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    const own = await f.edit("feature.txt", "feature\n");
    // Force-push main back to a different history.
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    const M = await f.git(["rev-parse", "HEAD"]);
    const wake = await f.follow({ conflicts: "defer" }, "wake");
    assert.equal(wake.report?.status, "rewritten");
    assert.equal(await f.head(), own.revision);
    const r = await f.follow();
    assert.equal(r.report?.status, "current", JSON.stringify(r.report));
    assert.match(r.checkpoints.at(-1)!.label, /^Rebased onto rewritten main/);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "old.txt")),
      false,
    );
    assert.equal(
      await f.runtime.git("session", [
        "rev-parse",
        `refs/workbench/followed/${own.revision.slice(0, 12)}`,
      ]),
      own.revision,
    );
    const diff = (await f.runtime.diff("session")).content;
    assert.match(diff, /feature\.txt/);
    assert.doesNotMatch(diff, /new\.txt|old\.txt/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("main force-pushed backward is a rewrite: a session without changes resets, one with changes waits and then rebases", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "removed upstream\n");
    await f.follow();
    // Main goes back to the initial commit, which the session still contains.
    await f.git(["push", "--force", f.remote, `${f.base}:refs/heads/main`]);
    forgetRemoteHeads();
    const reset = await f.follow();
    assert.equal(reset.report?.status, "current");
    assert.equal(await f.head(), f.base);
    assert.equal(f.runtime.state("session")!.baseRevision, f.base);
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "old.txt")),
      false,
    );

    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    await f.follow();
    const rewritten = f.runtime.state("session")!.baseRevision;
    assert.notEqual(rewritten, f.base);
    const own = await f.edit("feature.txt", "feature\n");
    await f.git(["push", "--force", f.remote, `${f.base}:refs/heads/main`]);
    forgetRemoteHeads();
    const wake = await f.follow({ conflicts: "defer" }, "wake");
    assert.equal(wake.report?.status, "rewritten");
    assert.equal(await f.head(), own.revision);
    const r = await f.follow();
    assert.equal(r.report?.status, "current", JSON.stringify(r.report));
    assert.equal(f.runtime.state("session")!.baseRevision, f.base);
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "old.txt")),
      false,
    );
    const diff = (await f.runtime.diff("session")).content;
    assert.match(diff, /feature\.txt/);
    assert.doesNotMatch(diff, /old\.txt/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a later turn owns conflicts an earlier one left, and resolved dependency conflicts rerun setup", async () => {
  const f = await fixture();
  try {
    await f.edit("package.json", '{"name":"ours"}\n');
    const M = await f.upstream("package.json", '{"name":"theirs"}\n');
    const first = await f.follow();
    assert.equal(first.report?.status, "conflicted");
    // Setup reran on the conflicted tree, clearing its marker.
    const stale = resolve(f.runtime.directory("session"), "setup.stale");
    rmSync(stale, { force: true });
    // A new turn, without saved intent, gets the pending update to own.
    const next = await f.follow();
    assert.equal(next.report?.status, "conflicted");
    assert.deepEqual(next.update, {
      kind: "merge",
      mainRevision: M,
      before: first.update!.before,
      oldBase: f.base,
    });
    writeFileSync(
      resolve(f.runtime.repo("session"), "package.json"),
      '{"name":"both"}\n',
    );
    await f.runtime.resolveMergeConflicts("session", ["package.json"]);
    const landed = await f.runtime.finishUpdate(
      "session",
      "main",
      next.update!,
      ["package.json"],
    );
    assert.equal(landed?.baseRevision, M);
    assert.ok(existsSync(stale));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an update a checkpoint commits still lands through its own record, rerunning setup", async () => {
  const f = await fixture();
  try {
    await f.edit("package.json", '{"name":"ours"}\n');
    const M = await f.upstream("package.json", '{"name":"theirs"}\n');
    await f.follow();
    writeFileSync(
      resolve(f.runtime.repo("session"), "package.json"),
      '{"name":"both"}\n',
    );
    await f.runtime.resolveMergeConflicts("session", ["package.json"]);
    const committed = await f.runtime.checkpoint("session", "Owner checkpoint");
    assert.equal(committed.baseRevision, f.base);
    const stale = resolve(f.runtime.directory("session"), "setup.stale");
    rmSync(stale, { force: true });
    await f.follow();
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.ok(existsSync(stale));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a draft PR's resolving step finishes the pending update without reading the remote", async () => {
  const f = await fixture();
  try {
    await f.edit("code.txt", "ours\n");
    const M = await f.upstream("code.txt", "theirs\n");
    await f.follow();
    f.project.sources[0].remote = pathToFileURL(
      resolve(f.root, "missing.git"),
    ).href;
    forgetRemoteHeads();
    const env = {
      ...f.environment(),
      upstream: {
        sourceId: "repo",
        branch: "main",
        status: "conflicted" as const,
        seenRevision: M,
      },
    };
    const step = await f.follow({ code: "resolve" }, "turn", env);
    assert.equal(step.report?.status, "conflicted");
    assert.equal(step.update?.mainRevision, M);
    writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "both\n");
    await f.runtime.resolveMergeConflicts("session", ["code.txt"]);
    const done = await f.follow({ code: "resolve" }, "turn", env, step.update);
    assert.equal(done.report?.status, "current", JSON.stringify(done.report));
    assert.ok(done.report?.moved);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.equal(await f.runtime.mergeHead("session"), undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/**
 * A main integration that finds an update to main following left conflicted
 * (a merge, or a rewritten-main replay), with main moved on since.
 */
async function pendingUpdateIntegration(kind: "merge" | "rebase") {
  const f = await fixture();
  let M1: string;
  if (kind === "merge") {
    await f.edit("code.txt", "ours\n");
    await f.upstream("package.json", '{"name":"next"}\n', "Dependencies");
    M1 = await f.upstream("code.txt", "theirs\n", "Theirs");
  } else {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    await f.edit("code.txt", "ours\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "code.txt"), "theirs\n");
    writeFileSync(resolve(f.source, "package.json"), '{"name":"next"}\n');
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    M1 = await f.git(["rev-parse", "HEAD"]);
  }
  // A Build turn's safe point leaves the update conflicted; nothing resolves it.
  const followed = await f.follow();
  assert.equal(followed.report?.status, "conflicted");
  assert.equal(followed.update?.kind, kind);
  const M2 = await f.upstream("later.txt", "later\n", "Later");
  return { f, M1, M2, followed };
}

test("a main integration finishes an update following left conflicted, then merges the main it read", async () => {
  for (const kind of ["merge", "rebase"] as const) {
    const { f, M1, M2, followed } = await pendingUpdateIntegration(kind);
    try {
      const session = { ...f.session, activeExecutionId: "integration" };
      const delivery = {
        ...entity("delivery"),
        projectId: f.project.id,
        sessionId: "session",
        requestedBy: "owner",
        mode: "merge_main" as const,
        status: "integrating" as const,
        findings: [],
        repairs: 0,
        maxRepairs: 1,
      };
      const integration = await integrateMain(
        f.runtime,
        {
          project: f.project,
          session,
          environment: f.environment(),
          delivery,
        },
        sourceFor(f.runtime, f.project),
      );
      // The integration's target is the main it read, not the update's.
      assert.equal(integration.mainRevision, M2, kind);
      assert.deepEqual(integration.conflicts, ["code.txt"], kind);
      // The update's record and its "Before" checkpoint are untouched.
      assert.equal(f.runtime.savedUpdate("session")?.mainRevision, M1);
      // The agent resolves the update's conflicts through its tool.
      const stale = resolve(f.runtime.directory("session"), "setup.stale");
      rmSync(stale, { force: true });
      writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "both\n");
      const calls: any[] = [];
      const saved: any[] = [];
      const recorded: any[] = [];
      const app = (async (name: string, body: any) => {
        calls.push({ name, body });
        return name === "context" ? { session } : { ok: true };
      }) as unknown as AppCall;
      const state = {
        update: {
          ...followed.update!,
          branch: "main",
          status: "conflicted" as const,
          conflicts: ["code.txt"],
        },
      };
      const job = {
        execution: {
          id: "integration",
          kind: "integration",
          editable: true,
          leaseToken: "lease",
        },
        session,
        delivery: {
          ...delivery,
          baseBranch: integration.baseBranch,
          mainRevision: integration.mainRevision,
          conflictPaths: integration.conflicts,
        },
      } as unknown as Job;
      const result = await runTool(
        f.runtime,
        app,
        {
          job,
          turn: {
            state,
            save: async (patch: object) => {
              saved.push(patch);
              Object.assign(state, patch);
            },
          },
          record: (entry: object) => recorded.push(entry),
        } as unknown as ActiveTurn,
        { operation: "resolve_conflicts", paths: ["code.txt"] },
      );
      const body = result.body as any;
      // The update landed as its own checkpoint, with its label and base.
      const label =
        kind === "merge"
          ? `Updated to main ${M1.slice(0, 7)} (+2 commits)`
          : `Rebased onto rewritten main ${M1.slice(0, 7)}`;
      assert.equal(body.committed?.label, label, kind);
      assert.equal(body.committed?.baseRevision, M1);
      assert.equal(f.runtime.savedUpdate("session"), undefined);
      const follow = calls.find((c) => c.body.follow)?.body.follow;
      assert.equal(follow?.checkpoints?.[0]?.label, label);
      assert.equal(follow?.moved?.to, M1);
      assert.equal(saved.at(-1)?.update?.status, "done");
      assert.ok(recorded.some((r) => r.title === label));
      // Its dependency change reruns setup.
      assert.ok(existsSync(stale), `${kind}: setup was not invalidated`);
      // Then the main the integration read is merged.
      assert.deepEqual(body.integrated, { mainRevision: M2, conflicts: [] });
      assert.equal(await f.runtime.mergeHead("session"), M2);
      const reported = calls.find((c) => c.body.integration)?.body.integration;
      assert.equal(reported?.mainRevision, M2);
      assert.deepEqual(reported?.conflictPaths, []);
      const done = await f.runtime.checkpoint("session", "After changes");
      assert.equal(done.baseRevision, M2, kind);
      for (const main of [M1, M2])
        assert.equal(
          (
            await f.runtime.gitResult("session", [
              "merge-base",
              "--is-ancestor",
              main,
              done.revision,
            ])
          ).code,
          0,
          `${kind}: ${main} missing`,
        );
      assert.equal(f.read("code.txt"), "both\n");
      assert.equal(f.read("later.txt"), "later\n");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("a main integration lands an update whose conflicts were resolved before merging main", async () => {
  const { f, M1, M2 } = await pendingUpdateIntegration("merge");
  try {
    writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "both\n");
    await f.runtime.resolveMergeConflicts("session", ["code.txt"]);
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    const merged = await f.runtime.mergeMain("session", M2);
    assert.equal(merged.mainRevision, M2);
    assert.deepEqual(merged.conflicts, []);
    const landed = "landed" in merged ? merged.landed : undefined;
    assert.equal(
      landed?.label,
      `Updated to main ${M1.slice(0, 7)} (+2 commits)`,
    );
    assert.equal(landed?.baseRevision, M1);
    assert.equal(await f.runtime.mergeHead("session"), M2);
    // An integration's own merge pending continues; it is no update.
    assert.equal(await f.runtime.pendingFollow("session"), undefined);
    const again = await f.runtime.mergeMain("session", M2);
    assert.deepEqual(again, { mainRevision: M2, conflicts: [] });
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/** A session whose changes conflict with a rewritten main, left mid-replay. */
async function conflictedReplay() {
  const f = await fixture();
  await f.upstream("old.txt", "rewritten away\n");
  await f.follow();
  const oldBase = f.runtime.state("session")!.baseRevision!;
  const own = await f.edit("code.txt", "ours\n");
  await f.git(["reset", "--hard", "HEAD~1"]);
  writeFileSync(resolve(f.source, "code.txt"), "theirs\n");
  await f.git(["add", "."]);
  await f.git(["commit", "-m", "Rewritten"]);
  await f.git(["push", "--force", f.remote, "main"]);
  forgetRemoteHeads();
  const M = await f.git(["rev-parse", "HEAD"]);
  const r = await f.follow();
  assert.equal(r.report?.status, "conflicted", JSON.stringify(r.report));
  assert.equal(await f.runtime.mergeHead("session"), undefined);
  return { f, oldBase, own, M, r };
}

test("replay conflicts without MERGE_HEAD are never staged or committed as resolved", async () => {
  const { f, M } = await conflictedReplay();
  try {
    assert.equal(await f.runtime.revision("session"), undefined);
    const cp = await f.runtime.checkpoint("session", "Before turn");
    assert.equal(cp.label, "Merge conflicts awaiting resolution");
    assert.equal(await f.head(), M);
    assert.deepEqual(await f.runtime.mergeConflicts("session"), ["code.txt"]);
    assert.equal(await f.runtime.workTree("session"), undefined);
    // A main integration resolves the replay first instead of refusing.
    const merged = await f.runtime.mergeMain("session", M);
    assert.equal(merged.mainRevision, M);
    assert.deepEqual(merged.conflicts, ["code.txt"]);
    assert.equal("update" in merged && merged.update?.kind, "rebase");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a replay interrupted after writing conflicts, before saving its base, keeps its target", async () => {
  const { f, oldBase, M, r } = await conflictedReplay();
  try {
    // The interruption: the new base was not saved yet.
    f.runtime.save("session", {
      ...f.runtime.state("session")!,
      baseRevision: oldBase,
    });
    const resumed = await f.follow({}, "turn", f.environment(), r.update);
    assert.equal(resumed.report?.status, "conflicted");
    assert.equal(resumed.update?.mainRevision, M);
    assert.equal(resumed.update?.oldBase, oldBase);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    // A later turn without the saved intent reconstructs the same target.
    f.runtime.save("session", {
      ...f.runtime.state("session")!,
      baseRevision: oldBase,
    });
    const later = await f.follow();
    assert.equal(later.update?.mainRevision, M);
    writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "both\n");
    await f.runtime.resolveMergeConflicts("session", ["code.txt"]);
    const landed = await f.runtime.finishUpdate(
      "session",
      "main",
      later.update!,
      ["code.txt"],
    );
    assert.equal(landed?.baseRevision, M);
    const diff = (await f.runtime.diff("session")).content;
    assert.match(diff, /code\.txt/);
    assert.doesNotMatch(diff, /old\.txt/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a new turn claims conflicts an earlier turn left even while GitHub is unreachable", async () => {
  const f = await fixture();
  try {
    await f.edit("code.txt", "ours\n");
    const M = await f.upstream("code.txt", "theirs\n");
    const first = await f.follow();
    assert.equal(first.report?.status, "conflicted");
    f.project.sources[0].remote = pathToFileURL(
      resolve(f.root, "missing.git"),
    ).href;
    forgetRemoteHeads();
    const next = await f.follow();
    assert.equal(next.report?.status, "conflicted");
    assert.deepEqual(next.report?.conflictPaths, ["code.txt"]);
    assert.equal(next.update?.mainRevision, M);
    assert.equal(next.update?.oldBase, f.base);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a replay resolved entirely to main's side lands without a commit", async () => {
  const { f, M, r } = await conflictedReplay();
  try {
    writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "theirs\n");
    await f.runtime.resolveMergeConflicts("session", ["code.txt"]);
    const landed = await f.runtime.finishUpdate("session", "main", r.update!, [
      "code.txt",
    ]);
    assert.equal(landed?.revision, M);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.equal(await f.head(), M);
    // Resuming the same saved update is a no-op that also lands.
    const again = await f.follow({}, "turn", f.environment(), r.update);
    assert.equal(again.report?.status, "current", JSON.stringify(again.report));
    assert.equal(await f.head(), M);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a clean replay of changes main already holds lands on main itself", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "feature.txt"), "feature\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten with the feature"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    const M = await f.git(["rev-parse", "HEAD"]);
    const r = await f.follow();
    assert.equal(r.report?.status, "current", JSON.stringify(r.report));
    assert.equal(await f.head(), M);
    assert.equal(f.runtime.state("session")!.baseRevision, M);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
