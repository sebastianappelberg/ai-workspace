import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  writeFileSync,
  readFileSync,
  rmSync,
  mkdtempDisposableSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Runtime } from "../server/runtime.ts";
import {
  integrateMain,
  publishMain,
  resolveBaseBranch,
  syncMain,
} from "../server/main-delivery.ts";
import { fixedAccess, gitTransport, symrefBranch } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import type { DeliveryTarget } from "../server/protocol.ts";
import type { Squash } from "../server/main-delivery.ts";
import { src, fixture } from "./main-delivery-fixture.ts";

test("a master-default repository prepares, integrates and publishes on master, never main", async () => {
  const f = await fixture("master");
  try {
    // Session preparation checks the default branch out on the session branch.
    const master = await f.git(["--git-dir", f.remote, "rev-parse", "master"]);
    assert.equal(f.runtime.state("session")!.baseRevision, master);
    assert.equal(
      await f.runtime.git("session", ["symbolic-ref", "HEAD"]),
      "refs/heads/workbench/session",
    );
    assert.equal(
      readFileSync(resolve(f.runtime.repo("session"), "code.txt"), "utf8"),
      "base\n",
    );
    // A stale recorded branch gives way to the remote's actual default.
    f.target.project.sources[0].defaultBranch = "main";
    writeFileSync(resolve(f.runtime.repo("session"), "feature.txt"), "new\n");
    await f.runtime.checkpoint("session", "Feature");
    const theirs = await f.upstream("other.txt", "upstream\n");
    const integration = await integrateMain(f.runtime, f.target, src(f));
    assert.equal(integration.baseBranch, "master");
    assert.equal(integration.mainRevision, theirs);
    assert.deepEqual(integration.conflicts, []);
    const candidate = await f.runtime.checkpoint("session", "Integration");
    const ready: DeliveryTarget = {
      ...f.target,
      session: { ...f.target.session, writer: "delivery" as const },
      delivery: {
        ...f.target.delivery,
        status: "ready" as const,
        baseBranch: integration.baseBranch,
        mainRevision: integration.mainRevision,
        reviewedRevision: candidate.revision,
      },
    };
    const refspecs: string[] = [];
    const runner = f.runtime.run;
    f.runtime.run = async (executable, args, options) => {
      if (args.includes("push") || args.includes("fetch"))
        refspecs.push(args.at(-1)!);
      return runner(executable, args, options);
    };
    const result = await publishMain(f.runtime, ready, src(f), async () => {});
    assert.equal(result.status, "merged");
    const revision = result.status === "merged" ? result.revision : "";
    assert.ok(refspecs.includes(`${revision}:refs/heads/master`));
    assert.ok(!refspecs.some((r) => r.includes("refs/heads/main")));
    assert.equal(
      await f.git(["--git-dir", f.remote, "rev-parse", "master"]),
      revision,
    );
    assert.equal(
      await f.git(["--git-dir", f.remote, "for-each-ref", "refs/heads/main"]),
      "",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a new session's checkout records the default branch it was cloned from", async () => {
  const f = await fixture("master");
  try {
    const runner = f.runtime.run;
    // Only the checkout's network needs Docker, and there is none yet.
    const docker: string[] = [];
    f.runtime.run = async (executable, args, options) => {
      if (executable !== "docker") return runner(executable, args, options);
      docker.push(args.join(" "));
      return { code: args[1] === "inspect" ? 1 : 0, stdout: "", stderr: "" };
    };
    const session = { ...f.target.session, id: "fresh" };
    const state = await f.runtime.checkout(
      session,
      {
        ...f.target.environment,
        sessionId: "fresh",
        branch: "workbench/fresh",
      },
      sourceFor(f.runtime, f.target.project, "repo", "fixture"),
    );
    assert.equal(state.defaultBranch, "master");
    // As for every session: deploy/uninstall.sh --purge deletes by this label.
    const installation = createHash("sha256")
      .update(f.root)
      .digest("hex")
      .slice(0, 12);
    assert.ok(
      docker.includes(
        `network create --label workbench.session=fresh --label workbench.installation=${installation} workbench-fresh-network`,
      ),
      docker.join("\n"),
    );
    assert.equal(f.runtime.state("fresh")!.defaultBranch, "master");
    assert.equal(
      await f.runtime.git("fresh", ["symbolic-ref", "HEAD"]),
      "refs/heads/workbench/fresh",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("the base branch comes from the remote's HEAD, then the recorded branch, then main, and must be a valid name", async () => {
  assert.equal(
    symrefBranch(`ref: refs/heads/master\tHEAD\n${"a".repeat(40)}\tHEAD\n`),
    "master",
  );
  assert.equal(symrefBranch(`${"a".repeat(40)}\tHEAD\n`), undefined);
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-branch-"));
  const root = rootDir.path;
  const runtime = new Runtime({
    root,
    repositoryRoot: root,
    image: "unused",
  });
  let advertised = "";
  const runner = runtime.run;
  runtime.run = async (executable, args, options) =>
    args.includes("ls-remote")
      ? { code: 0, stdout: advertised, stderr: "" }
      : runner(executable, args, options);
  const resolveWith = (known?: string) =>
    resolveBaseBranch(
      runtime,
      "session",
      gitTransport(
        runtime,
        {
          projectId: "p",
          sourceId: "r",
          remote: "remote",
          defaultBranch: known,
        },
        fixedAccess("token"),
      ),
    );
  advertised = `${"a".repeat(40)}\tHEAD\n`;
  assert.equal(await resolveWith("trunk"), "trunk");
  assert.equal(await resolveWith(), "main");
  advertised = `ref: refs/heads/release/1.x\tHEAD\n`;
  assert.equal(await resolveWith("trunk"), "release/1.x");
  advertised = `ref: refs/heads/bad..name\tHEAD\n`;
  await assert.rejects(resolveWith(), /invalid default branch/);
  runtime.run = async () => ({
    code: 128,
    stdout: "",
    stderr: "fatal: could not read token from remote",
  });
  await assert.rejects(resolveWith(), /could not read \[redacted\]/);
});

test("main integration preserves unresolved conflicts until an explicit scoped resolution and records both parents", async () => {
  const f = await fixture();
  try {
    writeFileSync(
      resolve(f.runtime.repo("session"), "code.txt"),
      "session change\n",
    );
    const ours = await f.runtime.checkpoint("session", "Feature");
    const theirs = await f.upstream("code.txt", "upstream change\n");
    const integration = await integrateMain(f.runtime, f.target, src(f));
    assert.deepEqual(integration.conflicts, ["code.txt"]);
    assert.equal(integration.mainRevision, theirs);
    assert.equal(await f.runtime.revision("session"), undefined);
    const paused = await f.runtime.checkpoint(
      "session",
      "Agent needs a decision",
    );
    assert.equal(paused.revision, ours.revision);
    assert.deepEqual(await f.runtime.mergeConflicts("session"), ["code.txt"]);
    await assert.rejects(
      f.runtime.resolveMergeConflicts("session", ["code.txt"]),
      /markers remain/,
    );
    await assert.rejects(
      f.runtime.resolveMergeConflicts("session", [".git/config"]),
      /unresolved conflict paths/,
    );
    writeFileSync(
      resolve(f.runtime.repo("session"), "code.txt"),
      "<".repeat(32) +
        " HEAD\nours\n" +
        "=".repeat(32) +
        "\ntheirs\n" +
        ">".repeat(32) +
        " main\n",
    );
    await assert.rejects(
      f.runtime.resolveMergeConflicts("session", ["code.txt"]),
      /markers remain/,
    );
    writeFileSync(
      resolve(f.runtime.repo("session"), "code.txt"),
      "both intended changes\n",
    );
    // Merely editing a file must not silently resolve/stage the merge.
    assert.equal(
      (await f.runtime.checkpoint("session", "Still pending")).revision,
      ours.revision,
    );
    await f.runtime.resolveMergeConflicts("session", ["code.txt"]);
    // Main moved on while the merge waited; the merged commit is still on it.
    const later = await f.upstream("later.txt", "later\n");
    await syncMain(f.runtime, "session", src(f)!, "main", later);
    // Until it commits, the base is the one the session's code was built on.
    assert.notEqual(f.runtime.state("session")!.baseRevision, theirs);
    const merged = await f.runtime.checkpoint("session", "Resolve conflict");
    assert.equal(await f.runtime.mergeHead("session"), undefined);
    assert.equal(merged.baseRevision, theirs);
    assert.equal(f.runtime.state("session")!.baseRevision, theirs);
    assert.deepEqual(
      (
        await f.runtime.git("session", [
          "show",
          "-s",
          "--format=%P",
          merged.revision,
        ])
      ).split(" "),
      [ours.revision, theirs],
    );
    assert.equal(await f.runtime.revision("session"), merged.revision);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("main is fetched with credentials only through trusted config, never the session's Git config", async () => {
  const f = await fixture();
  try {
    const decoy = resolve(f.root, "decoy.git");
    await f.git(["clone", "--bare", f.remote, decoy]);
    const theirs = await f.upstream("code.txt", "upstream\n");
    const config = resolve(f.runtime.directory("session"), "git", "config");
    // A rewritten remote here would otherwise receive the delivery token.
    writeFileSync(
      config,
      readFileSync(config, "utf8") +
        `[url "${pathToFileURL(decoy).href}"]\n insteadOf = ${f.target.project.sources[0].remote}\n`,
    );
    const integration = await integrateMain(f.runtime, f.target, src(f));
    assert.equal(integration.mainRevision, theirs);
    assert.equal(
      await f.runtime.git("session", [
        "rev-parse",
        "refs/remotes/workbench/main",
      ]),
      theirs,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("trusted direct publication pushes one reviewed squash commit and reconciles lost responses without another push", async () => {
  const f = await fixture();
  try {
    writeFileSync(
      resolve(f.runtime.repo("session"), "feature.txt"),
      "feature\n",
    );
    await f.runtime.checkpoint("session", "Feature");
    const integration = await integrateMain(f.runtime, f.target, src(f));
    const candidate = await f.runtime.checkpoint("session", "Integration");
    const ready: DeliveryTarget = {
      ...f.target,
      session: { ...f.target.session, writer: "delivery" as const },
      delivery: {
        ...f.target.delivery,
        status: "ready" as const,
        mainRevision: integration.mainRevision,
        reviewedRevision: candidate.revision,
      },
      commit: { subject: "Add the feature", body: "Adds feature.txt." },
    };
    const recorded: Squash[] = [];
    const record = async (squash: Squash) => recorded.push(squash);
    let pushes = 0;
    const runner = f.runtime.run;
    f.runtime.run = async (executable, args, options) => {
      if (args.includes("push")) {
        pushes++;
        assert.ok(!args.some((a) => a.startsWith("--force")));
        // The commit is recorded before it is pushed.
        assert.equal(recorded.length, 1);
        assert.ok(args.includes(`${recorded[0].revision}:refs/heads/main`));
        assert.equal(options?.env?.DELIVERY_TOKEN, "fixture");
      }
      return runner(executable, args, options);
    };
    await assert.rejects(
      publishMain(f.runtime, f.target, src(f), record),
      /reviewed/,
    );
    const result = await publishMain(f.runtime, ready, src(f), record);
    assert.equal(result.status, "merged");
    const squash = recorded[0];
    assert.equal(
      result.status === "merged" && result.revision,
      squash.revision,
    );
    assert.ok(
      result.status === "merged" &&
        result.commitUrl.endsWith(
          `/compare/${integration.mainRevision}...${squash.revision}`,
        ),
    );
    // Main gains exactly one commit: the reviewed files on the integrated main.
    assert.equal(
      await f.git(["--git-dir", f.remote, "rev-parse", "main"]),
      squash.revision,
    );
    assert.equal(
      await f.git(["--git-dir", f.remote, "rev-parse", "main^"]),
      integration.mainRevision,
    );
    assert.equal(
      await f.git(["--git-dir", f.remote, "rev-parse", "main^{tree}"]),
      await f.runtime.git("session", [
        "rev-parse",
        `${candidate.revision}^{tree}`,
      ]),
    );
    assert.equal(
      await f.git([
        "--git-dir",
        f.remote,
        "log",
        "-1",
        "--format=%s%n%n%b",
        "main",
      ]),
      "Add the feature\n\nAdds feature.txt.",
    );
    // The session continues from the merged commit and keeps its history.
    assert.equal(
      await f.runtime.git("session", ["rev-parse", "HEAD"]),
      squash.revision,
    );
    assert.equal(f.runtime.state("session")!.baseRevision, squash.revision);
    assert.equal(
      await f.runtime.git("session", [
        "rev-parse",
        `refs/workbench/delivered/${ready.delivery.id}`,
      ]),
      candidate.revision,
    );
    // A retry after a lost response recognizes the push.
    const retried = await publishMain(
      f.runtime,
      { ...ready, delivery: { ...ready.delivery, squash } },
      src(f),
      record,
    );
    assert.equal(retried.status, "merged");
    assert.equal(
      retried.status === "merged" && retried.revision,
      squash.revision,
    );
    assert.equal(pushes, 1);
    assert.ok(
      !readFileSync(
        resolve(f.runtime.directory("session"), "git", "config"),
        "utf8",
      ).includes("fixture"),
    );
    writeFileSync(
      resolve(f.runtime.repo("session"), "feature.txt"),
      "late edit\n",
    );
    await assert.rejects(
      publishMain(
        f.runtime,
        { ...ready, delivery: { ...ready.delivery, squash } },
        src(f),
        record,
      ),
      /changed after independent review/,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("the session's diff leaves out the main an integration merged, and shows the delivered change once merged", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const files = async (delivered?: { from: string; to: string }) => {
      const diff = await f.runtime.diff("session", delivered);
      return {
        merged: diff.merged,
        files: [...diff.content.matchAll(/^diff --git a\/(\S+)/gm)].map(
          (m) => m[1],
        ),
      };
    };
    writeFileSync(resolve(repo, "feature.txt"), "feature\n");
    const before = await f.runtime.checkpoint("session", "Feature");
    const theirs = await f.upstream("other.txt", "upstream\n");
    const integration = await integrateMain(f.runtime, f.target, src(f));
    // Whichever Git step fails, reading the history or committing, keeps the
    // merge pending; the next checkpoint completes it on the new base.
    const runner = f.runtime.run;
    for (const step of ["for-each-ref", "rev-list", "commit"]) {
      let failed = 0;
      f.runtime.run = async (executable, args, options) => {
        if (!args.includes(step)) return runner(executable, args, options);
        failed++;
        return { code: 128, stdout: "", stderr: "interrupted" };
      };
      await assert.rejects(
        f.runtime.checkpoint("session", "Integration"),
        /interrupted/,
        step,
      );
      f.runtime.run = runner;
      assert.equal(failed, 1, step);
      assert.equal(await f.runtime.mergeHead("session"), theirs, step);
    }
    const candidate = await f.runtime.checkpoint("session", "Integration");
    assert.equal(candidate.baseRevision, theirs);
    assert.deepEqual(await files(), {
      merged: undefined,
      files: ["feature.txt"],
    });
    // Restoring either checkpoint brings its own base back.
    await f.runtime.restore("session", before.revision, before.baseRevision);
    assert.deepEqual((await files()).files, ["feature.txt"]);
    await f.runtime.restore(
      "session",
      candidate.revision,
      candidate.baseRevision,
    );
    assert.deepEqual((await files()).files, ["feature.txt"]);
    const recorded: Squash[] = [];
    await publishMain(
      f.runtime,
      {
        ...f.target,
        session: { ...f.target.session, writer: "delivery" as const },
        delivery: {
          ...f.target.delivery,
          status: "ready" as const,
          mainRevision: integration.mainRevision,
          reviewedRevision: candidate.revision,
        },
      },
      src(f),
      async (squash) => recorded.push(squash),
    );
    const [squash] = recorded;
    const delivered = { from: squash.mainRevision, to: squash.revision };
    assert.deepEqual(await files(), { merged: undefined, files: [] });
    assert.deepEqual(await files(delivered), {
      merged: squash.revision,
      files: ["feature.txt"],
    });
    // Main moving on under the session leaves its delivered change on show.
    const next = await f.runtime.git("session", [
      "commit-tree",
      `${squash.revision}^{tree}`,
      "-p",
      squash.revision,
      "-m",
      "Later main",
    ]);
    await f.runtime.restore("session", next, next);
    assert.equal((await files(delivered)).merged, squash.revision);
    // A checkpoint from before the merge doesn't hold it: nothing to show.
    const start = before.baseRevision!;
    await f.runtime.restore("session", start, start);
    assert.deepEqual(await files(delivered), { merged: undefined, files: [] });
    await f.runtime.restore("session", squash.revision, squash.revision);
    // A delivered range that can't be read leaves the live result.
    assert.deepEqual(await files({ ...delivered, from: "0".repeat(40) }), {
      merged: undefined,
      files: [],
    });
    // New work takes over, tracked or not.
    writeFileSync(resolve(repo, "notes.txt"), "notes\n");
    const untracked = await f.runtime.diff("session", delivered);
    assert.equal(untracked.content, "New file: notes.txt");
    assert.equal(untracked.merged, undefined);
    writeFileSync(resolve(repo, "code.txt"), "changed\n");
    assert.deepEqual(await files(delivered), {
      merged: undefined,
      files: ["code.txt"],
    });
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("merging a branch that isn't on main keeps its changes in the session's diff", async () => {
  const f = await fixture();
  try {
    const base = f.runtime.state("session")!.baseRevision;
    await f.upstream("other.txt", "upstream\n");
    await f.git(["checkout", "-b", "side", base!]);
    writeFileSync(resolve(f.source, "side.txt"), "side\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "Side"]);
    writeFileSync(
      resolve(f.runtime.repo("session"), "feature.txt"),
      "feature\n",
    );
    await f.runtime.checkpoint("session", "Feature");
    await syncMain(f.runtime, "session", src(f)!, "main");
    await f.runtime.git("session", ["fetch", f.source, "side"]);
    await f.runtime.git("session", [
      "merge",
      "--no-ff",
      "--no-commit",
      "FETCH_HEAD",
    ]);
    const merged = await f.runtime.checkpoint("session", "Side");
    assert.equal(merged.baseRevision, base);
    const { content } = await f.runtime.diff("session");
    assert.match(content, /side\.txt/);
    assert.match(content, /feature\.txt/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a merge retried after its commit was recorded but not pushed recreates the identical commit", async () => {
  const f = await fixture();
  try {
    writeFileSync(
      resolve(f.runtime.repo("session"), "feature.txt"),
      "feature\n",
    );
    await f.runtime.checkpoint("session", "Feature");
    const integration = await integrateMain(f.runtime, f.target, src(f));
    const candidate = await f.runtime.checkpoint("session", "Integration");
    const ready: DeliveryTarget = {
      ...f.target,
      session: { ...f.target.session, writer: "delivery" as const },
      delivery: {
        ...f.target.delivery,
        status: "ready" as const,
        mainRevision: integration.mainRevision,
        reviewedRevision: candidate.revision,
      },
      commit: { subject: "Add the feature", body: "" },
    };
    const recorded: Squash[] = [];
    const runner = f.runtime.run;
    let failPush = true;
    f.runtime.run = async (executable, args, options) => {
      if (args.includes("push") && failPush)
        return { code: 1, stdout: "", stderr: "network unreachable" };
      return runner(executable, args, options);
    };
    await assert.rejects(
      publishMain(f.runtime, ready, src(f), async (s) => recorded.push(s)),
      /network unreachable/,
    );
    failPush = false;
    // Even if the session's summary changed meanwhile, the recorded commit is reused.
    const result = await publishMain(
      f.runtime,
      {
        ...ready,
        delivery: { ...ready.delivery, squash: recorded[0] },
        commit: { subject: "Something else", body: "Changed" },
      },
      src(f),
      async (s) => recorded.push(s),
    );
    assert.equal(result.status, "merged");
    assert.equal(recorded[1].revision, recorded[0].revision);
    assert.equal(
      await f.git(["--git-dir", f.remote, "rev-parse", "main"]),
      recorded[0].revision,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("main advancing before or during a push returns to integration and never overwrites upstream", async () => {
  for (const race of [false, true]) {
    const f = await fixture();
    try {
      writeFileSync(
        resolve(f.runtime.repo("session"), "feature.txt"),
        "feature\n",
      );
      await f.runtime.checkpoint("session", "Feature");
      const integration = await integrateMain(f.runtime, f.target, src(f));
      const candidate = await f.runtime.checkpoint("session", "Integration");
      const ready = {
        ...f.target,
        session: { ...f.target.session, writer: "delivery" as const },
        delivery: {
          ...f.target.delivery,
          status: "ready" as const,
          mainRevision: integration.mainRevision,
          reviewedRevision: candidate.revision,
        },
      };
      let latest: string;
      const runner = f.runtime.run;
      if (race)
        f.runtime.run = async (exe, args, opts) => {
          if (args.includes("push"))
            latest = await f.upstream("upstream.txt", "concurrent change\n");
          return runner(exe, args, opts);
        };
      else latest = await f.upstream("upstream.txt", "concurrent change\n");
      const result = await publishMain(
        f.runtime,
        ready,
        src(f),
        async () => {},
      );
      assert.equal(result.status, "integrating");
      assert.equal(
        await f.git(["--git-dir", f.remote, "rev-parse", "main"]),
        latest!,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});
