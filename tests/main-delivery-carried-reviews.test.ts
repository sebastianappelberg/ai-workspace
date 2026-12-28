import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime } from "../server/runtime.ts";
import { integrateMain, reusableMainReview } from "../server/main-delivery.ts";
import { fakeDocker } from "./runtime-fixture.ts";
import { startTurn, type TurnDeps } from "../server/turn.ts";
import { entity } from "../server/store.ts";
import type { Artifact, Job } from "../shared/types.ts";
import { historicalFailure, src, fixture } from "./main-delivery-fixture.ts";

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
        // Windows has no executable bit, so the index records it too.
        return f.runtime.git("session", [
          "update-index",
          "--chmod=+x",
          "f.txt",
        ]);
      },
    ]) {
      await change();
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
