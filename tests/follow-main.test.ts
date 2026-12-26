import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  Runtime,
  gitSubcommand,
  type FollowUpdate,
} from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import {
  followLine,
  followMain,
  recoveryFollow,
} from "../server/follow-main.ts";
import { integrateMain } from "../server/main-delivery.ts";
import { fixedAccess, forgetRemoteHeads } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import { runTool } from "../server/agent-tools.ts";
import { crashDuringUpdate, type CrashPoint } from "./update-crash.ts";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { Domain } from "../server/domain.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import { config, configured } from "./fixtures.ts";
import { filesDiffer, type ActiveTurn } from "../server/turn.ts";
import type { AppCall } from "../server/app-client.ts";
import { afterFollow, definitionHash } from "../server/follow-machine.ts";
import { turnStateSchema } from "../server/protocol.ts";
import { mainHint } from "../server/turn-context.ts";
import { operate, type EnvironmentDeps } from "../server/worker-environment.ts";
import {
  defaultDefinition,
  type Environment,
  type FollowJob,
  type Job,
  type Project,
  type Session,
} from "../shared/types.ts";

async function fixture() {
  forgetRemoteHeads();
  const root = mkdtempSync(resolve(tmpdir(), "workbench-follow-"));
  const source = resolve(root, "source"),
    remote = resolve(root, "remote.git");
  mkdirSync(source);
  const git = async (args: string[], cwd = source) => {
    const r = await command(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        ...args,
      ],
      { cwd },
    );
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  await git(["init", "-b", "main"]);
  writeFileSync(resolve(source, "code.txt"), "base\n");
  writeFileSync(resolve(source, "package.json"), "{}\n");
  await git(["add", "."]);
  await git(["commit", "-m", "Initial"]);
  await git(["clone", "--bare", source, remote]);
  const definition = { ...defaultDefinition(), ports: [], setup: "npm ci" };
  const project: Project = {
    ...entity("project"),
    ownerId: "owner",
    name: "Test",
    instructions: "",
    documents: [],
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: pathToFileURL(remote).href,
      },
    ],
    definition,
    lastInteractionAt: new Date().toISOString(),
  };
  const runtime = new Runtime({ root, repositoryRoot: root, image: "unused" });
  const base = await runtime.initialize("session", sourceFor(runtime, project));
  runtime.save("session", {
    definition,
    baseRevision: base,
    revision: base,
    branch: "workbench/session",
    services: [],
    generation: 0,
    status: "sleeping",
  });
  const session = {
    ...entity("session"),
    ownerId: "owner",
    projectId: project.id,
    sourceId: "repo",
    title: "Feature",
    status: "working",
    model: { harness: "codex", model: "test", effort: "high" },
    readOnly: false,
    writer: "agent",
    lastInteractionAt: new Date().toISOString(),
    panelRevision: 0,
    contextDocumentIds: [],
  } as Session;
  const environment = (): Environment => ({
    ...entity("session"),
    projectId: project.id,
    sessionId: "session",
    ...runtime.state("session")!,
    definitionBasis: definitionHash(definition),
    lastUsedAt: new Date().toISOString(),
  });
  const upstream = async (
    file: string,
    content: string,
    message = "Upstream",
  ) => {
    mkdirSync(resolve(source, file, ".."), { recursive: true });
    writeFileSync(resolve(source, file), content);
    await git(["add", "."]);
    await git(["commit", "-m", message]);
    await git(["push", remote, "main"]);
    forgetRemoteHeads();
    return git(["rev-parse", "HEAD"]);
  };
  const edit = async (file: string, content: string) => {
    writeFileSync(resolve(runtime.repo("session"), file), content);
    return runtime.checkpoint("session", "Change", `Change ${file}`);
  };
  const follow = (
    f: Partial<FollowJob> = {},
    point: "turn" | "wake" = "turn",
    env = environment(),
    resume?: FollowUpdate,
  ) =>
    followMain(
      runtime,
      {
        session,
        project,
        environment: env,
        follow: { code: "follow", conflicts: "resolve", ...f },
      },
      sourceFor(runtime, project),
      { point, resume },
    );
  const head = () => runtime.git("session", ["rev-parse", "HEAD"]);
  const read = (file: string) =>
    readFileSync(resolve(runtime.repo("session"), file), "utf8");
  return {
    root,
    source,
    remote,
    runtime,
    project,
    session,
    git,
    upstream,
    edit,
    follow,
    head,
    read,
    base,
    environment,
  };
}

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

