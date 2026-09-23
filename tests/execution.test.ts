import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  cpSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isolationArgs,
  harnessArgs,
  parseHarnessOutput,
  executeJob,
  reportedCodexModel,
  type Job,
} from "../server/execution.ts";
import { entity, Store } from "../server/store.ts";
import { seed } from "../server/seed.ts";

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
  assert.ok(!claude.includes("--fallback-model"));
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
