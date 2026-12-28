import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Runtime, type FollowUpdate } from "../server/runtime.ts";
import { followMain, recoveryFollow } from "../server/follow-main.ts";
import { fixedAccess, forgetRemoteHeads } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import { crashDuringUpdate, type CrashPoint } from "./update-crash.ts";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { Domain } from "../server/domain.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import { config, configured } from "./fixtures.ts";
import { operate, type EnvironmentDeps } from "../server/worker-environment.ts";
import type { Environment } from "../shared/types.ts";
import { fixture } from "./follow-main-fixture.ts";

test("a rebase interrupted between its reset and its replay resumes from the saved update", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    const oldBase = f.runtime.state("session")!.baseRevision!;
    const own = await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    const M = await f.git(["rev-parse", "HEAD"]);
    // The interruption: the old head is kept and the checkout reset to M,
    // but the session's changes were not replayed yet.
    let saved: FollowUpdate | undefined;
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await f.runtime.git("session", [
      "update-ref",
      `refs/workbench/followed/${own.revision.slice(0, 12)}`,
      own.revision,
    ]);
    await f.runtime.git("session", ["reset", "--hard", M]);
    saved = { kind: "rebase", mainRevision: M, before: own.revision, oldBase };
    // Without the saved update, the follower would see main as contained.
    const r = await f.follow({}, "turn", f.environment(), saved);
    assert.equal(r.report?.status, "current", JSON.stringify(r.report));
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.equal(f.read("new.txt"), "new\n");
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "old.txt")),
      false,
    );
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.match(r.checkpoints.at(-1)!.label, /^Rebased onto rewritten main/);
    assert.match((await f.runtime.diff("session")).content, /feature\.txt/);
    // Work after a landed update is never rolled back by a stale intent.
    const after = await f.edit("later.txt", "later\n");
    const again = await f.follow({}, "turn", f.environment(), saved);
    assert.equal(again.report?.status, "current");
    assert.equal(await f.head(), after.revision);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("resuming an interrupted replay recovers locally even when GitHub is unreachable", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    const oldBase = f.runtime.state("session")!.baseRevision!;
    const own = await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    const M = await f.git(["rev-parse", "HEAD"]);
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await f.runtime.git("session", [
      "update-ref",
      `refs/workbench/followed/${own.revision.slice(0, 12)}`,
      own.revision,
    ]);
    await f.runtime.git("session", ["reset", "--hard", M]);
    const saved: FollowUpdate = {
      kind: "rebase",
      mainRevision: M,
      before: own.revision,
      oldBase,
    };
    const remote = f.project.sources[0].remote;
    f.project.sources[0].remote = pathToFileURL(
      resolve(f.root, "missing.git"),
    ).href;
    forgetRemoteHeads();
    const down = await f.follow({}, "turn", f.environment(), saved);
    assert.equal(down.report?.status, "unreachable");
    assert.equal(down.recovered, true);
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.equal(f.runtime.state("session")!.baseRevision, oldBase);
    // Once GitHub answers again, the next safe point rebases as usual.
    f.project.sources[0].remote = remote;
    forgetRemoteHeads();
    const up = await f.follow();
    assert.equal(up.report?.status, "current", JSON.stringify(up.report));
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.equal(f.runtime.state("session")!.baseRevision, M);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/**
 * Runs `step` as if the process died at the first call of `method`: that
 * call throws and nothing after it runs, not even the cleanup in `finally`.
 */
async function crashAt(
  runtime: Runtime,
  method: "save" | "invalidateSetup" | "gitResult",
  step: () => Promise<unknown>,
  skip = 0,
  when?: (args: unknown[]) => boolean,
) {
  const r = runtime as unknown as Record<string, unknown>;
  const original = r[method] as (...a: unknown[]) => unknown;
  const settle = r.settleUpdate;
  let calls = 0;
  let dead = false;
  r[method] = function (this: unknown, ...args: unknown[]) {
    if (dead || (when ? when(args) : calls++ === skip)) {
      dead = true;
      throw new Error("crash");
    }
    return original.apply(this, args);
  };
  r.settleUpdate = async function (this: unknown, ...args: unknown[]) {
    if (dead) return;
    return (settle as (...a: unknown[]) => unknown).apply(this, args);
  };
  try {
    await assert.rejects(step, /crash/);
  } finally {
    r[method] = original;
    r.settleUpdate = settle;
  }
}

test("a fast-forward interrupted before it lands still reruns setup for changed dependencies", async () => {
  const f = await fixture();
  try {
    const stale = resolve(f.runtime.directory("session"), "setup.stale");
    const M = await f.upstream("package.json", '{"name":"new"}\n');
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    const follow = () =>
      f.runtime.follow("session", {
        main: M,
        branch: "main",
        conflicts: "resolve",
      });
    // The checkout moved to M, then the process died before saving the base.
    await crashAt(f.runtime, "save", follow);
    assert.equal(await f.head(), M);
    assert.equal(f.runtime.state("session")!.baseRevision, f.base);
    assert.equal(existsSync(stale), false);
    const r = await follow();
    assert.equal(r.status, "current");
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.ok(existsSync(stale), "setup must rerun for package.json");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a merge interrupted after saving its new base still reruns setup when resumed", async () => {
  const f = await fixture();
  try {
    const stale = resolve(f.runtime.directory("session"), "setup.stale");
    await f.edit("feature.txt", "feature\n");
    const M = await f.upstream("package.json", '{"name":"new"}\n');
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    let saved: FollowUpdate | undefined;
    const follow = (resume?: FollowUpdate) =>
      f.runtime.follow("session", {
        main: M,
        branch: "main",
        conflicts: "resolve",
        resume,
        intent: async (plan, before, oldBase) => {
          saved = { kind: plan as "merge", mainRevision: M, before, oldBase };
        },
      });
    // Committed and based on M, then died before invalidating setup.
    await crashAt(f.runtime, "invalidateSetup", () => follow());
    assert.equal(saved?.kind, "merge");
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.equal(existsSync(stale), false);
    const r = await follow(saved);
    assert.equal(r.status, "current");
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.ok(existsSync(stale), "setup must rerun for package.json");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("preparation reruns setup for an update an interruption cut short", async () => {
  const f = await fixture();
  try {
    const stale = resolve(f.runtime.directory("session"), "setup.stale");
    const M = await f.upstream("package.json", '{"name":"new"}\n');
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await crashAt(f.runtime, "save", () =>
      f.runtime.follow("session", {
        main: M,
        branch: "main",
        conflicts: "resolve",
      }),
    );
    // Before any later follow, settling the record (as prepare does) marks setup.
    await (
      f.runtime as unknown as { settleUpdate(id: string): Promise<void> }
    ).settleUpdate("session");
    assert.ok(existsSync(stale));
    assert.equal(
      existsSync(resolve(f.runtime.directory("session"), "setup.update")),
      false,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a new turn after a replay interrupted between its reset and its replay restores the session's work", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    const M = await f.git(["rev-parse", "HEAD"]);
    // The process dies after resetting to the rewritten main, before the
    // session's changes are replayed; the turn's own intent is lost with it.
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await crashAt(
      f.runtime,
      "gitResult",
      async () =>
        f.runtime.follow("session", {
          main: await f.git(["rev-parse", "HEAD"]),
          branch: "main",
          conflicts: "resolve",
        }),
      0,
      (args) => (args[1] as string[])[0] === "cherry-pick",
    );
    assert.equal(await f.head(), M);
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "feature.txt")),
      false,
    );
    // A new turn, without any saved intent, recovers it before replanning.
    const r = await f.follow();
    assert.equal(r.report?.status, "current", JSON.stringify(r.report));
    assert.equal(f.read("feature.txt"), "feature\n");
    assert.equal(f.read("new.txt"), "new\n");
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "old.txt")),
      false,
    );
    assert.equal(f.runtime.state("session")!.baseRevision, M);
    assert.equal(f.runtime.savedUpdate("session"), undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a held wake after an interrupted replay still restores the session's work", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    const own = await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await crashAt(
      f.runtime,
      "gitResult",
      async () =>
        f.runtime.follow("session", {
          main: await f.git(["rev-parse", "HEAD"]),
          branch: "main",
          conflicts: "resolve",
        }),
      0,
      (args) => (args[1] as string[])[0] === "cherry-pick",
    );
    const held = await f.follow({ code: "hold", heldBy: "delivery" }, "wake");
    assert.equal(held.report?.status, "held", JSON.stringify(held.report));
    assert.equal(await f.head(), own.revision);
    assert.equal(f.read("feature.txt"), "feature\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("taking manual control recovers an interrupted replay first, and nothing resets the owner's edits after", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    await crashAt(
      f.runtime,
      "gitResult",
      async () =>
        f.runtime.follow("session", {
          main: await f.git(["rev-parse", "HEAD"]),
          branch: "main",
          conflicts: "resolve",
        }),
      0,
      (args) => (args[1] as string[])[0] === "cherry-pick",
    );
    assert.ok(f.runtime.savedUpdate("session"));
    // Under manual control, a wake's recovery never runs: it could reset.
    const skip = { code: "skip" as const, conflicts: "defer" as const };
    for (const writer of ["owner", "handoff"] as const)
      assert.equal(
        recoveryFollow(f.runtime, { id: "session", writer }, skip),
        undefined,
      );
    // Granting control recovers first, before the owner can edit.
    f.runtime.prepareManual = async () => ({
      state: f.runtime.state("session")!,
    });
    const deps = {
      runtime: f.runtime,
      access: fixedAccess(),
    } as unknown as EnvironmentDeps;
    await operate(
      deps,
      "prepare-manual",
      {
        session: f.session,
        project: f.project,
        environment: {
          ...entity("session"),
          projectId: f.project.id,
          sessionId: "session",
          ...f.runtime.state("session")!,
          lastUsedAt: new Date().toISOString(),
        } as Environment,
      },
      {},
    );
    assert.equal(f.runtime.savedUpdate("session"), undefined);
    assert.equal(f.read("feature.txt"), "feature\n");
    // The owner's edit to a tracked file survives later wakes.
    writeFileSync(resolve(f.runtime.repo("session"), "feature.txt"), "mine\n");
    const owner = { ...f.session, writer: "owner" as const };
    assert.equal(recoveryFollow(f.runtime, owner, skip), undefined);
    assert.equal(f.read("feature.txt"), "mine\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/**
 * The session's own work, and main moved under it: merged (conflicting in
 * code.txt) or force-pushed (rewritten), changing a dependency manifest.
 */
async function updateUnderWork(
  f: Awaited<ReturnType<typeof fixture>>,
  kind: CrashPoint,
) {
  if (kind === "replay") {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
  }
  writeFileSync(resolve(f.runtime.repo("session"), "feature.txt"), "mine\n");
  const own = await f.edit("code.txt", "ours\n");
  if (kind === "merge") {
    await f.upstream("package.json", '{"name":"next"}\n', "Dependencies");
    await f.upstream("code.txt", "theirs\n", "Theirs");
  } else {
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "package.json"), '{"name":"next"}\n');
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
  }
  return own.revision;
}

test("a worker killed mid-update leaves it for the next wake to recover, with the session's work and setup intact", async () => {
  for (const at of ["merge", "replay"] as const) {
    const f = await fixture();
    try {
      const own = await updateUnderWork(f, at);
      const oldBase = f.runtime.state("session")!.baseRevision!;
      await crashDuringUpdate({
        config: f.runtime.config,
        target: {
          session: f.session,
          project: f.project,
          environment: f.environment(),
          follow: { code: "follow", conflicts: "resolve" },
        },
        at,
      });
      const dir = f.runtime.directory("session");
      assert.equal(
        f.runtime.savedUpdate("session")?.kind,
        at === "merge" ? "merge" : "rebase",
      );
      assert.ok(existsSync(resolve(dir, "setup.update")), at);
      assert.equal(existsSync(resolve(dir, "setup.stale")), false, at);
      if (at === "replay")
        assert.equal(
          existsSync(resolve(f.runtime.repo("session"), "feature.txt")),
          false,
        );
      // A restarted worker's wake, which only follows clean merges.
      const restarted = new Runtime(f.runtime.config);
      const woke = await followMain(
        restarted,
        {
          session: f.session,
          project: f.project,
          environment: f.environment(),
          follow: { code: "follow", conflicts: "defer" },
        },
        sourceFor(f.runtime, f.project),
        { point: "wake" },
      );
      // The session's own work is in the checkout either way.
      assert.equal(f.read("feature.txt"), "mine\n", at);
      if (at === "merge") {
        // The conflicted merge stays for the next Build turn to resolve.
        assert.equal(
          woke.report?.status,
          "conflicted",
          JSON.stringify(woke.report),
        );
        assert.deepEqual(woke.report?.conflictPaths, ["code.txt"]);
        assert.match(f.read("code.txt"), /ours/);
        assert.equal(await f.head(), own);
        assert.ok(await restarted.mergeHead("session"));
        assert.ok(restarted.savedUpdate("session"));
      } else {
        // The half-done replay is rolled back to the session's own head
        // and base; a wake never replays, so main stays rewritten.
        assert.equal(
          woke.report?.status,
          "rewritten",
          JSON.stringify(woke.report),
        );
        assert.equal(await f.head(), own);
        assert.equal(restarted.state("session")!.baseRevision, oldBase);
        assert.equal(f.read("code.txt"), "ours\n");
        assert.equal(restarted.savedUpdate("session"), undefined);
      }
      // Setup moved with the files it may have seen: it reruns.
      assert.ok(
        existsSync(resolve(dir, "setup.stale")),
        `${at}: setup not stale`,
      );
      assert.equal(existsSync(resolve(dir, "setup.update")), false, at);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

/**
 * The application and the worker's environment calls around a fixture
 * session, joined the way WorkerGateway joins them over HTTP, so the owner's
 * POST /control runs the real interrupt, prepareManual and checkpoint path.
 * Only the runtime container start is replaced (it needs Docker).
 */
function controlApp(
  f: Awaited<ReturnType<typeof fixture>>,
  runtime = new Runtime(f.runtime.config),
) {
  const store = configured(new Domain(new Store()).store);
  store.put("projects", { ...f.project, ownerId: "local-owner" });
  store.put("sessions", {
    ...f.session,
    ownerId: "local-owner",
    writer: null,
    status: "idle",
  });
  store.put("environments", f.environment());
  runtime.prepareManual = async (target) => ({
    state: runtime.state(target.session.id)!,
  });
  const deps = {
    runtime,
    terminals: { close: async () => {} },
    app: async () => ({}),
    access: fixedAccess(),
    interruptSession: async () => {},
  } as unknown as EnvironmentDeps;
  const gateway: Gateway = {
    call: (operation, session, environment, input, project) =>
      operate(
        deps,
        operation,
        { session, environment, project: project! },
        input,
      ),
  };
  const app = createApp(store, config, gateway);
  const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
  const control = () =>
    app.request(config.origin + "/api/sessions/session/control", {
      method: "POST",
      headers: { origin: config.origin, cookie },
    });
  return { store, runtime, control };
}

test("taking manual control through the application recovers an unfinished update first, or refuses with 409", async () => {
  for (const at of ["merge", "replay"] as const) {
    const f = await fixture();
    try {
      const own = await updateUnderWork(f, at);
      await crashDuringUpdate({
        config: f.runtime.config,
        target: {
          session: f.session,
          project: f.project,
          environment: f.environment(),
          follow: { code: "follow", conflicts: "resolve" },
        },
        at,
      });
      const c = controlApp(f);
      if (at === "replay") {
        // Recovery can't finish (its reset fails): control is refused,
        // and nothing else moved.
        const original = c.runtime.gitResult;
        c.runtime.gitResult = function (this: Runtime, id, args, input) {
          if (args[0] === "reset" && args[1] === "--hard")
            return Promise.resolve({ code: 1, stdout: "", stderr: "injected" });
          return original.call(this, id, args, input);
        } as Runtime["gitResult"];
        const refused = await c.control();
        assert.equal(refused.status, 409, await refused.clone().text());
        assert.match(
          (await refused.json()).error,
          /interrupted update to main could not be finished/,
        );
        assert.notEqual(c.store.require("sessions", "session").writer, "owner");
        assert.ok(c.runtime.savedUpdate("session"));
        assert.equal(
          existsSync(resolve(f.runtime.repo("session"), "feature.txt")),
          false,
        );
        c.runtime.gitResult = original;
      }
      const granted = await c.control();
      assert.equal(granted.status, 200, await granted.clone().text());
      assert.equal((await granted.json()).writer, "owner");
      // The owner edits the session's own work, never a half-applied update.
      assert.equal(f.read("feature.txt"), "mine\n", at);
      const environment = c.store.require("environments", "session");
      assert.equal(environment.upstream?.sourceId, "repo", at);
      const labels = c.store
        .all("checkpoints", { sessionId: "session" })
        .map((cp) => cp.label);
      assert.ok(
        labels.includes(
          at === "merge"
            ? "Merge conflicts awaiting resolution"
            : "Before manual editing",
        ),
        labels.join(", "),
      );
      if (at === "merge") {
        // A merge waiting on its conflicts is stable: the owner may edit
        // them, and the next Build turn still owns the update.
        assert.match(f.read("code.txt"), /ours/);
        assert.deepEqual(await c.runtime.mergeConflicts("session"), [
          "code.txt",
        ]);
        assert.ok(c.runtime.savedUpdate("session"));
        assert.equal(environment.upstream?.status, "conflicted");
        assert.equal(await f.head(), own);
      } else {
        assert.equal(c.runtime.savedUpdate("session"), undefined);
        assert.equal(await f.head(), own);
        assert.equal(f.read("code.txt"), "ours\n");
      }
      // Under manual control a wake never finishes or resets anything.
      assert.equal(
        recoveryFollow(
          c.runtime,
          c.store.require("sessions", "session"),
          undefined,
        ),
        undefined,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("a delivery step that doesn't follow still restores work an interrupted replay left out, before its checkpoint", async () => {
  const f = await fixture();
  try {
    await f.upstream("old.txt", "rewritten away\n");
    await f.follow();
    await f.edit("feature.txt", "feature\n");
    await f.git(["reset", "--hard", "HEAD~1"]);
    writeFileSync(resolve(f.source, "new.txt"), "new\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Rewritten"]);
    await f.git(["push", "--force", f.remote, "main"]);
    forgetRemoteHeads();
    await f.runtime.git("session", ["fetch", f.remote, "main"]);
    const M = await f.git(["rev-parse", "HEAD"]);
    await crashAt(
      f.runtime,
      "gitResult",
      () =>
        f.runtime.follow("session", {
          main: M,
          branch: "main",
          conflicts: "resolve",
        }),
      0,
      (args) => (args[1] as string[])[0] === "cherry-pick",
    );
    assert.equal(
      existsSync(resolve(f.runtime.repo("session"), "feature.txt")),
      false,
    );
    // An integration or review step: the application's policy is skip.
    const skip = { code: "skip" as const, conflicts: "resolve" as const };
    const policy = recoveryFollow(f.runtime, { id: "session" }, skip);
    assert.deepEqual(policy, { code: "resolve", conflicts: "resolve" });
    // The remote is unreachable: recovery is local only.
    f.project.sources[0].remote = pathToFileURL(
      resolve(f.root, "missing.git"),
    ).href;
    await f.follow(policy!);
    assert.equal(f.read("feature.txt"), "feature\n");
    const cp = await f.runtime.checkpoint("session", "Before main integration");
    assert.match(
      await f.runtime.git("session", ["ls-tree", "--name-only", cp.revision]),
      /feature\.txt/,
    );
    // Nothing unfinished: a skipped safe point stays skipped.
    assert.equal(recoveryFollow(f.runtime, { id: "session" }, skip), undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