test("host-side diffs of the work tree never run a nested repository's clean filter", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const nested = resolve(repo, "nested");
    const marker = resolve(f.root, "filter-ran");
    mkdirSync(nested);
    await f.git(["init", "-b", "main"], nested);
    await f.git(
      ["config", "filter.probe.clean", `touch ${JSON.stringify(marker)}; cat`],
      nested,
    );
    writeFileSync(resolve(nested, ".gitattributes"), "* filter=probe\n");
    writeFileSync(resolve(nested, "file.txt"), "one\n");
    await f.git(["add", "."], nested);
    await f.git(["commit", "-m", "Nested"], nested);
    // The session records the nested repository as a gitlink.
    await f.runtime.checkpoint("session", "Change", "Add nested");
    writeFileSync(resolve(nested, "file.txt"), "two\n");
    rmSync(marker, { force: true });
    // The probe is real: an unprotected diff runs the filter.
    await f.runtime.gitResult("session", ["diff", "--name-only", "HEAD", "--"]);
    assert.ok(existsSync(marker), "fixture filter should run unprotected");
    rmSync(marker, { force: true });
    const runtime = f.runtime as unknown as {
      invalidateSetup(id: string, from: string): Promise<void>;
    };
    await runtime.invalidateSetup("session", f.base);
    await f.runtime.mergeConflicts("session");
    await f.runtime.merging("session");
    await f.runtime.diff("session");
    // Following main, which probes pending conflicts and invalidates setup.
    await f.upstream("package.json", '{"name":"new"}\n');
    await f.follow();
    assert.equal(existsSync(marker), false, "a nested clean filter ran");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("checkpoints still record a nested repository's commit, and its removal", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const nested = resolve(repo, "nested");
    mkdirSync(nested);
    await f.git(["init", "-b", "main"], nested);
    writeFileSync(resolve(nested, "file.txt"), "one\n");
    await f.git(["add", "."], nested);
    await f.git(["commit", "-m", "One"], nested);
    const gitlink = async () =>
      (await f.runtime.git("session", ["ls-tree", "HEAD", "nested"])).split(
        /\s+/,
      )[2];
    await f.runtime.checkpoint("session", "Change", "Add nested");
    assert.equal(await gitlink(), await f.git(["rev-parse", "HEAD"], nested));
    writeFileSync(resolve(nested, "file.txt"), "two\n");
    await f.git(["commit", "-am", "Two"], nested);
    await f.runtime.checkpoint("session", "Change", "Move nested");
    assert.equal(await gitlink(), await f.git(["rev-parse", "HEAD"], nested));
    rmSync(nested, { recursive: true, force: true });
    await f.runtime.checkpoint("session", "Change", "Remove nested");
    assert.equal(await gitlink(), undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("checkpoints read a nested repository's HEAD without running its fetch or upload-pack", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const nested = resolve(repo, "nested");
    const marker = resolve(f.root, "uploadpack-ran");
    mkdirSync(nested);
    await f.git(["init", "-b", "main"], nested);
    writeFileSync(resolve(nested, "file.txt"), "one\n");
    await f.git(["add", "."], nested);
    await f.git(["commit", "-m", "One"], nested);
    const one = await f.git(["rev-parse", "HEAD"], nested);
    await f.runtime.checkpoint("session", "Change", "Add nested");
    // A partial clone whose HEAD names a commit it doesn't have: a Git read
    // of HEAD^{commit} lazily fetches it through the configured upload-pack.
    const missing = "1".repeat(40);
    await f.git(["config", "remote.origin.url", f.remote], nested);
    await f.git(["config", "remote.origin.promisor", "true"], nested);
    await f.git(
      ["config", "remote.origin.partialclonefilter", "blob:none"],
      nested,
    );
    await f.git(["config", "extensions.partialClone", "origin"], nested);
    await f.git(
      [
        "config",
        "remote.origin.uploadpack",
        `touch ${JSON.stringify(marker)}; false`,
      ],
      nested,
    );
    writeFileSync(
      resolve(nested, ".git", "refs", "heads", "main"),
      `${missing}\n`,
    );
    // The probe is real: Git's own read runs the upload-pack.
    await command(
      "git",
      [
        "--git-dir",
        resolve(nested, ".git"),
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ],
      { cwd: f.root },
    );
    assert.ok(existsSync(marker), "fixture upload-pack should run unprotected");
    rmSync(marker, { force: true });
    await f.runtime.checkpoint("session", "Change", "Move nested");
    assert.equal(existsSync(marker), false, "a nested upload-pack ran");
    const gitlink = (
      await f.runtime.git("session", ["ls-tree", "HEAD", "nested"])
    ).split(/\s+/)[2];
    assert.equal(gitlink, missing);
    assert.notEqual(gitlink, one);
    // Packed refs and a .git file pointing elsewhere are read too.
    const elsewhere = resolve(f.root, "elsewhere.git");
    renameSync(resolve(nested, ".git"), elsewhere);
    rmSync(resolve(elsewhere, "refs", "heads", "main"), { force: true });
    writeFileSync(
      resolve(elsewhere, "packed-refs"),
      `# pack-refs with: peeled fully-peeled sorted\n${one} refs/heads/main\n`,
    );
    writeFileSync(resolve(nested, ".git"), `gitdir: ${elsewhere}\n`);
    await f.runtime.checkpoint("session", "Change", "Back to one");
    assert.equal(
      (await f.runtime.git("session", ["ls-tree", "HEAD", "nested"])).split(
        /\s+/,
      )[2],
      one,
    );
    assert.equal(existsSync(marker), false, "a nested upload-pack ran");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/**
 * A gitlink conflict over a nested partial clone: base, session and main
 * each record a different commit the nested repository lacks, so Git's
 * submodule merge would lazily fetch them through its uploadpack command.
 */
async function nestedConflict(f: Awaited<ReturnType<typeof fixture>>) {
  const marker = resolve(f.root, "uploadpack-ran");
  const [X, Y, Z] = ["1", "2", "3"].map((c) => c.repeat(40));
  const gitlink = async (cwd: string, oid: string) => {
    writeFileSync(
      resolve(cwd, ".gitmodules"),
      '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n',
    );
    await f.git(["add", ".gitmodules"], cwd);
    await f.git(
      ["update-index", "--add", "--cacheinfo", `160000,${oid},sub`],
      cwd,
    );
    await f.git(["commit", "-m", `Sub ${oid.slice(0, 1)}`], cwd);
  };
  await gitlink(f.source, X);
  await f.git(["push", f.remote, "main"]);
  forgetRemoteHeads();
  await f.follow();
  // The session's nested partial clone.
  const sub = resolve(f.runtime.repo("session"), "sub");
  mkdirSync(sub, { recursive: true });
  await f.git(["init", "-b", "main"], sub);
  writeFileSync(resolve(sub, "file.txt"), "nested\n");
  await f.git(["add", "."], sub);
  await f.git(["commit", "-m", "Nested"], sub);
  for (const [k, v] of [
    ["remote.origin.url", f.remote],
    ["remote.origin.promisor", "true"],
    ["remote.origin.partialclonefilter", "blob:none"],
    ["extensions.partialClone", "origin"],
    ["protocol.file.allow", "always"],
    ["remote.origin.uploadpack", `touch ${JSON.stringify(marker)}; false`],
  ])
    await f.git(["config", k, v], sub);
  writeFileSync(resolve(sub, ".git", "refs", "heads", "main"), `${Y}\n`);
  await f.runtime.checkpoint("session", "Change", "Move sub");
  assert.equal(
    (await f.runtime.git("session", ["ls-tree", "HEAD", "sub"])).split(
      /\s+/,
    )[2],
    Y,
  );
  // Main records another commit the nested clone lacks.
  await f.git(["update-index", "--cacheinfo", `160000,${Z},sub`]);
  await f.git(["commit", "-m", "Sub Z"]);
  await f.git(["push", f.remote, "main"]);
  forgetRemoteHeads();
  await f.runtime.git("session", ["fetch", f.remote, "main"]);
  const M = await f.git(["rev-parse", "HEAD"]);
  // The probe is real: Git's own merge-tree, unprotected, runs it.
  await command(
    "git",
    [
      "--git-dir",
      resolve(f.runtime.directory("session"), "git"),
      "--work-tree",
      f.runtime.repo("session"),
      "merge-tree",
      "--write-tree",
      "HEAD",
      M,
    ],
    { cwd: f.root },
  );
  assert.ok(existsSync(marker), "fixture upload-pack should run unprotected");
  rmSync(marker, { force: true });
  return { marker, M };
}

test("probes, merges and replays over a nested repository never run its upload-pack", async () => {
  for (const step of ["probe", "merge", "follow", "replay"] as const) {
    const f = await fixture();
    try {
      const { marker, M } = await nestedConflict(f);
      if (step === "probe") {
        const probe = await f.runtime.probeMerge("session", M);
        assert.ok(probe, step);
      } else if (step === "merge") {
        const merged = await f.runtime.mergeMain("session", M);
        assert.ok(merged.conflicts.includes("sub"), JSON.stringify(merged));
      } else if (step === "follow") {
        await f.follow({}, "turn");
      } else {
        // Main rewritten: the session's change is replayed onto it.
        await f.git(["reset", "--hard", "HEAD~2"]);
        writeFileSync(resolve(f.source, "new.txt"), "new\n");
        await f.git(["add", "new.txt"]);
        await f.git(["commit", "-m", "Rewritten"]);
        await f.git([
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${"4".repeat(40)},sub`,
        ]);
        writeFileSync(
          resolve(f.source, ".gitmodules"),
          '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n',
        );
        await f.git(["add", ".gitmodules"]);
        await f.git(["commit", "-m", "Sub 4"]);
        await f.git(["push", "--force", f.remote, "main"]);
        forgetRemoteHeads();
        await f.follow({}, "turn");
      }
      assert.equal(
        existsSync(marker),
        false,
        `${step} ran a nested upload-pack`,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("a conflicted gitlink over a changed nested repository is never opened while its update is resolved or lands", async () => {
  for (const step of ["merge", "replay"] as const) {
    const f = await fixture();
    try {
      const { marker, M } = await nestedConflict(f);
      const repo = f.runtime.repo("session");
      const sub = resolve(repo, "sub");
      if (step === "replay") {
        // Main rewritten under the session's own gitlink change.
        await f.git(["reset", "--hard", "HEAD~1"]);
        await f.git([
          "update-index",
          "--cacheinfo",
          `160000,${"4".repeat(40)},sub`,
        ]);
        await f.git(["commit", "-m", "Sub 4"]);
        await f.git(["push", "--force", f.remote, "main"]);
        forgetRemoteHeads();
      } else assert.ok(M);
      // The conflicted path is a changed nested repository: at a commit it
      // has, other than the one recorded, and dirty under a clean filter,
      // which its status would run.
      const own = (
        await command("git", ["rev-list", "--all", "--max-count=1"], {
          cwd: sub,
        })
      ).stdout.trim();
      writeFileSync(resolve(sub, ".git", "refs", "heads", "main"), `${own}\n`);
      const filtered = resolve(f.root, "nested-filter-ran");
      await f.git(
        [
          "config",
          "filter.probe.clean",
          `touch ${JSON.stringify(filtered)}; cat`,
        ],
        sub,
      );
      writeFileSync(resolve(sub, ".gitattributes"), "* filter=probe\n");
      // Same size as committed, so Git must hash (filter) it to compare.
      writeFileSync(resolve(sub, "file.txt"), "NESTED\n");
      // The probe is real: Git's own status in it runs the filter.
      await command("git", ["status", "--porcelain"], { cwd: sub });
      assert.ok(existsSync(filtered), "fixture filter should run unprotected");
      rmSync(filtered, { force: true });
      rmSync(marker, { force: true });
      // An unconflicted edit to land alongside the update.
      writeFileSync(resolve(repo, "own.txt"), "own\n");
      await f.runtime.checkpoint("session", "Change", "Own change");
      writeFileSync(resolve(repo, "code.txt"), "dirty\n");
      const first = await f.follow({}, "turn");
      assert.equal(first.report?.status, "conflicted", step);
      assert.ok(first.update, step);
      assert.ok(
        (await f.runtime.mergeConflicts("session")).includes("sub"),
        step,
      );
      const opened = () =>
        [marker, filtered].filter((m) => existsSync(m)).join(", ");
      // While the conflict waits: checkpoints, preview trees, validation,
      // probes, a later safe point, and a main integration.
      const cp = await f.runtime.checkpoint("session", "Before turn");
      assert.equal(cp.label, "Merge conflicts awaiting resolution");
      assert.equal(await f.runtime.revision("session"), undefined);
      assert.equal(await f.runtime.workTree("session"), undefined);
      const key = await (
        f.runtime as unknown as {
          validationKey(id: string, d: unknown): Promise<string | undefined>;
        }
      ).validationKey("session", f.runtime.state("session")!.definition);
      assert.equal(key, undefined);
      await f.runtime.diff("session");
      await f.runtime.merging("session");
      await f.follow({}, "turn");
      const integrated = await f.runtime.mergeMain(
        "session",
        f.runtime.savedUpdate("session")!.mainRevision,
      );
      assert.ok(integrated.conflicts.includes("sub"), step);
      // resolve_conflicts refuses to stage a nested repository, and the
      // update can't land around it.
      await assert.rejects(
        f.runtime.resolveMergeConflicts("session", ["sub"]),
        /regular/,
      );
      assert.equal(
        await f.runtime.finishUpdate("session", "main", first.update!, []),
        undefined,
      );
      assert.equal(opened(), "", `${step}: while conflicted, ran ${opened()}`);
      // Resolved without the nested repository: the update lands, while
      // another changed nested repository stays in the checkout.
      const other = resolve(repo, "other");
      mkdirSync(other);
      await f.git(["init", "-b", "main"], other);
      writeFileSync(resolve(other, "file.txt"), "one\n");
      await f.git(["add", "."], other);
      await f.git(["commit", "-m", "Other"], other);
      await f.git(
        [
          "config",
          "filter.probe.clean",
          `touch ${JSON.stringify(filtered)}; cat`,
        ],
        other,
      );
      writeFileSync(resolve(other, ".gitattributes"), "* filter=probe\n");
      writeFileSync(resolve(other, "file.txt"), "changed\n");
      rmSync(sub, { recursive: true, force: true });
      const conflicts = await f.runtime.mergeConflicts("session");
      writeFileSync(resolve(repo, "code.txt"), "resolved\n");
      const resolved = await f.runtime.resolveMergeConflicts(
        "session",
        conflicts,
      );
      assert.deepEqual(resolved.conflicts, [], step);
      const landed = await f.runtime.finishUpdate(
        "session",
        "main",
        first.update!,
        conflicts,
      );
      assert.ok(landed, step);
      await f.runtime.checkpoint("session", "After changes");
      await f.follow({}, "turn");
      assert.equal(opened(), "", `${step}: landing ran ${opened()}`);
      assert.equal(f.read("own.txt"), "own\n");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("only an explicit fetch may use a local transport", () => {
  assert.equal(gitSubcommand(["-c", "a=b", "fetch", "x"]), "fetch");
  assert.equal(gitSubcommand(["--git-dir", "fetch", "merge"]), "merge");
  assert.equal(gitSubcommand(["-c", "commit.gpgSign=false", "merge"]), "merge");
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
