import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdtempDisposableSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Runtime } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import {
  integrateMain,
  publishMain,
  resolveBaseBranch,
  reusableMainReview,
  syncMain,
} from "../server/main-delivery.ts";
import { fixedAccess, gitTransport, symrefBranch } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import { fakeDocker } from "./runtime-fixture.ts";
import { startTurn, type TurnDeps } from "../server/turn.ts";
import { Domain, inferIntent } from "../server/domain.ts";
import { contextFor, promptFor } from "../server/turn-context.ts";
import { Store, entity } from "../server/store.ts";
import { defaultDefinition, type Artifact, type Job } from "../shared/types.ts";
import type { DeliveryTarget } from "../server/protocol.ts";
import type { Squash } from "../server/main-delivery.ts";
import { configured, model, rated } from "./fixtures.ts";

// The fixture session's repository, with the token Git sees.
/** A verdict saved when a pre-existing P0 still blocked delivery. */
const historicalFailure = {
  passed: false,
  findings: ["F1 (P0, pre-existing): server/x.ts:1: old leak"],
  items: [
    {
      id: "F1",
      severity: "P0" as const,
      introduced: false,
      text: "server/x.ts:1: old leak",
    },
  ],
};
const src = (f: { runtime: Runtime; target: DeliveryTarget }) =>
  sourceFor(f.runtime, f.target.project, f.target.session.sourceId, "fixture");
async function fixture(
  branch = "main",
  run?: ConstructorParameters<typeof Runtime>[1],
) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-main-"));
  const source = resolve(root, "source"),
    remote = resolve(root, "remote.git");
  mkdirSync(source);
  const git = async (args: string[], cwd = source) => {
    const result = await command(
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
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  await git(["init", "-b", branch]);
  writeFileSync(resolve(source, "code.txt"), "base\n");
  await git(["add", "."]);
  await git(["commit", "-m", "Initial"]);
  await git(["clone", "--bare", source, remote]);
  const project = {
    ...entity("project"),
    ownerId: "owner",
    name: "Test",
    instructions: "",
    documents: [],
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source" as const,
        remote: pathToFileURL(remote).href,
      },
    ],
    definition: { ...defaultDefinition(), ports: [] },
    lastInteractionAt: new Date().toISOString(),
  };
  const runtime = new Runtime(
    { root, repositoryRoot: root, image: "unused" },
    run,
  );
  const base = await runtime.initialize("session", sourceFor(runtime, project));
  runtime.save("session", {
    definition: project.definition,
    baseRevision: base,
    revision: base,
    branch: "workbench/session",
    services: [],
    generation: 0,
    status: "ready",
  });
  const target: DeliveryTarget = {
    project,
    session: {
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
    },
    environment: {
      ...entity("session"),
      projectId: "project",
      sessionId: "session",
      ...runtime.state("session")!,
      lastUsedAt: new Date().toISOString(),
    },
    delivery: {
      ...entity("delivery"),
      projectId: "project",
      sessionId: "session",
      requestedBy: "owner",
      mode: "merge_main",
      status: "integrating",
      findings: [],
      repairs: 0,
      maxRepairs: 1,
    },
  };
  const upstream = async (file: string, content: string) => {
    writeFileSync(resolve(source, file), content);
    await git(["add", "."]);
    await git(["commit", "-m", "Upstream"]);
    await git(["push", remote, branch]);
    return git(["rev-parse", "HEAD"]);
  };
  const upstreamFiles = async (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files))
      writeFileSync(resolve(source, file), content, "latin1");
    await git(["add", "."]);
    await git(["commit", "--allow-empty", "-m", "Upstream"]);
    await git(["push", remote, branch]);
    return git(["rev-parse", "HEAD"]);
  };
  return {
    root,
    source,
    remote,
    runtime,
    target,
    git,
    upstream,
    upstreamFiles,
  };
}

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

