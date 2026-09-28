import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  cpSync,
  readFileSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isolationArgs,
  command,
  harnessArgs,
  parseHarnessOutput,
  summarizeProgress,
  executeJob,
  reportedCodexModel,
  credentials,
  returnCredentials,
  readAgentFile,
  playwrightVersion,
  browserRetryMs,
  type Job,
} from "../server/execution.ts";
import { entity, Store } from "../server/store.ts";
import { seed } from "../server/seed.ts";

test("rotated subscription tokens flow back to the login and on to every run home", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-credentials-"));
  try {
    const login = join(root, "claude-login.json");
    const oauth = (token: string, hours: number) => ({
      claudeAiOauth: {
        accessToken: token,
        refreshToken: `${token}-refresh`,
        expiresAt: Date.now() + hours * 3600_000,
      },
    });
    writeFileSync(login, JSON.stringify({ ...oauth("login", 1), other: 1 }));
    const config = {
      root,
      repositoryRoot: root,
      image: "fixture-image",
      claudeCredentialsFile: login,
    };
    const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
    const homeFile = (home: string) =>
      join(root, home, ".claude/.credentials.json");
    // A new home is seeded; an older home is replaced by a newer login.
    credentials(config, "claude", join(root, "first"));
    assert.equal(read(homeFile("first")).claudeAiOauth.accessToken, "login");
    mkdirSync(join(root, "stale/.claude"), { recursive: true });
    writeFileSync(homeFile("stale"), JSON.stringify(oauth("stale", -9)));
    credentials(config, "claude", join(root, "stale"));
    assert.equal(read(homeFile("stale")).claudeAiOauth.accessToken, "login");
    // A token refreshed inside a run is adopted, keeping unrelated login fields.
    writeFileSync(homeFile("first"), JSON.stringify(oauth("rotated", 8)));
    returnCredentials(config, "claude", join(root, "first"));
    assert.equal(read(login).claudeAiOauth.accessToken, "rotated");
    assert.equal(read(login).other, 1);
    credentials(config, "claude", join(root, "second"));
    assert.equal(read(homeFile("second")).claudeAiOauth.accessToken, "rotated");
    // Implausible or linked copies from an agent-writable home are ignored.
    writeFileSync(homeFile("first"), JSON.stringify(oauth("forged", 24 * 90)));
    returnCredentials(config, "claude", join(root, "first"));
    const outside = join(root, "outside.json");
    writeFileSync(outside, JSON.stringify(oauth("linked", 9)));
    rmSync(homeFile("second"));
    symlinkSync(outside, homeFile("second"));
    returnCredentials(config, "claude", join(root, "second"));
    assert.equal(read(login).claudeAiOauth.accessToken, "rotated");
    symlinkSync(outside, `${homeFile("stale")}.tmp`);
    writeFileSync(homeFile("stale"), JSON.stringify(oauth("stale", -9)));
    credentials(config, "claude", join(root, "stale"));
    assert.equal(read(outside).claudeAiOauth.accessToken, "linked");
    assert.equal(read(homeFile("stale")).claudeAiOauth.accessToken, "rotated");
    // Codex logins are only replaced by the same account.
    const codexLogin = join(root, "codex-login.json");
    const codex = (account: string, minutes: number) => ({
      tokens: { access_token: account, account_id: account },
      last_refresh: new Date(Date.now() + minutes * 60_000).toISOString(),
    });
    writeFileSync(codexLogin, JSON.stringify(codex("mine", -60)));
    const codexConfig = { ...config, codexAuthFile: codexLogin };
    mkdirSync(join(root, "codex/.codex"), { recursive: true });
    writeFileSync(
      join(root, "codex/.codex/auth.json"),
      JSON.stringify(codex("theirs", 0)),
    );
    returnCredentials(codexConfig, "codex", join(root, "codex"));
    assert.equal(read(codexLogin).tokens.account_id, "mine");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("actual Codex model comes from its native turn checkpoint", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-model-"));
  try {
    const sessions = join(root, ".codex/sessions/2026/09/21");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "rollout-session-123.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "session-123" },
        }),
        JSON.stringify({
          type: "turn_context",
          payload: { model: "resolved-native-model" },
        }),
        "partial-json",
      ].join("\n"),
    );
    assert.equal(
      reportedCodexModel(root, "session-123"),
      "resolved-native-model",
    );
    assert.equal(reportedCodexModel(root, "missing"), undefined);
    assert.equal(reportedCodexModel(root, "../outside"), undefined);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("container boundary exposes only selected checkout, harness home and context", () => {
  const args = isolationArgs(
    { root: "/executions", repositoryRoot: "/repos", image: "agent" },
    "/executions/work/repo",
    "/executions/work/home-codex",
    "/executions/work/context",
    false,
  );
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("--network=bridge"));
  assert.ok(args.includes("GIT_CONFIG_KEY_0=safe.directory"));
  assert.ok(args.includes("GIT_CONFIG_VALUE_0=/repo"));
  assert.equal(args.filter((v) => v === "--mount").length, 3);
  assert.ok(
    args.includes("type=bind,src=/executions/work/repo,dst=/repo,readonly"),
  );
  assert.ok(!args.join(" ").includes("docker.sock"));
  assert.ok(!args.join(" ").includes("WORKER_TOKEN"));
  assert.ok(!args.join(" ").includes("DELIVERY_TOKEN"));
});

