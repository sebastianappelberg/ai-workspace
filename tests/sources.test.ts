import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { extractActionBlocks } from "../server/actions.ts";
import {
  claimRun,
  completeRun,
  enqueue,
  workAction,
  type RunResult,
} from "../server/workflow.ts";
import type { Run, RunRole } from "../shared/types.ts";

const config = {
  origin: "http://localhost:3080",
  devAuth: true,
  dataDir: "/tmp/unused-sources",
};
const base = "a".repeat(40),
  head = "b".repeat(40);

function setup() {
  const store = new Store();
  const app = createApp(store, config);
  const settings = store.require("settings", "settings");
  for (const role of Object.values(settings.roles))
    role.model = `${role.harness}-test`;
  store.put("settings", settings);
  store.put("repositories", {
    ...entity("repo"),
    projectId: "workspace",
    name: "Workspace",
    path: "/selected/repo",
    remote: "https://github.com/example/workspace",
    defaultBranch: "main",
    verification: [],
  });
  const request = async (path: string, body?: unknown) => {
    const response = await app.request(`${config.origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Origin: config.origin, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return { store, request };
}
function failedRun(store: Store, fields: Partial<Run> = {}) {
  return store.put("runs", {
    ...entity(),
    projectId: "workspace",
    role: "plan_review",
    harness: "claude",
    model: "claude-test",
    effort: "high",
    status: "failed",
    attempt: 1,
    checkpoint: "",
    output:
      "Error: Input must be provided either through stdin or as a prompt argument\nDELIVERY_TOKEN=private-token ghp_privategithubtoken",
    ...fields,
  });
}
function finish(store: Store, role: RunRole, result: Partial<RunResult> = {}) {
  const claimed = claimRun(store);
  assert.ok(claimed, `Expected claim for ${role}`);
  assert.equal(claimed.run.role, role);
  completeRun(store, claimed.run.id, claimed.run.leaseToken!, {
    status: "succeeded",
    output: `${role} complete`,
    ...result,
  });
  return claimed;
}

test("Fix on a failure creates one planning work item with redacted, frozen evidence", async () => {
  const { store, request } = setup();
  try {
    const run = failedRun(store);
    const fix = await request("/api/work-items", {
      sources: [{ kind: "run", id: run.id }],
      start: "plan",
    });
    assert.equal(fix.status, 201);
    assert.equal(fix.body.status, "planning");
    assert.equal(fix.body.repositoryId, "repo");
    assert.equal(fix.body.notice, undefined);
    assert.match(fix.body.title, /^Fix: Plan review failed/);
    const [source] = fix.body.sources;
    assert.deepEqual([source.kind, source.id], ["run", run.id]);
    assert.match(source.evidence, /Input must be provided/);
    for (const secret of ["private-token", "ghp_privategithubtoken"])
      assert.ok(!JSON.stringify(fix.body).includes(secret), secret);
    // Repeated clicks return the open item instead of duplicating work.
    const again = await request("/api/work-items", {
      sources: [{ kind: "run", id: run.id }],
      start: "plan",
    });
    assert.equal(again.body.id, fix.body.id);
    assert.equal(
      store.list("workItems").filter((w) => w.sources?.length).length,
      1,
    );
    const job = claimRun(store)!;
    assert.equal(job.run.role, "planning");
    assert.match(job.context.sources[0].evidence, /Input must be provided/);
    const copied = await request(`/api/sources/run/${run.id}`);
    assert.match(copied.body.markdown, /Plan review failed/);
    assert.ok(!copied.body.markdown.includes("private-token"));
    assert.equal((await request("/api/sources/bogus/x")).status, 400);
  } finally {
    store.close();
  }
});

test("a fix without a ready repository stays a draft and explains why", async () => {
  const { store, request } = setup();
  try {
    const run = failedRun(store, { projectId: "everyday" });
    const fix = await request("/api/work-items", {
      sources: [{ kind: "run", id: run.id }],
      start: "plan",
    });
    assert.equal(fix.status, 201);
    assert.equal(fix.body.status, "draft");
    assert.match(fix.body.notice, /Select one repository/);
    assert.equal(
      (
        await request("/api/work-items", {
          projectId: "workspace",
          sources: [{ kind: "run", id: run.id }],
        })
      ).status,
      409,
    );
  } finally {
    store.close();
  }
});

test("monitor incidents become production-gated fixes through their attention item", async () => {
  const { store, request } = setup();
  try {
    const monitor = store.put("monitors", {
      ...entity("monitor"),
      projectId: "workspace",
      name: "Homepage",
      kind: "http",
      url: "https://example.com/health",
      timezone: "UTC",
      graceSeconds: 60,
      maxRuntimeSeconds: 60,
      intervalSeconds: 300,
      status: "failing",
      consecutiveFailures: 2,
      enabled: true,
    });
    store.put("observations", {
      ...entity(),
      monitorId: monitor.id,
      event: "failure",
      output: "HTTP 503 upstream unavailable",
    });
    const incident = store.put("attention", {
      ...entity(),
      projectId: "workspace",
      kind: "incident",
      subjectId: monitor.id,
      title: "Homepage: failing",
      detail: "Two consecutive failures",
    });
    const fix = await request("/api/work-items", {
      sources: [{ kind: "attention", id: incident.id }],
      start: "implement",
    });
    assert.equal(fix.body.productionChange, true);
    assert.equal(fix.body.status, "draft");
    assert.match(fix.body.notice, /reviewed plan/);
    assert.match(fix.body.sources[0].evidence, /HTTP 503 upstream/);
    const legacy = await request(`/api/monitors/${monitor.id}/investigate`, {});
    assert.equal(legacy.body.productionChange, true);
    assert.match(legacy.body.sources[0].evidence, /HTTP 503 upstream/);
  } finally {
    store.close();
  }
});

test("conversation replies create linked drafts from work-item blocks", async () => {
  const { store, request } = setup();
  try {
    const conv = await request("/api/conversations", {
      projectId: "workspace",
      title: "Plan review failures",
      message: "Make the argument fix a work item.",
    });
    assert.equal(conv.body.repositoryId, "repo");
    const reply = [
      "The prompt is consumed by a variadic flag.",
      "```work-item",
      JSON.stringify({
        title: "Terminate Claude options before the prompt",
        description: "Add -- before the prompt in harnessArgs.",
      }),
      "```",
      "```work-item",
      "not json",
      "```",
    ].join("\n");
    finish(store, "conversation", { output: reply });
    const message = store
      .list("messages")
      .find((m) => m.runId && m.conversationId === conv.body.id)!;
    assert.equal(message.workItemIds?.length, 1);
    assert.ok(!message.content.includes("Terminate Claude options"));
    assert.match(message.content, /variadic flag/);
    assert.match(message.content, /not json/);
    const draft = store.require("workItems", message.workItemIds![0]);
    assert.equal(draft.status, "draft");
    assert.equal(draft.repositoryId, "repo");
    assert.equal(draft.description, "Add -- before the prompt in harnessArgs.");
    assert.deepEqual(
      draft.sources?.map((s) => [s.kind, s.id]),
      [["conversation", conv.body.id]],
    );
    assert.match(draft.sources![0].evidence, /Make the argument fix/);
    // Replies without blocks are stored verbatim.
    await request(`/api/conversations/${conv.body.id}/messages`, {
      content: "Thanks",
    });
    finish(store, "conversation", { output: "No action needed." });
    assert.equal(store.list("messages").filter((m) => m.workItemIds).length, 1);
  } finally {
    store.close();
  }
});