test("review reuse follows code contents, needs the main it judged, and rejects a newer failing verdict", async () => {
  const f = await fixture();
  try {
    const main = f.runtime.state("session")!.baseRevision;
    writeFileSync(
      resolve(f.runtime.repo("session"), "feature.txt"),
      "reviewed feature\n",
    );
    const before = await f.runtime.checkpoint("session", "Feature");
    const artifact = {
      ...entity("review"),
      projectId: "project",
      sessionId: "session",
      executionId: "review-execution",
      kind: "review",
      name: "Independent review",
      content: JSON.stringify({ passed: true, findings: [], items: [] }),
      mime: "application/json",
      revision: before.revision,
      baseRevision: main,
      version: 1,
    } as Artifact;
    const reuse = (artifacts: Artifact[], revision: string, at = main) =>
      reusableMainReview(f.runtime, "session", artifacts, revision, at);
    assert.deepEqual(await reuse([artifact], before.revision), {
      id: "review",
      carried: false,
    });
    // A review that doesn't record its base, or judged another, is not reused.
    const { baseRevision: _, ...unrecorded } = artifact;
    assert.equal(
      await reuse([unrecorded as Artifact], before.revision),
      undefined,
    );
    assert.equal(
      await reuse([artifact], before.revision, "f".repeat(40)),
      undefined,
    );
    writeFileSync(
      resolve(f.runtime.repo("session"), "feature.txt"),
      "unreviewed change\n",
    );
    const changed = await f.runtime.checkpoint("session", "Change");
    assert.equal(await reuse([artifact], changed.revision), undefined);
    assert.equal(
      await reuse(
        [
          artifact,
          {
            ...artifact,
            content: JSON.stringify({ passed: false, findings: ["Defect"] }),
          },
        ],
        before.revision,
      ),
      undefined,
    );
    // Saved before only introduced items blocked: it failed on a pre-existing
    // P0, and stays a failure, though today's bar would pass its items.
    assert.equal(
      await reuse(
        [{ ...artifact, content: JSON.stringify(historicalFailure) }],
        before.revision,
      ),
      undefined,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/** A session whose feature passed its review on the main it started from. */
async function reviewedFeature(
  before: Record<string, string>,
  feature: Record<string, string>,
  run?: ConstructorParameters<typeof Runtime>[1],
) {
  const f = await fixture("main", run);
  const repo = f.runtime.repo("session");
  const start = await f.upstreamFiles(before);
  await integrateMain(f.runtime, f.target, src(f));
  await f.runtime.checkpoint("session", "Start");
  for (const [path, content] of Object.entries(feature))
    writeFileSync(resolve(repo, path), content, "latin1");
  const { revision } = await f.runtime.checkpoint("session", "Feature");
  const review = {
    ...entity("review"),
    executionId: "review-execution",
    kind: "review",
    content: JSON.stringify({ passed: true, findings: [], items: [] }),
    revision,
    baseRevision: start,
  } as Artifact;
  /** Integrates main as it is now, and asks whether the review still covers it. */
  const integrate = async () => {
    const { conflicts, mainRevision } = await integrateMain(
      f.runtime,
      f.target,
      src(f),
    );
    if (conflicts.length) return "conflict";
    const merged = await f.runtime.checkpoint("session", "Integrate main");
    return reusableMainReview(
      f.runtime,
      "session",
      [review],
      merged.revision,
      mainRevision,
    );
  };
  return { ...f, repo, review, integrate };
}
const lines = (edits: Record<number, string> = {}, top = "") =>
  top +
  Array.from({ length: 60 }, (_, i) => `${edits[i + 1] ?? i + 1}\n`).join("");

test("a review is carried onto a newer main only when the merged change is the one it judged", async () => {
  const before = { "f.txt": lines(), bin: "a\0b", "latin.txt": "caf\xe9\n" };
  const feature = {
    "f.txt": lines({ 30: "thirty" }),
    bin: "a\0c",
    "new.txt": "new\n",
  };
  const carried = { id: "review", carried: true };
  const cases: [string, Record<string, string>, unknown][] = [
    ["another file", { "z.txt": "z\n" }, carried],
    ["lines above it", { "f.txt": lines({}, "top\n") }, carried],
    ["the same file, 5 lines away", { "f.txt": lines({ 35: "x" }) }, carried],
    ["its context", { "f.txt": lines({ 33: "x" }) }, undefined],
    ["whitespace in its context", { "f.txt": lines({ 32: "32 " }) }, undefined],
    ["the same line", { "f.txt": lines({ 30: "x" }) }, "conflict"],
    ["the same binary file", { bin: "a\0d" }, "conflict"],
  ];
  for (const [label, main, expected] of cases) {
    const f = await reviewedFeature(before, feature);
    try {
      await f.upstreamFiles(main);
      assert.deepEqual(await f.integrate(), expected, label);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

/** Runs the worker's integration step, refusing to start its agent if asked. */
async function integrationStep(
  f: Awaited<ReturnType<typeof reviewedFeature>>,
  refuseAgent = false,
) {
  const login = resolve(f.root, "auth.json");
  writeFileSync(
    login,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "fixture", refresh_token: "fixture" },
    }),
  );
  const calls: { name: string; body: any }[] = [];
  const job = {
    ...f.target,
    execution: {
      id: "integration",
      kind: "integration",
      harness: "codex",
      model: "fixture",
      editable: true,
      leaseToken: "lease",
      createdAt: new Date().toISOString(),
      attempt: 1,
    },
    artifacts: [f.review],
    messages: [],
  } as unknown as Job;
  await startTurn(
    {
      config: { ...f.runtime.config, codexAuthFile: login },
      runtime: f.runtime,
      app: async (name: string, body: any) => {
        calls.push({ name, body });
        if (
          refuseAgent &&
          name === "context" &&
          calls.filter((c) => c.name === "context").length === 2
        )
          throw new Error("Refused");
        return name === "context" ? { ...f.target, diagnostics: {} } : {};
      },
      agentPath: async () => [],
      stopping: () => false,
      publishPreview: async () => {},
      refreshQuota: () => undefined,
      access: async () => ({ token: "fixture" }),
    } as unknown as TurnDeps,
    job,
    new Map(),
  ).promise;
  return { calls, done: calls.find((c) => c.name === "complete")!.body };
}

test("the worker's integration step reports a kept review without running an agent", async () => {
  const docker = fakeDocker();
  const f = await reviewedFeature(
    { "f.txt": lines() },
    { "f.txt": lines({ 30: "thirty" }) },
    docker.run,
  );
  try {
    for (const [main, kept] of [
      [{ "z.txt": "z\n" }, true],
      [{ "f.txt": lines({ 32: "x" }) }, false],
    ] as const) {
      const mainRevision = await f.upstreamFiles(main);
      const { done } = await integrationStep(f);
      assert.equal(done.status, "succeeded", done.error);
      assert.equal(done.mainRevision, mainRevision);
      assert.equal(done.reusedReviewId, kept ? "review" : undefined);
      assert.equal(done.reviewCarried, kept || undefined);
    }
    assert.ok(!docker.calls.some((c) => c.includes("workbench.role=agent")));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("an integration saves that its agent starts before it starts one", async () => {
  const f = await reviewedFeature(
    { "g.txt": "g\n" },
    { "g.txt": "session\n" },
    fakeDocker().run,
  );
  try {
    await f.upstreamFiles({ "g.txt": "main\n" });
    // The worker asks once for the agent's context, and again right before it
    // starts the agent, which is refused here.
    const { calls } = await integrationStep(f, true);
    const [, starting] = calls.flatMap((c, i) =>
      c.name === "context" ? [i] : [],
    );
    assert.ok(starting, "the agent was about to start");
    assert.ok(
      calls
        .slice(0, starting)
        .some((c) => c.name === "turn" && c.body.turn.context),
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a review is carried only onto the files Git merges by itself", async () => {
  // Five equal blocks: the same edit in another one is the same diff.
  const block = Array.from({ length: 12 }, (_, i) => `${i}\n`).join("");
  const edited = (at: number) =>
    Array.from({ length: 5 }, (_, i) =>
      i === at ? block.replace("6\n", "six\n") : block,
    ).join("");
  const f = await reviewedFeature(
    { "f.txt": block.repeat(5) },
    { "f.txt": edited(1) },
  );
  try {
    const mainRevision = await f.upstreamFiles({ "z.txt": "z\n" });
    assert.deepEqual(await f.integrate(), { id: "review", carried: true });
    writeFileSync(resolve(f.repo, "f.txt"), edited(3));
    const { revision } = await f.runtime.checkpoint("session", "Moved");
    assert.equal(
      await f.runtime.change("session", mainRevision, revision),
      await f.runtime.change(
        "session",
        f.review.baseRevision!,
        f.review.revision!,
      ),
    );
    assert.equal(
      await reusableMainReview(
        f.runtime,
        "session",
        [f.review],
        revision,
        mainRevision,
      ),
      undefined,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("changes that differ only after a carriage return inside a line are different", async () => {
  const f = await reviewedFeature({}, { "cr.txt": "start\n" });
  try {
    const base = f.review.baseRevision!;
    for (const header of ["index ", "@@ "]) {
      const seen = new Set<string>();
      for (const word of ["first", "second"]) {
        writeFileSync(resolve(f.repo, "cr.txt"), `prefix\r${header}${word}\n`);
        const { revision } = await f.runtime.checkpoint("session", word);
        seen.add(await f.runtime.change("session", base, revision));
      }
      assert.equal(seen.size, 2, header);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a review is carried over several mains, always compared with the code it judged", async () => {
  const f = await reviewedFeature(
    { "f.txt": lines() },
    { "f.txt": lines({ 30: "thirty" }) },
  );
  try {
    for (const n of [1, 2, 3]) {
      await f.upstreamFiles({ [`${n}.txt`]: "x\n" });
      assert.deepEqual(await f.integrate(), { id: "review", carried: true });
    }
    // The session's own later work is another change, down to a file's mode
    // or a byte that isn't valid text.
    for (const change of [
      () => writeFileSync(resolve(f.repo, "5.txt"), "caf\xe9\n", "latin1"),
      () => {
        rmSync(resolve(f.repo, "5.txt"));
        chmodSync(resolve(f.repo, "f.txt"), 0o755);
      },
    ]) {
      change();
      const { revision } = await f.runtime.checkpoint("session", "More");
      assert.equal(
        await reusableMainReview(
          f.runtime,
          "session",
          [f.review],
          revision,
          f.runtime.state("session")!.baseRevision,
        ),
        undefined,
      );
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a change larger than a command's captured output is compared whole", async () => {
  // Equal in its last megabyte, different before it.
  const tail = "x".repeat(79).concat("\n").repeat(20_000);
  const f = await reviewedFeature({}, { "big.txt": `one\n${tail}` });
  try {
    await f.upstreamFiles({ "z.txt": "z\n" });
    assert.deepEqual(await f.integrate(), { id: "review", carried: true });
    writeFileSync(resolve(f.repo, "big.txt"), `two\n${tail}`);
    const { revision } = await f.runtime.checkpoint("session", "Other");
    const main = f.runtime.state("session")!.baseRevision;
    assert.equal(
      await reusableMainReview(
        f.runtime,
        "session",
        [f.review],
        revision,
        main,
      ),
      undefined,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a review is not carried onto a rewritten main", async () => {
  const f = await reviewedFeature({}, { "feature.txt": "feature\n" });
  try {
    // The same files and change, on a main that no longer holds the old one.
    const git = (args: string[]) => f.runtime.git("session", args);
    const root = await git([
      "commit-tree",
      `${f.review.baseRevision}^{tree}`,
      "-m",
      "Rewritten",
    ]);
    assert.equal(
      await reusableMainReview(
        f.runtime,
        "session",
        [f.review],
        f.review.revision!,
        root,
      ),
      undefined,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a review of an older main never covers the same files on a newer one, which undo what main brought", async () => {
  for (const discard of [false, true]) {
    const f = await fixture();
    try {
      const main = f.runtime.state("session")!.baseRevision;
      writeFileSync(
        resolve(f.runtime.repo("session"), "feature.txt"),
        "reviewed feature\n",
      );
      const reviewed = await f.runtime.checkpoint("session", "Feature");
      const artifact = {
        ...entity("review"),
        projectId: "project",
        sessionId: "session",
        executionId: "review-execution",
        kind: "review",
        name: "Independent review",
        content: JSON.stringify({ passed: true, findings: [], items: [] }),
        mime: "application/json",
        revision: reviewed.revision,
        baseRevision: main,
        version: 1,
      } as Artifact;
      // Equivalent upstream code, or new upstream behavior the candidate
      // discards after the session adopted the newer main as its base.
      await f.upstream(
        discard ? "code.txt" : "feature.txt",
        discard ? "new upstream behavior\n" : "reviewed feature\n",
      );
      const integration = await integrateMain(f.runtime, f.target, src(f));
      await f.runtime.checkpoint("session", "Integration");
      if (discard)
        writeFileSync(resolve(f.runtime.repo("session"), "code.txt"), "base\n");
      const candidate = await f.runtime.checkpoint("session", "Candidate");
      assert.equal(
        await f.runtime.git("session", [
          "rev-parse",
          `${candidate.revision}^{tree}`,
        ]),
        await f.runtime.git("session", [
          "rev-parse",
          `${reviewed.revision}^{tree}`,
        ]),
      );
      assert.notEqual(integration.mainRevision, main);
      assert.equal(
        await reusableMainReview(
          f.runtime,
          "session",
          [artifact],
          candidate.revision,
          integration.mainRevision,
        ),
        undefined,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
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

function domainFixture() {
  const store = new Store(),
    domain = new Domain(store);
  configured(store);
  const project = domain.createProject("owner", "Project");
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
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Discuss",
    requestId: "initial",
    model: model(),
  });
  const finish = (job: Job, result: object = {}) =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  finish(domain.claim()!);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  return { store, domain, project, session, finish };
}

test("merge requests are explicit, scoped, idempotent and respect writer and read-only boundaries", () => {
  const f = domainFixture();
  try {
    assert.equal(
      inferIntent("Merge these changes into main and push to GitHub"),
      "merge",
    );
    assert.equal(inferIntent("How should we merge into main?"), "discuss");
    assert.equal(inferIntent("Merge this into master"), "merge");
    assert.equal(inferIntent("please merge to the default branch"), "merge");
    assert.equal(inferIntent("How should we merge into master?"), "discuss");
    assert.throws(
      () => f.domain.requestMerge(f.session.id, "other-owner", "merge"),
      /not found/i,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      readOnly: true,
    });
    assert.throws(
      () => f.domain.requestMerge(f.session.id, "owner", "merge"),
      /read-only/,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      readOnly: false,
      writer: "owner",
    });
    assert.throws(
      () => f.domain.requestMerge(f.session.id, "owner", "merge"),
      /Release control/,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      writer: null,
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    assert.equal(
      f.domain.requestMerge(f.session.id, "owner", "merge").id,
      d.id,
    );
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    assert.equal(integration.execution.editable, true);
    assert.equal(integration.delivery?.mode, "merge_main");
    assert.equal(integration.session.writer, "agent");
    f.finish(integration, { mainRevision: "c".repeat(40), conflictPaths: [] });
    const review = f.domain.claim()!;
    assert.equal(review.execution.kind, "review");
    assert.equal(review.execution.editable, false);
    f.finish(review, rated({ L1: "Fix a regression" }));
    const repair = f.domain.claim()!;
    assert.equal(repair.execution.kind, "repair");
    f.finish(repair, { revision: "b".repeat(40) });
    const verify = f.domain.claim()!;
    f.finish(verify, {
      revision: "b".repeat(40),
      // The re-review accounts for the blocker the first review left.
      review: {
        passed: true,
        findings: [],
        items: [],
        prior: [{ id: "L1", status: "fixed" }],
      },
    });
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    assert.equal(
      f.store.require("deliveries", d.id).reviewedRevision,
      "b".repeat(40),
    );
    assert.equal(f.store.require("deliveries", d.id).prNumber, undefined);
  } finally {
    f.store.close();
  }
});

test("owner questions suspend publication and a Build reply resumes the same requested merge", () => {
  const f = domainFixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    const integration = f.domain.claim()!;
    f.finish(integration, {
      question: true,
      output: "Which behavior should the conflict preserve?",
      mainRevision: "c".repeat(40),
      conflictPaths: ["code.ts"],
    });
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("deliveries", d.id).status, "awaiting_input");
    assert.equal(f.store.require("sessions", f.session.id).status, "question");
    f.domain.message(f.session.id, "owner", {
      content: "Explain the options",
      mode: "plan",
      requestId: "plan",
      attachments: [],
    });
    const explain = f.domain.claim()!;
    assert.equal(explain.execution.editable, false);
    assert.equal(explain.execution.deliveryId, undefined);
    f.finish(explain);
    assert.equal(f.store.require("deliveries", d.id).status, "awaiting_input");
    f.domain.message(f.session.id, "owner", {
      content: "Keep both behaviors",
      mode: "build",
      requestId: "answer",
      attachments: [],
    });
    const answer = f.domain.claim()!;
    assert.equal(answer.execution.deliveryId, d.id);
    assert.equal(answer.execution.kind, "integration");
    assert.equal(answer.execution.integrationReply, true);
    f.finish(answer, { mainRevision: "c".repeat(40), conflictPaths: [] });
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a review saved as failing under an earlier bar is not reused, and the merge is reviewed again", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    // The review, its one repair and the verifying review all finish.
    for (let job; (job = f.domain.claim());)
      f.finish(
        job,
        job.execution.kind === "review" ? { review: historicalFailure } : {},
      );
    // Today's bar settles a completed verdict again, so the review is
    // stored as it was saved before the bar changed, for the main judged.
    const artifact = f.store.put("artifacts", {
      ...f.store
        .recent("artifacts", f.session.id, 100)
        .find((a) => a.kind === "review")!,
      content: JSON.stringify(historicalFailure),
      baseRevision: "c".repeat(40),
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    assert.notEqual(f.store.require("deliveries", d.id).status, "ready");
    assert.notEqual(f.store.require("deliveries", d.id).reviewReused, true);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a reusable independent review completes integration without another model review and stale main reintegrates", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    f.finish(f.domain.claim()!, {
      review: {
        passed: true,
        findings: [],
        items: [],
        validation: ["Tests passed"],
      },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .find((a) => a.kind === "review")!;
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("deliveries", d.id).reviewReused, true);
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    f.domain.reintegrateMain(d.id, "d".repeat(40));
    assert.equal(
      f.store.require("deliveries", d.id).reviewedRevision,
      undefined,
    );
    assert.equal(f.domain.claim()!.execution.kind, "integration");
  } finally {
    f.store.close();
  }
});

/** The worker stops heartbeating a running step, and the next claim or worker status recovers it. */
function expireLease(f: ReturnType<typeof domainFixture>, job: Job) {
  f.store.put("executions", {
    ...f.store.require("executions", job.execution.id),
    leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
  });
  f.store.transaction(() => f.domain.recover());
}

/** Runs a merge to main until its repair step is running. */
function mergeUntilRepair(f: ReturnType<typeof domainFixture>) {
  const d = f.domain.requestMerge(f.session.id, "owner", "merge");
  f.finish(f.domain.claim()!, {
    mainRevision: "c".repeat(40),
    conflictPaths: [],
  });
  f.finish(f.domain.claim()!, rated({ L1: "Fix a regression" }));
  const repair = f.domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  assert.equal(f.store.require("deliveries", d.id).status, "repairing");
  return { d, repair };
}

test("a repair interrupted by a lease expiry blocks the merge recoverably, and Resume continues it after later turns", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    expireLease(f, repair);
    const repairState = f.store.require("executions", repair.execution.id);
    assert.equal(repairState.status, "paused");
    const blocked = f.store.require("deliveries", d.id);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.error!, /repair step was interrupted/);
    assert.match(blocked.error!, /Worker lease expired/);
    assert.match(blocked.error!, /Resume/);
    assert.equal(f.store.require("sessions", f.session.id).status, "paused");
    assert.throws(() => f.finish(repair), /lease is no longer valid/);

    // The owner's "continue" runs as an ordinary turn that knows the merge is still pending.
    f.domain.message(f.session.id, "owner", {
      content: "continue",
      mode: "build",
      requestId: "continue",
      attachments: [],
    });
    const turn = f.domain.claim()!;
    assert.equal(turn.execution.kind, "turn");
    assert.equal(turn.execution.deliveryId, undefined);
    assert.equal(turn.delivery, undefined);
    assert.equal(turn.pendingDelivery?.mode, "merge_main");
    assert.equal(turn.pendingDelivery?.status, "blocked");
    assert.match(turn.pendingDelivery?.error ?? "", /interrupted/);
    const context = contextFor(turn, {}, {}) as any;
    assert.equal(context.pendingDelivery.status, "blocked");
    assert.match(promptFor(turn), /Never say the work is merged/);
    assert.match(promptFor(turn), /resume, retry or cancel/);
    f.finish(turn, { revision: "d".repeat(40) });
    assert.equal(f.store.require("sessions", f.session.id).status, "idle");
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    assert.equal(f.domain.resumesDelivery(f.session.id), true);

    // Resume continues the interrupted repair even though a later turn succeeded.
    assert.equal(f.domain.resume(f.session.id, "owner").status, "queued");
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    const resumed = f.domain.claim()!;
    assert.equal(resumed.execution.id, repair.execution.id);
    assert.equal(resumed.execution.kind, "repair");
    assert.equal(resumed.pendingDelivery, undefined);
    assert.equal(resumed.delivery?.id, d.id);
    f.finish(resumed, { revision: "e".repeat(40) });
    const verify = f.domain.claim()!;
    assert.equal(verify.execution.kind, "review");
    f.finish(verify, {
      revision: "e".repeat(40),
      // The re-review accounts for the blocker the first review left.
      review: {
        passed: true,
        findings: [],
        items: [],
        prior: [{ id: "L1", status: "fixed" }],
      },
    });
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    assert.equal(f.domain.resumesDelivery(f.session.id), false);
  } finally {
    f.store.close();
  }
});

test("a Build reply worded like a delivery or review continues the waiting merge", () => {
  for (const content of [
    "Merge both versions into the main handler",
    "Review both sides and keep the one from main",
    "Review the conflict and fix it the way main does",
    "Create a PR template section for both",
  ]) {
    const f = domainFixture();
    try {
      const d = f.domain.requestMerge(f.session.id, "owner", "merge");
      f.finish(f.domain.claim()!, {
        question: true,
        output: "Which behavior should the conflict preserve?",
        mainRevision: "c".repeat(40),
        conflictPaths: ["code.ts"],
      });
      assert.equal(
        f.store.require("deliveries", d.id).status,
        "awaiting_input",
      );
      f.domain.message(f.session.id, "owner", {
        content,
        mode: "build",
        requestId: "answer",
        attachments: [],
      });
      const answer = f.domain.claim()!;
      assert.equal(answer.execution.kind, "integration", content);
      assert.equal(answer.execution.deliveryId, d.id);
      assert.equal(answer.execution.integrationReply, true);
      assert.equal(f.store.list("deliveries").length, 1);
    } finally {
      f.store.close();
    }
  }
});

test("a delivery already stuck waiting on a stopped step is reconciled at the next claim", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    // State recorded before deliveries were reconciled: the repair paused,
    // later ordinary turns succeeded, and the delivery still says repairing.
    f.store.put("executions", {
      ...f.store.require("executions", repair.execution.id),
      status: "paused",
      error: "Worker lease expired; resume to reconcile saved results",
      leaseToken: undefined,
    });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
      writer: null,
      activeExecutionId: undefined,
    });
    f.domain.message(f.session.id, "owner", {
      content: "continue the merge to main",
      mode: "build",
      requestId: "later",
      attachments: [],
    });
    const turn = f.store
      .list("executions", { sessionId: f.session.id, status: "queued" })
      .at(-1)!;
    f.store.put("executions", { ...turn, status: "succeeded" });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
    });
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    f.domain.resume(f.session.id, "owner");
    assert.equal(f.domain.claim()!.execution.id, repair.execution.id);
  } finally {
    f.store.close();
  }
});

test("resume reconciles a stuck delivery itself when no worker has claimed since", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    f.store.put("executions", {
      ...f.store.require("executions", repair.execution.id),
      status: "paused",
      leaseToken: undefined,
    });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
      writer: null,
      activeExecutionId: undefined,
    });
    assert.equal(f.domain.resume(f.session.id, "owner").status, "queued");
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    assert.equal(f.domain.claim()!.execution.id, repair.execution.id);
  } finally {
    f.store.close();
  }
});

test("lease expiry during review or integration blocks the delivery recoverably too", () => {
  for (const kind of ["integration", "review"] as const) {
    const f = domainFixture();
    try {
      const d = f.domain.requestMerge(f.session.id, "owner", kind);
      if (kind === "review")
        f.finish(f.domain.claim()!, {
          mainRevision: "c".repeat(40),
          conflictPaths: [],
        });
      const step = f.domain.claim()!;
      assert.equal(step.execution.kind, kind);
      expireLease(f, step);
      assert.equal(f.store.require("deliveries", d.id).status, "blocked");
      assert.match(
        f.store.require("deliveries", d.id).error!,
        new RegExp(`${kind} step was interrupted`),
      );
      f.domain.resume(f.session.id, "owner");
      assert.equal(
        f.store.require("deliveries", d.id).status,
        kind === "review" ? "reviewing" : "integrating",
      );
      assert.equal(f.domain.claim()!.execution.id, step.execution.id);
    } finally {
      f.store.close();
    }
  }
});

test("a stopped delivery can be cancelled, never a running or published one, and a new merge can follow", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "early"),
      /Wait for the running delivery step/,
    );
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "intruder", "cancel"),
      /not found/i,
    );
    expireLease(f, repair);
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      prNumber: 7,
    });
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "with-pr"),
      /close it on GitHub/,
    );
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      prNumber: undefined,
    });
    const cancelled = f.domain.cancelDelivery(f.session.id, "owner", "cancel");
    assert.equal(cancelled.status, "closed");
    assert.deepEqual(
      f.domain.cancelDelivery(f.session.id, "owner", "cancel"),
      JSON.parse(JSON.stringify(cancelled)),
    );
    // Resume no longer replays a step of the cancelled delivery.
    assert.equal(f.domain.resumesDelivery(f.session.id), false);
    f.domain.resume(f.session.id, "owner");
    assert.equal(
      f.store.require("executions", repair.execution.id).status,
      "paused",
    );
    assert.equal(f.domain.claim(), null);
    const again = f.domain.requestMerge(f.session.id, "owner", "again");
    assert.notEqual(again.id, d.id);
    assert.equal(f.domain.claim()!.execution.kind, "integration");
  } finally {
    f.store.close();
  }
});