test("native arguments have bounded delegation, explicit model settings and no paid fallback", () => {
  const run: Job["run"] = {
    ...entity("run"),
    projectId: "workspace",
    role: "implementation",
    harness: "codex",
    model: "chosen-model",
    effort: "high",
    status: "running",
    attempt: 1,
    checkpoint: "",
    output: "",
    sessionId: "session",
  };
  const codex = harnessArgs(run, "Task");
  assert.deepEqual(codex.slice(0, 4), ["codex", "exec", "resume", "session"]);
  assert.ok(codex.includes("agents.max_threads=2"));
  assert.ok(codex.includes("chosen-model"));
  const claude = harnessArgs({ ...run, harness: "claude" }, "Task");
  assert.ok(claude.includes("--resume"));
  assert.ok(claude.includes("--strict-mcp-config"));
  assert.ok(claude.includes("stream-json") && claude.includes("--verbose"));
  assert.ok(!claude.includes("--fallback-model"));
  assert.deepEqual(claude.slice(-2), ["--", "Task"]);
  // A fresh run has no --resume between the variadic tool list and the prompt.
  const fresh = harnessArgs(
    { ...run, harness: "claude", sessionId: undefined },
    "Task",
  );
  assert.ok(!fresh.includes("--resume"));
  assert.deepEqual(fresh.slice(-2), ["--", "Task"]);
  // Only chat turns stream partial messages; long runs keep compact logs.
  assert.ok(!claude.includes("--include-partial-messages"));
  const chat = harnessArgs(
    { ...run, harness: "claude", role: "planning" },
    "Task",
  );
  assert.ok(chat.includes("--include-partial-messages"));
  assert.deepEqual(chat.slice(-2), ["--", "Task"]);
});

