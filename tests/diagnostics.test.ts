import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { buildContext, claimRun } from "../server/workflow.ts";
import { projectDiagnostics } from "../server/diagnostics.ts";
import { repositoryCloneError } from "../server/repository-clone.ts";

test("diagnostics expose scoped failure evidence without worker leases, account credentials or other project data", () => {
  const store = new Store();
  createApp(store, {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: "/tmp/unused-diagnostics",
  });
  const failed = {
    ...entity("failed-run"),
    projectId: "workspace",
    role: "repository_setup" as const,
    harness: "codex" as const,
    model: "test",
    effort: "high",
    status: "failed" as const,
    attempt: 1,
    checkpoint: "private-checkpoint",
    output:
      'cannot exec /tmp/askpass: Permission denied\nAuthorization: Bearer sensitive-header\nDELIVERY_TOKEN=private-token\n{"access_token":"private-json-token"}\nghp_privategithubtoken',
    leaseToken: "private-lease",
  };
  store.put("runs", failed);
  store.put("runs", {
    ...failed,
    id: "other-run",
    projectId: "everyday",
    output: "other-project-secret",
  });
  store.put("meta", {
    ...entity("github:credential"),
    value: "private-account",
  });
  try {
    const diagnostics = projectDiagnostics(store, "workspace", failed.id);
    assert.equal(diagnostics.selectedRun?.id, failed.id);
    assert.match(diagnostics.selectedRun!.output, /Permission denied/);
    const serialized = JSON.stringify(diagnostics);
    for (const secret of [
      "private-token",
      "private-json-token",
      "private-lease",
      "private-checkpoint",
      "private-account",
      "other-project-secret",
      "sensitive-header",
      "ghp_privategithubtoken",
    ])
      assert.ok(!serialized.includes(secret), secret);
    assert.throws(
      () => projectDiagnostics(store, "workspace", "other-run"),
      /another project/,
    );
    const message =
      "fatal: cannot exec '/tmp/askpass': Permission denied\nfatal: could not read Password for 'https://github.com': terminal prompts disabled";
    assert.match(
      repositoryCloneError(new Error(message), "synthetic"),
      /credential helper could not run/,
    );
    assert.ok(
      !repositoryCloneError(new Error(message), "synthetic").includes(
        "GitHub denied",
      ),
    );
  } finally {
    store.close();
  }
});

test("investigation creates one conversation with captured evidence and refreshes project diagnostics for the agent", async () => {
  const store = new Store();
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: "/tmp/unused-diagnostics",
  };
  const app = createApp(store, config);
  const settings = store.require("settings", "settings");
  settings.roles.conversation.model = "test-model";
  store.put("settings", settings);
  const failed = store.put("runs", {
    ...entity("failed-run"),
    projectId: "workspace",
    role: "repository_setup",
    harness: "codex",
    model: "test",
    effort: "high",
    status: "failed",
    attempt: 1,
    checkpoint: "",
    output: "Credential helper permission denied",
  });
  const post = () =>
    app.request(`${config.origin}/api/runs/${failed.id}/investigate`, {
      method: "POST",
      headers: { Origin: config.origin, "Content-Type": "application/json" },
      body: "{}",
    });
  try {
    const response = await post();
    assert.equal(response.status, 201);
    const conv = await response.json();
    assert.equal((await (await post()).json()).id, conv.id);
    assert.equal(
      store.list("runs").filter((r) => r.conversationId === conv.id).length,
      1,
    );
    const message = store
      .list("messages")
      .find((m) => m.conversationId === conv.id)!;
    assert.match(message.content, /attached source evidence/);
    assert.deepEqual(
      conv.sources.map((s: { kind: string; id: string }) => [s.kind, s.id]),
      [["run", failed.id]],
    );
    assert.match(
      conv.sources[0].evidence,
      /Credential helper permission denied/,
    );
    store.put("runs", { ...failed, output: "Updated failure evidence" });
    const job = claimRun(store)!;
    assert.equal(job.run.role, "conversation");
    assert.equal(job.context.repository, undefined);
    assert.equal(
      job.context.diagnostics?.selectedRun?.output,
      "Updated failure evidence",
    );
    // The captured snapshot is frozen; diagnostics above stay current.
    assert.match(
      job.context.sources[0].evidence,
      /Credential helper permission denied/,
    );
    const other = store.put("conversations", {
      ...entity(),
      projectId: "everyday",
      title: "Other project",
      diagnosticRunId: failed.id,
    });
    assert.throws(
      () =>
        buildContext(store, {
          ...job.run,
          conversationId: other.id,
          projectId: "everyday",
        }),
      /another project/,
    );
    const diagnostics = await app.request(
      `${config.origin}/api/projects/workspace/diagnostics`,
    );
    assert.equal(diagnostics.headers.get("cache-control"), "no-store");
    assert.equal((await diagnostics.json()).selectedRun, undefined);
    const locked = createApp(store, { ...config, devAuth: false });
    assert.equal(
      (
        await locked.request(
          `${config.origin}/api/projects/workspace/diagnostics`,
        )
      ).status,
      401,
    );
  } finally {
    store.close();
  }
});