test("delivery steps are found beyond the first 500 executions, so long sessions neither block nor cancel queued work", () => {
  const f = domainFixture();
  try {
    const [first] = f.store.list("executions", { sessionId: f.session.id });
    for (let i = 0; i < 600; i++)
      f.store.put("executions", { ...first, ...entity() });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.store.transaction(() => f.domain.recover());
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
    // A delivery recorded as stopped while its step is still queued keeps that work fenced.
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "blocked",
    });
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "queued"),
      /Wait for the running delivery step/,
    );
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "integrating",
    });
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    assert.equal(integration.execution.deliveryId, d.id);
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "running"),
      /Wait for the running delivery step/,
    );
    expireLease(f, integration);
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    assert.equal(
      f.domain.interruptedDelivery(f.session.id)?.id,
      integration.execution.id,
    );
    f.domain.resume(f.session.id, "owner");
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
    assert.equal(f.domain.claim()!.execution.id, integration.execution.id);
  } finally {
    f.store.close();
  }
});

test("resume restarts a retried delivery's current step, never the step its retry superseded, across 500 executions", () => {
  const f = domainFixture();
  try {
    const [first] = f.store.list("executions", { sessionId: f.session.id });
    // The interrupted repair becomes the session's 500th execution.
    for (let i = 0; i < 496; i++)
      f.store.put("executions", { ...first, ...entity() });
    const { d, repair } = mergeUntilRepair(f);
    assert.equal(
      f.store.list("executions", { sessionId: f.session.id, limit: 500 }).at(-1)
        ?.id,
      repair.execution.id,
    );
    expireLease(f, repair);
    f.domain.retryDeliveryReview(f.session.id, "owner", "retry");
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    expireLease(f, integration);
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    assert.equal(
      f.domain.requeue(f.store.require("executions", repair.execution.id)),
      false,
    );
    assert.equal(
      f.domain.view(f.session.id, "owner").executions.at(-1)?.id,
      integration.execution.id,
    );
    f.domain.resume(f.session.id, "owner");
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
    assert.equal(
      f.store.require("executions", repair.execution.id).status,
      "paused",
    );
    assert.equal(f.domain.claim()!.execution.id, integration.execution.id);
    assert.equal(f.domain.claim(), null);
  } finally {
    f.store.close();
  }
});