test("a planning turn works in /plan, asks with choices and continues its session", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-planning-"));
  const workId = "planning-work";
  mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
  const auth = join(root, "codex-auth.json");
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "fixture" } }));
  const planDir = join(root, workId, "plan");
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture-image",
    codexAuthFile: auth,
  };
  const answer =
    'I drafted the approach.\n```questions\n{"questions":[{"question":"Which scope?","options":[{"label":"Small","description":"Faster"},{"label":"Large"}]}]}\n```';
  let created = "";
  let seeded: string | undefined;
  const fakeDocker: typeof command = async (_executable, args) => {
    if (args[0] === "inspect")
      return args.includes("{{.State.ExitCode}}")
        ? { code: 0, stdout: "0", stderr: "" }
        : { code: 1, stdout: "", stderr: "missing" };
    if (args[0] === "create") created = args.join(" ");
    if (args[0] === "start") {
      // The agent edits the plan it was given and proposes details.
      seeded = readFileSync(join(planDir, "plan.md"), "utf8");
      writeFileSync(join(planDir, "plan.md"), `${seeded}\n\n## Approach`);
      writeFileSync(
        join(planDir, "details.json"),
        JSON.stringify({ title: "Sharper", nextMilestone: "Follow-up" }),
      );
    }
    if (args[0] === "logs")
      return {
        code: 0,
        stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n{"type":"turn.completed"}`,
        stderr: "",
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const run: Job["run"] = {
      ...entity("planning-run"),
      projectId: "workspace",
      workItemId: workId,
      role: "planning",
      harness: "codex",
      model: "chosen-model",
      effort: "high",
      status: "running",
      attempt: 2,
      checkpoint: "",
      output: "",
      sessionId: "native-session",
    };
    const result = await executeJob(
      {
        run,
        context: {
          work: {
            id: workId,
            title: "Work",
            plan: "# Plan",
            dependsOn: [],
            documentIds: [],
          },
          messages: [
            { role: "user", content: "Goal" },
            { role: "assistant", content: "Question?" },
            { role: "user", content: "Keep it small." },
          ],
        } as unknown as Job["context"],
      },
      config,
      fakeDocker,
    );
    assert.equal(seeded, "# Plan");
    assert.match(created, new RegExp(`src=${planDir},dst=/plan`));
    assert.match(created, /repo,dst=\/repo,readonly/);
    assert.match(created, /exec resume native-session/);
    assert.match(created, /Keep it small\./);
    assert.doesNotMatch(created, /Goal/);
    assert.equal(result.status, "succeeded");
    assert.equal(result.output, "I drafted the approach.");
    assert.deepEqual(result.questions, [
      {
        question: "Which scope?",
        options: [
          { label: "Small", description: "Faster" },
          { label: "Large" },
        ],
      },
    ]);
    assert.equal(result.plan, "# Plan\n\n## Approach");
    assert.deepEqual(result.details, {
      title: "Sharper",
      nextMilestone: "Follow-up",
    });
    assert.ok(!result.artifacts?.some((a) => a.name === "run-settings.json"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a planning turn for review findings sends the findings, not the owner's last message", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-revision-"));
  const workId = "revision-work";
  mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
  const auth = join(root, "codex-auth.json");
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "fixture" } }));
  let created = "";
  const fakeDocker: typeof command = async (_executable, args) => {
    if (args[0] === "inspect")
      return args.includes("{{.State.ExitCode}}")
        ? { code: 0, stdout: "0", stderr: "" }
        : { code: 1, stdout: "", stderr: "missing" };
    if (args[0] === "create") created = args.join(" ");
    if (args[0] === "logs")
      return {
        code: 0,
        stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Revised." } })}\n{"type":"turn.completed"}`,
        stderr: "",
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    await executeJob(
      {
        run: {
          ...entity("revision-run"),
          projectId: "workspace",
          workItemId: workId,
          role: "planning",
          harness: "codex",
          model: "chosen-model",
          effort: "high",
          status: "running",
          attempt: 2,
          checkpoint: "",
          output: "",
          sessionId: "native-session",
        },
        context: {
          work: {
            id: workId,
            title: "Work",
            plan: "# Plan",
            dependsOn: [],
            documentIds: [],
            feedback: "The independent review raised: Clarify authentication",
          },
          messages: [{ role: "user", content: "Keep it small." }],
        } as unknown as Job["context"],
      },
      {
        root,
        repositoryRoot: root,
        image: "fixture-image",
        codexAuthFile: auth,
      },
      fakeDocker,
    );
    assert.match(created, /exec resume native-session/);
    assert.match(created, /Clarify authentication/);
    assert.doesNotMatch(created, /Keep it small\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a recovered review result still needs a structured verdict", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-review-recovery-"));
  try {
    const run: Job["run"] = {
      ...entity("review-run"),
      projectId: "workspace",
      workItemId: "work",
      role: "plan_review",
      harness: "codex",
      model: "fixture-model",
      effort: "high",
      status: "running",
      attempt: 1,
      checkpoint: "",
      output: "",
    };
    const dir = join(root, "work/runs/review-run");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify({
        status: "paused",
        output: "Looks fine.",
        retryAt: "2026-09-22T21:00:00.000Z",
      }),
    );
    writeFileSync(
      join(dir, "events.jsonl"),
      '{"type":"item.completed","item":{"type":"agent_message","text":"Looks fine."}}\n{"type":"turn.completed"}\n',
    );
    const result = await executeJob(
      { run, context: { work: { id: "work" } } as unknown as Job["context"] },
      { root, repositoryRoot: "/not-mounted", image: "not-installed" },
      async (_executable, args) => {
        assert.equal(args[0], "inspect");
        return { code: 1, stdout: "", stderr: "No such container" };
      },
    );
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "no_verdict");
    assert.match(result.output, /plan review returned no structured verdict/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("files the agent writes are read without following links", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-agent-file-"));
  try {
    writeFileSync(join(root, "secret"), "credential");
    symlinkSync(join(root, "secret"), join(root, "plan.md"));
    assert.equal(readAgentFile(join(root, "plan.md"), 1000), undefined);
    writeFileSync(join(root, "large.md"), "x".repeat(2000));
    assert.equal(readAgentFile(join(root, "large.md"), 1000), undefined);
    writeFileSync(join(root, "ok.md"), "# Plan");
    assert.equal(readAgentFile(join(root, "ok.md"), 1000), "# Plan");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("harness parsing retains sessions, detects quotas and fails closed on unstructured reviews", () => {
  const codex = parseHarnessOutput(
    "codex",
    '{"type":"thread.started","thread_id":"saved-session"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}',
  );
  assert.equal(codex.sessionId, "saved-session");
  assert.equal(codex.output, "Done");
  assert.equal(codex.reviewPassed, undefined);
  const claude = parseHarnessOutput(
    "claude",
    JSON.stringify({
      session_id: "review",
      modelUsage: { "resolved-model": {} },
      result: JSON.stringify({
        passed: true,
        findings: [],
        summary: "Reviewed",
      }),
    }),
  );
  assert.equal(claude.actualModel, "resolved-model");
  assert.equal(claude.reviewPassed, true);
  assert.equal(
    parseHarnessOutput(
      "claude",
      JSON.stringify({ result: '{"passed":true,"findings":["Bug"]}' }),
    ).reviewPassed,
    false,
  );
  assert.equal(
    parseHarnessOutput(
      "codex",
      '{"type":"turn.failed","error":{"message":"You have hit your usage limit"}}',
    ).quota,
    true,
  );
  assert.equal(
    parseHarnessOutput(
      "codex",
      '{"type":"item.completed","item":{"type":"agent_message","text":"The app has rate-limit history."}}\n{"type":"turn.completed"}',
    ).quota,
    false,
  );
});

test("a completed conversation falsely paused by quota detection recovers without another model invocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-completed-recovery-"));
  try {
    const run: Job["run"] = {
      ...entity("run"),
      projectId: "workspace",
      conversationId: "conversation",
      role: "conversation",
      harness: "codex",
      model: "fixture-model",
      effort: "high",
      status: "running",
      attempt: 1,
      checkpoint: "",
      output: "",
    };
    const dir = join(root, "conversation/runs/run");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "result.json"),
      JSON.stringify({
        status: "paused",
        output: "The app has rate-limit history.",
        retryAt: "2026-09-22T21:00:00.000Z",
      }),
    );
    writeFileSync(
      join(dir, "events.jsonl"),
      '{"type":"item.completed","item":{"type":"agent_message","text":"The app has rate-limit history."}}\n{"type":"turn.completed"}\n',
    );
    const result = await executeJob(
      { run, context: {} as Job["context"] },
      { root, repositoryRoot: "/not-mounted", image: "not-installed" },
      async (_executable, args) => {
        assert.equal(args[0], "inspect");
        return { code: 1, stdout: "", stderr: "No such container" };
      },
    );
    assert.equal(result.status, "succeeded");
    assert.equal(result.output, "The app has rate-limit history.");
    assert.equal(result.retryAt, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable successful results reconcile without starting a container or repeating delivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-execution-"));
  try {
    const run: Job["run"] = {
      ...entity("run"),
      projectId: "workspace",
      workItemId: "work",
      role: "delivery",
      harness: "system",
      model: "system",
      effort: "",
      status: "running",
      attempt: 1,
      checkpoint: "",
      output: "",
    };
    const dir = join(root, "work/runs/run");
    mkdirSync(dir, { recursive: true });
    const saved = {
      status: "succeeded",
      output: "Already delivered",
      pullRequest: "https://github.com/owner/repo/pull/1",
    };
    writeFileSync(join(dir, "result.json"), JSON.stringify(saved));
    const result = await executeJob(
      { run, context: {} as Job["context"] },
      { root, repositoryRoot: "/not-mounted", image: "not-installed" },
    );
    assert.deepEqual(result, saved);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("only a plain Playwright version from a real lockfile selects a prepared browser", () => {
  const repo = mkdtempSync(join(tmpdir(), "workspace-lockfile-"));
  const lock = (version: string, v1 = false) =>
    writeFileSync(
      join(repo, "package-lock.json"),
      JSON.stringify(
        v1
          ? { dependencies: { "playwright-core": { version } } }
          : { packages: { "node_modules/playwright-core": { version } } },
      ),
    );
  try {
    assert.equal(playwrightVersion(repo), undefined);
    lock("1.58.2");
    assert.equal(playwrightVersion(repo), "1.58.2");
    lock("1.59.0-alpha.1", true);
    assert.equal(playwrightVersion(repo), "1.59.0-alpha.1");
    lock("1.58.2 && curl evil");
    assert.equal(playwrightVersion(repo), undefined);
    lock("latest");
    assert.equal(playwrightVersion(repo), undefined);
    const outside = join(repo, "..", `lock-${Date.now()}.json`);
    writeFileSync(
      outside,
      JSON.stringify({
        packages: { "node_modules/playwright-core": { version: "1.0.0" } },
      }),
    );
    rmSync(join(repo, "package-lock.json"));
    symlinkSync(outside, join(repo, "package-lock.json"));
    assert.equal(playwrightVersion(repo), undefined, "links are not followed");
    rmSync(outside);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the worker prepares browsers without checkout or credentials and agents mount them read-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-browsers-"));
  const head = "a".repeat(40);
  const workId = "browser-work";
  const repo = join(root, workId, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(root, workId, "base-commit"), head);
  writeFileSync(
    join(repo, "package-lock.json"),
    JSON.stringify({
      packages: { "node_modules/playwright-core": { version: "1.58.2" } },
    }),
  );
  const auth = join(root, "codex-auth.json");
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "fixture" } }));
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture-image",
    codexAuthFile: auth,
  };
  const context = {
    work: { id: workId, plan: "" },
  } as unknown as Job["context"];
  const answer = "Browser tests passed.";
  try {
    // A failed preparation is retried only after a wait; a prepared version
    // is not installed again.
    for (const [index, [prepared, installs, waited, mounted]] of [
      [false, true, false, false],
      [true, false, false, false],
      [true, true, true, true],
      [true, false, false, true],
    ].entries()) {
      if (waited) {
        const past = new Date(Date.now() - browserRetryMs - 1000);
        utimesSync(join(root, ".browsers", ".failed-1.58.2"), past, past);
      }
      const calls: string[][] = [];
      const fakeDocker: typeof command = async (_executable, args) => {
        calls.push(args);
        if (args.includes("PLAYWRIGHT_VERSION=1.58.2"))
          return prepared
            ? { code: 0, stdout: "", stderr: "" }
            : { code: 1, stdout: "", stderr: "download failed" };
        if (args[0] === "inspect")
          return args.includes("{{.State.ExitCode}}")
            ? { code: 0, stdout: "0", stderr: "" }
            : { code: 1, stdout: "", stderr: "missing" };
        if (args[0] === "logs")
          return {
            code: 0,
            stdout: `${JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm run test:browser" } })}\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n{"type":"turn.completed"}`,
            stderr: "",
          };
        if (args.includes("rev-parse"))
          return { code: 0, stdout: head, stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      };
      const run: Job["run"] = {
        ...entity(`browser-implementation-${index}`),
        projectId: "workspace",
        workItemId: workId,
        role: "implementation",
        harness: "codex",
        model: "chosen-model",
        effort: "high",
        status: "running",
        attempt: 1,
        checkpoint: "",
        output: "",
      };
      const result = await executeJob({ run, context }, config, fakeDocker);
      assert.equal(result.status, "succeeded");
      const prepare = calls.find((args) =>
        args.includes("PLAYWRIGHT_VERSION=1.58.2"),
      );
      assert.equal(!!prepare, installs);
      const mounts = prepare?.join(" ") || "";
      if (installs) {
        assert.match(mounts, /PLAYWRIGHT_SKIP_BROWSER_GC=1/);
        assert.match(
          mounts,
          new RegExp(`src=${join(root, ".browsers")},dst=/ms-playwright `),
        );
        assert.doesNotMatch(
          mounts,
          /dst=\/repo|dst=\/home\/agent|dst=\/context/,
        );
        assert.doesNotMatch(mounts, /TOKEN|auth/i);
      }
      const create = calls.find((args) => args[0] === "create")!.join(" ");
      if (mounted) {
        assert.match(create, /dst=\/ms-playwright,readonly/);
        assert.match(create, /PLAYWRIGHT_BROWSERS_PATH=\/ms-playwright/);
      } else
        assert.doesNotMatch(
          create,
          /dst=\/ms-playwright|PLAYWRIGHT_BROWSERS_PATH=\/ms-playwright/,
          "a failed preparation leaves agents their own download",
        );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent question ends the run without implementation handover, keeping partial work", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-question-"));
  const workId = "question-work";
  mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
  const auth = join(root, "codex-auth.json");
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "fixture" } }));
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture-image",
    codexAuthFile: auth,
  };
  try {
    const commands: string[] = [];
    const answer =
      'Partial change made.\n```question\n{"question":"Keep the old flag?"}\n```';
    const fakeDocker: typeof command = async (_executable, args) => {
      commands.push(args.join(" "));
      if (args[0] === "inspect")
        return args.includes("{{.State.ExitCode}}")
          ? { code: 0, stdout: "0", stderr: "" }
          : { code: 1, stdout: "", stderr: "missing" };
      if (args[0] === "create")
        assert.match(args.join(" "), /no separate plan was requested/);
      if (args[0] === "logs")
        return {
          code: 0,
          stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n{"type":"turn.completed"}`,
          stderr: "",
        };
      return { code: 0, stdout: "", stderr: "" };
    };
    const run: Job["run"] = {
      ...entity("question-run"),
      projectId: "workspace",
      workItemId: workId,
      role: "implementation",
      harness: "codex",
      model: "chosen-model",
      effort: "high",
      status: "running",
      attempt: 1,
      checkpoint: "",
      output: "",
    };
    const result = await executeJob(
      {
        run,
        context: {
          work: { id: workId, plan: "" },
        } as unknown as Job["context"],
      },
      config,
      fakeDocker,
    );
    assert.equal(result.status, "succeeded");
    assert.equal(result.question, "Keep the old flag?");
    assert.equal(result.output, "Partial change made.");
    assert.equal(result.headCommit, undefined);
    const commits = commands.filter((c) => c.includes("COMMIT_MESSAGE="));
    assert.equal(commits.length, 1);
    assert.match(
      commits[0],
      /COMMIT_MESSAGE=Checkpoint before owner question: Workspace work item\n\nWorkspace work item question-work, run question-run\./,
    );
    assert.ok(!result.artifacts?.some((a) => a.name === "handover.md"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const role of ["code_review", "plan_review"] as const)
  test(`a ${role.replace("_", " ")} without a verdict fails durably, so resuming reviews again`, async () => {
    const root = mkdtempSync(join(tmpdir(), "workspace-verdict-"));
    const workId = "verdict-work";
    const head = "a".repeat(40);
    mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
    const auth = join(root, "codex-auth.json");
    writeFileSync(
      auth,
      JSON.stringify({ tokens: { access_token: "fixture" } }),
    );
    const config = {
      root,
      repositoryRoot: root,
      image: "fixture-image",
      codexAuthFile: auth,
    };
    try {
      const fakeDocker: typeof command = async (_executable, args) => {
        if (args[0] === "inspect")
          return args.includes("{{.State.ExitCode}}")
            ? { code: 0, stdout: "0", stderr: "" }
            : { code: 1, stdout: "", stderr: "missing" };
        if (args.includes("rev-parse"))
          return { code: 0, stdout: head, stderr: "" };
        if (args[0] === "logs")
          return {
            code: 0,
            stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Looks mostly fine." } })}\n{"type":"turn.completed"}`,
            stderr: "",
          };
        return { code: 0, stdout: "", stderr: "" };
      };
      const run: Job["run"] = {
        ...entity("verdict-run"),
        projectId: "workspace",
        workItemId: workId,
        role,
        harness: "codex",
        model: "chosen-model",
        effort: "high",
        status: "running",
        attempt: 1,
        checkpoint: "",
        output: "",
      };
      const job = {
        run,
        context: {
          work: { id: workId, plan: "", headCommit: head },
        } as unknown as Job["context"],
      };
      const result = await executeJob(job, config, fakeDocker);
      assert.equal(result.status, "failed");
      assert.equal(result.reviewPassed, undefined);
      assert.match(result.output, /no structured verdict/);
      // Not left for the output to be mistaken for a sign-in failure.
      assert.equal(result.stopReason, "no_verdict");
      const durable = JSON.parse(
        readFileSync(join(root, workId, "runs", run.id, "result.json"), "utf8"),
      );
      assert.equal(durable.status, "failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test("a merge left unresolved by a stopped run is continued, not restarted", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-merge-"));
  const workId = "merge-work";
  mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
  const auth = join(root, "codex-auth.json");
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "fixture" } }));
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture-image",
    codexAuthFile: auth,
  };
  try {
    const commands: string[] = [];
    const fakeDocker: typeof command = async (_executable, args) => {
      const line = args.join(" ");
      commands.push(line);
      if (args[0] === "inspect")
        return args.includes("{{.State.ExitCode}}")
          ? { code: 0, stdout: "0", stderr: "" }
          : { code: 1, stdout: "", stderr: "missing" };
      if (line.endsWith("--verify MERGE_HEAD"))
        return { code: 0, stdout: "pending-upstream\n", stderr: "" };
      if (line.endsWith("rev-parse origin/main"))
        return { code: 0, stdout: "newer-upstream\n", stderr: "" };
      if (args[0] === "create")
        assert.match(line, /\/context\/integration\.txt exists/);
      if (args[0] === "logs")
        return {
          code: 0,
          stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Resolved." } })}\n{"type":"turn.completed"}`,
          stderr: "",
        };
      return { code: 0, stdout: "", stderr: "" };
    };
    const run: Job["run"] = {
      ...entity("merge-run"),
      projectId: "workspace",
      workItemId: workId,
      role: "implementation",
      harness: "codex",
      model: "chosen-model",
      effort: "high",
      status: "running",
      attempt: 1,
      checkpoint: "",
      output: "",
    };
    const result = await executeJob(
      {
        run,
        context: {
          work: { id: workId, plan: "" },
          repository: {
            remote: "https://github.com/owner/repo",
            defaultBranch: "main",
          },
        } as unknown as Job["context"],
      },
      config,
      fakeDocker,
    );
    assert.equal(result.status, "succeeded");
    assert.ok(!commands.some((c) => c.includes("checkout -B")));
    assert.ok(!commands.some((c) => c.includes("merge --no-edit")));
    assert.match(
      readFileSync(
        join(root, workId, "runs", "merge-run", "context", "integration.txt"),
        "utf8",
      ),
      /stopped while merging upstream pending-upstream/,
    );
    // The review diff is taken against the upstream actually being merged.
    assert.equal(result.baseCommit, "pending-upstream");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** An implementation run over a fixture checkout, with a scripted Docker. */
async function implement(
  work: Record<string, unknown>,
  answer: string,
  docker: (line: string) => { code: number; stdout: string } | undefined,
  prepare?: (root: string) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "workspace-implement-"));
  const workId = String(work.id);
  mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
  prepare?.(join(root, workId));
  const auth = join(root, "codex-auth.json");
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "fixture" } }));
  const commands: string[] = [];
  const fakeDocker: typeof command = async (_executable, args) => {
    const line = args.join(" ");
    commands.push(line);
    const scripted = docker(line);
    if (scripted) return { stderr: "", ...scripted };
    if (args[0] === "inspect")
      return args.includes("{{.State.ExitCode}}")
        ? { code: 0, stdout: "0", stderr: "" }
        : { code: 1, stdout: "", stderr: "missing" };
    if (line.endsWith("--verify MERGE_HEAD"))
      return { code: 1, stdout: "", stderr: "" };
    if (args[0] === "logs")
      return {
        code: 0,
        stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } })}\n{"type":"turn.completed"}`,
        stderr: "",
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  const run: Job["run"] = {
    ...entity("implement-run"),
    projectId: "workspace",
    workItemId: workId,
    role: "implementation",
    harness: "codex",
    model: "chosen-model",
    effort: "high",
    status: "running",
    attempt: 1,
    checkpoint: "",
    output: "",
  };
  try {
    const result = await executeJob(
      {
        run,
        context: {
          work: { plan: "", title: "Rename the flag", ...work },
          repository: {
            remote: "https://github.com/owner/repo",
            defaultBranch: "main",
          },
        } as unknown as Job["context"],
      },
      {
        root,
        repositoryRoot: root,
        image: "fixture-image",
        codexAuthFile: auth,
      },
      fakeDocker,
    );
    return { result, commands };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("an unresolved upstream merge is never committed, whether the agent finishes or asks", async () => {
  const pending = (line: string) =>
    line.endsWith("--verify MERGE_HEAD")
      ? { code: 0, stdout: "upstream-commit\n" }
      : line.includes("conflict-check-index")
        ? { code: 0, stdout: "Conflict markers remain:\n+<<<<<<< HEAD\n" }
        : undefined;
  const finished = await implement({ id: "conflict-work" }, "Done.", pending);
  assert.equal(finished.result.status, "failed");
  assert.match(
    finished.result.output,
    /unresolved conflicts, so nothing was committed/,
  );
  assert.match(finished.result.output, /<<<<<<< HEAD/);
  assert.equal(finished.result.headCommit, undefined);
  assert.ok(!finished.commands.some((c) => c.includes("COMMIT_MESSAGE=")));
  const asked = await implement(
    { id: "conflict-work" },
    'Which side wins?\n```question\n{"question":"Keep both flags?"}\n```',
    pending,
  );
  assert.equal(asked.result.question, "Keep both flags?");
  assert.ok(!asked.commands.some((c) => c.includes("COMMIT_MESSAGE=")));
  // A resolved merge is committed with the work item's name.
  const resolved = await implement({ id: "conflict-work" }, "Done.", (line) =>
    line.endsWith("--verify MERGE_HEAD")
      ? { code: 0, stdout: "upstream-commit\n" }
      : undefined,
  );
  assert.equal(resolved.result.status, "succeeded");
  assert.ok(
    resolved.commands.some((c) =>
      c.includes(
        "COMMIT_MESSAGE=Rename the flag\n\nWorkspace work item conflict-work, run implement-run.",
      ),
    ),
  );
});

test("upstream is merged when a cycle starts, not during repair rounds", async () => {
  const baseCommit = (dir: string) =>
    writeFileSync(join(dir, "base-commit"), "earlier-upstream");
  const upstream = (line: string) =>
    line.endsWith("rev-parse origin/main")
      ? { code: 0, stdout: "newer-upstream\n" }
      : undefined;
  const repair = await implement(
    { id: "repair-work" },
    "Fixed.",
    upstream,
    baseCommit,
  );
  assert.equal(repair.result.status, "succeeded");
  assert.equal(repair.result.baseCommit, "earlier-upstream");
  assert.ok(!repair.commands.some((c) => c.includes("upstream.bundle")));
  assert.ok(!repair.commands.some((c) => c.includes("merge --no-edit")));
  const cycle = await implement(
    { id: "repair-work", integrateUpstream: true },
    "Implemented.",
    upstream,
    baseCommit,
  );
  assert.equal(cycle.result.baseCommit, "newer-upstream");
  assert.ok(cycle.commands.some((c) => c.includes("upstream.bundle")));
  assert.ok(
    cycle.commands.some((c) => c.endsWith("merge --no-edit newer-upstream")),
  );
});

test("delivery pushes only the reviewed commit and keeps one draft pull request up to date", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-delivery-"));
  const workId = "delivery-work";
  const head = "b".repeat(40);
  mkdirSync(join(root, workId, "repo", ".git"), { recursive: true });
  const originalFetch = globalThis.fetch;
  const requests: { method: string; url: string; body?: any }[] = [];
  let existing: unknown[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method: init.method || "GET", url: String(url), body });
    assert.equal(
      (init.headers as Record<string, string>).Authorization,
      "Bearer fixture-token",
    );
    if (String(url).includes("/pulls?state=open"))
      return new Response(JSON.stringify(existing));
    if (String(url).endsWith("/graphql"))
      return new Response(JSON.stringify({ data: {} }));
    return new Response(
      JSON.stringify({
        number: 7,
        node_id: "PR_7",
        html_url: "https://github.com/owner/repo/pull/7",
        draft: true,
      }),
    );
  }) as typeof fetch;
  const context = (reviewedCommit = head) =>
    ({
      work: {
        id: workId,
        title: "Rename the flag",
        description: "Rename the confusing flag.",
        plan: "1. Rename it",
        headCommit: head,
        reviewedCommit,
      },
      repository: {
        remote: "https://github.com/owner/repo",
        defaultBranch: "main",
      },
      pullRequestNotes: {
        implementation: [
          "Renamed the flag. Read server/app.ts closely.",
          "Kept the old flag as an alias, as the review asked. Review [app](/repo/server/app.ts:12).",
        ],
        review: "No remaining issues.",
      },
    }) as unknown as Job["context"];
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture-image",
    deliveryToken: "fixture-token",
  };
  const run = (id: string): Job["run"] => ({
    ...entity(id),
    projectId: "workspace",
    workItemId: workId,
    role: "delivery",
    harness: "system",
    model: "system",
    effort: "",
    status: "running",
    attempt: 1,
    checkpoint: "",
    output: "",
  });
  try {
    const commands: string[] = [];
    const fakeDocker: typeof command = async (_executable, args) => {
      commands.push(args.join(" "));
      if (args[0] === "inspect") return { code: 1, stdout: "", stderr: "" };
      if (args.includes("rev-parse"))
        return { code: 0, stdout: head, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    await assert.rejects(
      executeJob(
        { run: run("unreviewed"), context: context("c".repeat(40)) },
        config,
        fakeDocker,
      ),
      /reviewed current commit/,
    );
    assert.ok(!commands.some((c) => c.includes("DELIVERY_HEAD=")));
    const created = await executeJob(
      { run: run("first"), context: context() },
      config,
      fakeDocker,
    );
    assert.equal(created.status, "succeeded");
    assert.equal(created.pullRequest, "https://github.com/owner/repo/pull/7");
    assert.equal(created.pullRequestNumber, 7);
    assert.equal(created.headCommit, head);
    assert.ok(commands.some((c) => c.includes(`DELIVERY_HEAD=${head}`)));
    assert.ok(!commands.some((c) => c.includes("--force")));
    const opened = requests.find(
      (r) => r.method === "POST" && r.url.endsWith("/pulls"),
    )!;
    assert.equal(opened.body.draft, true);
    assert.equal(opened.body.head, `workspace/${workId}`);
    assert.match(opened.body.body, /Rename the confusing flag/);
    assert.match(
      opened.body.body,
      /## What changed\n\nRenamed the flag\. Read server\/app\.ts closely\.\n\n### Round 2\n\nKept the old flag as an alias/,
    );
    assert.match(
      opened.body.body,
      /## Independent review\n\nNo remaining issues\./,
    );
    assert.match(opened.body.body, /<summary>Approved plan<\/summary>/);
    const reviewLink = `[app](https://github.com/owner/repo/blob/${head}/server/app.ts#L12)`;
    assert.ok(opened.body.body.includes(reviewLink));
    // The next push updates the same pull request and makes it a draft again.
    requests.length = 0;
    existing = [
      {
        number: 7,
        node_id: "PR_7",
        html_url: "https://github.com/owner/repo/pull/7",
        draft: false,
      },
    ];
    await executeJob(
      { run: run("second"), context: context() },
      config,
      fakeDocker,
    );
    assert.ok(
      !requests.some((r) => r.method === "POST" && r.url.endsWith("/pulls")),
    );
    assert.ok(
      requests.some((r) => r.method === "PATCH" && r.url.endsWith("/pulls/7")),
    );
    assert.ok(
      requests
        .find((r) => r.method === "PATCH")!
        .body.body.includes(reviewLink),
    );
    const draft = requests.find((r) => r.url.endsWith("/graphql"))!;
    assert.match(draft.body.query, /convertPullRequestToDraft/);
    assert.equal(draft.body.variables.id, "PR_7");
    // Commits pushed by someone else are never overwritten.
    const rejected: typeof command = async (_executable, args) =>
      args.some((a) => a.startsWith("DELIVERY_HEAD="))
        ? { code: 1, stdout: "", stderr: " ! [rejected] (fetch first)" }
        : fakeDocker(_executable, args);
    await assert.rejects(
      executeJob({ run: run("third"), context: context() }, config, rejected),
      /has commits the workspace did not push/,
    );
    // A protected branch refuses the push for its own reason.
    const protectedBranch: typeof command = async (_executable, args) =>
      args.some((a) => a.startsWith("DELIVERY_HEAD="))
        ? {
            code: 1,
            stdout: "",
            stderr: " ! [remote rejected] (protected branch hook declined)",
          }
        : fakeDocker(_executable, args);
    await assert.rejects(
      executeJob(
        { run: run("fourth"), context: context() },
        config,
        protectedBranch,
      ),
      (error: Error) =>
        /protected branch hook declined/.test(error.message) &&
        !/did not push/.test(error.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stopped-state restoration retains documents, credentials, artifacts and unfinished execution identity", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-restore-"));
  const original = join(root, "original");
  const restored = join(root, "restored");
  mkdirSync(original);
  const store = new Store(join(original, "workspace.sqlite"));
  seed(store);
  const run = {
    ...entity("unfinished"),
    projectId: "workspace",
    role: "planning" as const,
    harness: "codex" as const,
    model: "test",
    effort: "high",
    status: "paused" as const,
    attempt: 1,
    sessionId: "native-session",
    checkpoint: "Preserved handover",
    output: "",
  };
  store.put("runs", run);
  const before = store.list("revisions");
  store.close();
  writeFileSync(
    join(original, "credentials.json"),
    '{"test-only":"synthetic-secret"}',
    { mode: 0o600 },
  );
  writeFileSync(join(original, "artifact.txt"), "A retained artifact");
  mkdirSync(join(original, "execution"));
  writeFileSync(join(original, "execution/checkpoint"), "Working state");
  cpSync(original, restored, { recursive: true });
  const copy = new Store(join(restored, "workspace.sqlite"));
  try {
    assert.deepEqual(copy.list("revisions"), before);
    assert.equal(
      copy.require("runs", "unfinished").sessionId,
      "native-session",
    );
    assert.equal(
      copy.require("runs", "unfinished").checkpoint,
      "Preserved handover",
    );
    for (const path of [
      "credentials.json",
      "artifact.txt",
      "execution/checkpoint",
    ])
      assert.equal(
        readFileSync(join(restored, path), "utf8"),
        readFileSync(join(original, path), "utf8"),
      );
    assert.equal(
      copy.db.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
  } finally {
    copy.close();
    rmSync(root, { recursive: true });
  }
});