test("a rejected work-item block keeps the reply and explains the problem", () => {
  const { store } = setup();
  try {
    const conv = store.put("conversations", {
      ...entity(),
      projectId: "workspace",
      title: "Moving repository",
      repositoryId: "repo",
    });
    enqueue(store, "conversation", undefined, conv.id);
    const claimed = claimRun(store)!;
    // The repository moves while the agent is replying.
    store.put("repositories", {
      ...store.require("repositories", "repo"),
      projectId: "everyday",
    });
    completeRun(store, claimed.run.id, claimed.run.leaseToken!, {
      status: "succeeded",
      output:
        'Here is the change.\n```work-item\n{"title":"Ship it","description":"Do it"}\n```',
    });
    const message = store
      .list("messages")
      .find((m) => m.conversationId === conv.id)!;
    assert.equal(message.workItemIds, undefined);
    assert.match(message.content, /Here is the change\./);
    assert.match(message.content, /Could not create work item "Ship it"/);
    assert.equal(store.list("workItems").filter((w) => w.sources).length, 0);
  } finally {
    store.close();
  }
});

test("implementing directly skips planning and agents can pause to ask", () => {
  const { store } = setup();
  try {
    const work = store.put("workItems", {
      ...store.require("workItems", "first-improvement"),
      repositoryId: "repo",
    });
    workAction(store, work.id, "implement");
    assert.throws(() => workAction(store, work.id, "implement"), /draft/);
    const asked = finish(store, "implementation", {
      output: "I need a decision.",
      question: "Should the flag be removed or reordered?",
    });
    assert.equal(asked.context.work?.plan, "");
    let current = store.require("workItems", work.id);
    assert.equal(current.status, "paused");
    assert.equal(current.question, "Should the flag be removed or reordered?");
    assert.equal(store.require("runs", asked.run.id).status, "succeeded");
    assert.ok(
      store
        .list("attention")
        .some((a) => a.subjectId === work.id && /^Question:/.test(a.title)),
    );
    assert.throws(() => workAction(store, work.id, "resume"), /question/);
    assert.throws(() => workAction(store, work.id, "answer", " "), /empty/);
    workAction(store, work.id, "answer", "Reorder it.");
    current = store.require("workItems", work.id);
    assert.equal(current.question, undefined);
    assert.match(current.feedback!, /Reorder it\./);
    assert.ok(
      !store
        .list("attention")
        .some((a) => a.subjectId === work.id && !a.resolvedAt),
    );
    const resumed = finish(store, "implementation", {
      baseCommit: base,
      headCommit: head,
    });
    assert.notEqual(resumed.run.id, asked.run.id);
    assert.equal(resumed.run.checkpoint, "I need a decision.");
    assert.equal(store.require("workItems", work.id).status, "verifying");
  } finally {
    store.close();
  }
});