test("an incomplete re-review is never reused, so the automatic retry reviews again instead of publishing", async () => {
  const { storedReview } = await import("../server/providers.ts");
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    f.finish(repair, { revision: "b".repeat(40) });
    // The open blocker comes back as passing, without an account.
    f.finish(f.domain.claim()!, {
      revision: "b".repeat(40),
      review: {
        passed: true,
        findings: [],
        items: [
          {
            id: "L1",
            severity: "P1",
            introduced: true,
            text: "Fix a regression",
          },
        ],
      },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .filter((a) => a.kind === "review")
      .at(-1)!;
    assert.equal(storedReview(artifact.content), undefined);
    assert.equal(f.store.require("deliveries", d.id).rounds!.length, 1);
    // A merge's review records the main it judged, as its round does.
    const judged = f.store.require("deliveries", d.id).mainRevision;
    assert.ok(judged);
    assert.equal(artifact.baseRevision, judged);
    assert.equal(
      f.store.require("deliveries", d.id).rounds![0].baseRevision,
      judged,
    );
    // The automatic retry integrates main again; the worker offers the
    // artifact for the unchanged tree, and the host refuses it.
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    f.finish(integration, {
      revision: "b".repeat(40),
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    const after = f.store.require("deliveries", d.id);
    assert.equal(after.status, "reviewing");
    assert.notEqual(after.reviewReused, true);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a main merge reusing a closed draft's passing review keeps that draft's follow-ups through publication", () => {
  const f = domainFixture();
  const { domain, store, session } = f;
  const finish = (_d: unknown, job: Job, result: object = {}) =>
    f.finish(job, result);
  try {
    const draft = domain.requestDelivery(session.id, "owner");
    store.put("deliveries", {
      ...store.require("deliveries", draft.id),
      autoRetry: "spent",
    });
    finish(domain, domain.claim()!, {
      review: {
        passed: false,
        findings: [],
        items: [
          { id: "F1", severity: "P1", introduced: true, text: "x.ts:1 bug" },
          {
            id: "F2",
            severity: "P0",
            introduced: false,
            text: "y.ts:2 old bug",
          },
        ],
      },
    });
    finish(domain, domain.claim()!, { revision: "b".repeat(40) });
    const rereview = domain.claim()!;
    finish(domain, rereview, {
      revision: "b".repeat(40),
      review: {
        passed: true,
        findings: [],
        items: [],
        prior: [{ id: "F1", status: "fixed" }],
      },
    });
    const ready = store.require("deliveries", draft.id);
    assert.equal(ready.status, "ready");
    assert.ok(ready.notes?.some((n) => n.startsWith("Follow-up: F2")));
    // The draft PR is closed on GitHub; its last review passed with no items.
    store.put("deliveries", { ...ready, status: "closed" });
    const passing = store
      .recent("artifacts", session.id, 100)
      .find(
        (a) => a.kind === "review" && a.executionId === rereview.execution.id,
      )!;
    assert.doesNotMatch(passing.content, /F2/);
    const merge = domain.requestMerge(session.id, "owner", "merge");
    finish(domain, domain.claim()!, {
      revision: "b".repeat(40),
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: passing.id,
    });
    const reused = store.require("deliveries", merge.id);
    assert.equal(reused.status, "ready");
    assert.equal(reused.reviewReused, true);
    assert.ok(
      reused.notes?.some((n) =>
        n.startsWith("Follow-up: F2 (P0, pre-existing)"),
      ),
    );
    const target = domain.claimDelivery(merge.id);
    assert.match(
      target.commit!.body,
      /Known follow-ups[\s\S]*F2 \(P0, pre-existing\): y\.ts:2 old bug/,
    );
  } finally {
    store.close();
  }
});

test("a continuing session's next merge never publishes the summary its last merge already did", () => {
  const f = domainFixture();
  const { domain, store, session } = f;
  store.put("projects", {
    ...store.require("projects", f.project.id),
    archiveOnMerge: false,
  });
  const summarize = (content: string, revision: string) =>
    domain.systemArtifact(store.require("sessions", session.id), "summary", {
      kind: "summary",
      name: "Session summary",
      mime: "text/markdown",
      content,
      revision,
    });
  /** Takes a reviewed merge up to publication, as its worker sees it. */
  const claimMerge = (revision: string, summary?: string) => {
    const d = domain.requestMerge(session.id, "owner", `merge ${revision}`);
    f.finish(domain.claim()!, {
      revision,
      mainRevision: "c".repeat(40),
      conflictPaths: [],
    });
    f.finish(domain.claim()!, {
      revision,
      review: { passed: true, findings: [], items: [], summary },
    });
    return domain.claimDelivery(d.id);
  };
  const body = (id: string) =>
    domain.deliveryTargets().find((t) => t.delivery.id === id)!.commit!.body;
  try {
    const squash = "e".repeat(40);
    summarize("Adds the filter", "a".repeat(40));
    const first = claimMerge("a".repeat(40), "Review of the filter");
    assert.equal(first.commit!.body, "Adds the filter");
    domain.recordSquash(first.delivery.id, first.leaseToken!, {
      revision: squash,
      mainRevision: "c".repeat(40),
      reviewedRevision: "a".repeat(40),
      date: "2026-11-10T18:00:00Z",
      message: "Add the filter",
    });
    domain.updateDelivery(first.delivery.id, {
      status: "merged",
      leaseToken: first.leaseToken,
      revision: squash,
    });
    const { mergedAt } = store.require("deliveries", first.delivery.id);

    // The next turn changes code and omits its summary, so the merge's review
    // describes it instead. The agent is told the old summary is merged.
    domain.message(session.id, "owner", {
      content: "Add a sort order",
      attachments: [],
      requestId: "sort",
      intent: "edit",
      mode: "build",
    });
    const turn = domain.claim()!;
    assert.equal(turn.summaryMerged, true);
    f.finish(turn, { revision: "b".repeat(40) });
    const second = claimMerge("b".repeat(40), "Review of the sort order");
    const id = second.delivery.id;
    assert.equal(second.commit!.body, "Review of the sort order");
    store.put("deliveries", {
      ...store.require("deliveries", id),
      summary: undefined,
    });
    assert.equal(body(id), "");

    // One recorded in the merge's own instant is that merge's too.
    const same = summarize("Same instant", "a".repeat(40));
    store.put("artifacts", { ...same, createdAt: mergedAt! });
    assert.equal(body(id), "");
    // So is a later one of the merged revision itself, but not of new work.
    const later = new Date(Date.parse(mergedAt!) + 1000).toISOString();
    const merged = summarize("Still the filter", squash);
    store.put("artifacts", { ...merged, createdAt: later });
    assert.equal(body(id), "");
    const fresh = summarize("Adds the sort order", "b".repeat(40));
    store.put("artifacts", { ...fresh, createdAt: later });
    assert.equal(body(id), "Adds the sort order");
  } finally {
    store.close();
  }
});

test("a pass stored before today's rules is reviewed again, never reused", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .find((a) => a.kind === "review")!;
    f.store.put("artifacts", {
      ...artifact,
      content: JSON.stringify({ passed: true, findings: [] }),
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    assert.equal(f.store.require("deliveries", d.id).status, "reviewing");
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("reuse needs a review stored as passing, and for a delivery with rounds its last one", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .find((a) => a.kind === "review")!;
    // Saved as failing under the older bar, though today's would pass it.
    f.store.put("artifacts", {
      ...artifact,
      content: JSON.stringify({
        passed: false,
        findings: ["F1 (P0, pre-existing): old bug"],
        items: [
          { id: "F1", severity: "P0", introduced: false, text: "old bug" },
        ],
      }),
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    const integrate = () =>
      f.finish(f.domain.claim()!, {
        mainRevision: "c".repeat(40),
        conflictPaths: [],
        reusedReviewId: artifact.id,
      });
    integrate();
    assert.equal(f.store.require("deliveries", d.id).status, "reviewing");
    // Stored as passing, it would be reused, but not once the delivery
    // has rounds of its own, which it doesn't account for.
    f.store.put("artifacts", {
      ...artifact,
      content: JSON.stringify({ passed: true, findings: [], items: [] }),
    });
    f.finish(f.domain.claim()!, rated({ L1: "Fix a regression" }));
    f.finish(f.domain.claim()!, { revision: "b".repeat(40) });
    f.finish(f.domain.claim()!, {
      revision: "b".repeat(40),
      review: { passed: true, findings: [], items: [] },
    });
    assert.equal(f.store.require("deliveries", d.id).findings.length, 0);
    integrate();
    const after = f.store.require("deliveries", d.id);
    assert.equal(after.status, "reviewing");
    assert.notEqual(after.reviewReused, true);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a delivery whose publication stopped reuses its own last passing review for the same code", () => {
  const f = domainFixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    const delivery = () => f.store.require("deliveries", d.id);
    const integrate = (reusedReviewId?: string) =>
      f.finish(f.domain.claim()!, {
        mainRevision: "c".repeat(40),
        conflictPaths: [],
        reusedReviewId,
      });
    integrate();
    f.finish(f.domain.claim()!, rated({ L1: "Fix a regression" }));
    const blocking = delivery().rounds!.at(-1)!.artifactVersion!;
    f.finish(f.domain.claim()!, { revision: "b".repeat(40) });
    f.finish(f.domain.claim()!, {
      revision: "b".repeat(40),
      ...rated({}, ["L1"]),
    });
    assert.equal(delivery().status, "ready");
    const passing = delivery().rounds!.at(-1)!.artifactVersion!;
    const stop = () => {
      const { leaseToken } = f.domain.claimDelivery(d.id);
      f.domain.updateDelivery(d.id, {
        leaseToken,
        status: "blocked",
        error: "GitHub is down",
      });
      f.domain.retryDeliveryReview(f.session.id, "owner", crypto.randomUUID());
    };
    stop();
    integrate(passing);
    assert.equal(delivery().status, "ready");
    assert.equal(delivery().reviewReused, true);
    assert.equal(delivery().rounds!.length, 2);
    assert.equal(f.domain.claim(), null);
    // An earlier round never passes it.
    stop();
    integrate(blocking);
    assert.equal(delivery().status, "reviewing");
  } finally {
    f.store.close();
  }
});