test("streamed Claude events yield only the final result", () => {
  const claude = parseHarnessOutput(
    "claude",
    [
      { type: "system", subtype: "init", session_id: "s", model: "m" },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Interim note" }] },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", is_error: true }] },
      },
      { type: "result", result: "Final answer", is_error: false },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  );
  assert.equal(claude.output, "Final answer");
  assert.equal(claude.sessionId, "s");
  assert.equal(claude.actualModel, "m");
  assert.equal(claude.failed, false);
});

test("progress summaries describe actions and status messages, never tool output", () => {
  const events = (...list: unknown[]) =>
    list.map((event) => JSON.stringify(event)).join("\n");
  const claude = summarizeProgress(
    "claude",
    events(
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "I'll check the server. Then the tests." },
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/repo/server/app.ts" },
            },
            { type: "tool_use", name: "Grep", input: { pattern: "progress" } },
            {
              type: "tool_use",
              name: "Bash",
              input: { command: "npm test", description: "Run the tests" },
            },
          ],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", content: "secret file" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "# Final answer" }] },
      },
      { type: "result", result: "# Final answer" },
    ),
  );
  assert.deepEqual(claude, {
    steps: [
      "I'll check the server.",
      "Reading server/app.ts",
      "Searching for “progress”",
      "Run the tests",
    ],
    total: 4,
  });
  const command = (id: string, command: string) => ({
    type: "item.completed",
    item: {
      id,
      type: "command_execution",
      command,
      aggregated_output: "hidden",
    },
  });
  const codex = summarizeProgress(
    "codex",
    events(
      {
        type: "item.completed",
        item: {
          id: "0",
          type: "agent_message",
          text: "I’ll read the `context` first, then inspect the repository.",
        },
      },
      {
        type: "item.started",
        item: { id: "1", type: "command_execution", command: "rg foo" },
      },
      command("1", "rg foo"),
      command("2", "pwd && rg -n \"queue|worker\" -g '*.go' internal"),
      command("3", "nl -ba server/app.ts | sed -n '1,20p'"),
      command("4", "/bin/bash -lc 'rg --files | head -80'"),
      command("5", "git status --short"),
      command("6", "npm run build --silent"),
      { type: "item.started", item: { id: "7", type: "reasoning", text: "" } },
      {
        type: "item.completed",
        item: {
          id: "7",
          type: "reasoning",
          text: "**Inspecting worker** details",
        },
      },
      {
        type: "item.completed",
        item: { id: "8", type: "agent_message", text: "The answer" },
      },
      { type: "turn.completed" },
    ),
  );
  assert.deepEqual(codex.steps, [
    "I’ll read the context first, then inspect the repository.",
    "Searching for “foo”",
    "Searching for “queue|worker”",
    "Reading server/app.ts",
    "Listing files",
    "Checking git status",
    "Running npm run build",
    "Inspecting worker",
  ]);
  assert.equal(codex.total, 8);
  const many = summarizeProgress(
    "claude",
    Array.from({ length: 12 }, (_, index) =>
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: `f${index}` },
            },
          ],
        },
      }),
    ).join("\n"),
  );
  assert.equal(many.total, 12);
  assert.equal(many.steps.length, 8);
  assert.equal(many.steps.at(-1), "Reading f11");
});

test("progress carries the reply as it is written, until the turn ends", () => {
  const delta = (text: string) => ({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      delta: { type: "text_delta", text },
    },
  });
  const events = [
    { type: "stream_event", event: { type: "message_start" } },
    delta("Looking at "),
    delta("the plan"),
  ];
  const lines = (list: unknown[]) =>
    list.map((event) => JSON.stringify(event)).join("\n");
  assert.equal(
    summarizeProgress("claude", lines(events)).reply,
    "Looking at the plan",
  );
  assert.equal(
    summarizeProgress(
      "claude",
      lines([...events, { type: "result", result: "Done" }]),
    ).reply,
    undefined,
  );
  assert.equal(
    summarizeProgress(
      "codex",
      lines([
        {
          type: "item.completed",
          item: { id: "1", type: "agent_message", text: "Checking tests." },
        },
      ]),
    ).reply,
    "Checking tests.",
  );
});