test("production changes cannot skip their reviewed plan", () => {
  const { store } = setup();
  try {
    const work = store.put("workItems", {
      ...store.require("workItems", "first-improvement"),
      repositoryId: "repo",
      productionChange: true,
    });
    assert.throws(
      () => workAction(store, work.id, "implement"),
      /reviewed plan/,
    );
    assert.throws(
      () => enqueue(store, "implementation", work),
      /approved plan/,
    );
  } finally {
    store.close();
  }
});

test("action blocks honor allowed types, JSON validation and the per-reply cap", () => {
  const block = (type: string, body: string) =>
    `\`\`\`${type}\n${body}\n\`\`\``;
  const item = (n: number) =>
    block("work-item", JSON.stringify({ title: `T${n}`, description: "D" }));
  const parsed = extractActionBlocks(
    [
      "Intro",
      item(1),
      item(2),
      item(3),
      item(4),
      block("question", "Why?"),
    ].join("\n"),
    ["work-item"],
  );
  assert.deepEqual(
    parsed["work-item"].map((w) => w.title),
    ["T1", "T2", "T3"],
  );
  assert.equal(parsed.question.length, 0);
  assert.match(parsed.text, /T4/);
  assert.match(parsed.text, /```question/);
  const question = extractActionBlocks(block("question", "Plain text?"), [
    "question",
  ]);
  assert.deepEqual(question.question, [{ question: "Plain text?" }]);
  assert.equal(question.text, "");
  const invalid = extractActionBlocks(block("work-item", '{"title":""}'), [
    "work-item",
  ]);
  assert.equal(invalid["work-item"].length, 0);
  assert.match(invalid.text, /work-item/);
});
