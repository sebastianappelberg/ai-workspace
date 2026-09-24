import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.ts";
import { command, executeJob } from "../server/execution.ts";
import { Store, entity } from "../server/store.ts";
import { buildContext, claimRun } from "../server/workflow.ts";

test("project conversations select the sole ready repository and reject a repository from another project", async () => {
  const store = new Store();
  const origin = "http://localhost:3080";
  const app = createApp(store, {
    origin,
    devAuth: true,
    dataDir: "/tmp/unused-conversation-repository-test",
  });
  const post = (path: string, body: unknown) =>
    app.request(`${origin}${path}`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const selected = store.put("repositories", {
    ...entity("selected"),
    projectId: "workspace",
    name: "selected",
    path: "/managed/selected",
    remote: "https://github.com/example/selected",
    defaultBranch: "main",
    verification: ["npm test"],
    setupStatus: "ready",
  });
  store.put("repositories", {
    ...selected,
    id: "pending",
    setupStatus: "pending",
  });
  store.put("repositories", {
    ...selected,
    id: "other-project",
    projectId: "everyday",
  });
  try {
    const created = await post("/api/conversations", {
      projectId: "workspace",
      title: "Architecture",
    });
    assert.equal(created.status, 201);
    const conversation = await created.json();
    assert.equal(conversation.repositoryId, selected.id);
    const settings = store.require("settings", "settings");
    settings.roles.conversation.model = "fixture-model";
    store.put("settings", settings);
    assert.equal(
      (
        await post(`/api/conversations/${conversation.id}/messages`, {
          content: "Describe the selected repository",
        })
      ).status,
      201,
    );
    const job = claimRun(store)!;
    assert.equal(job.run.role, "conversation");
    assert.equal(job.context.repository?.id, selected.id);
    const source = store
      .list("messages")
      .find((message) => message.conversationId === conversation.id)!;
    const documentResponse = await post("/api/documents", {
      projectId: "workspace",
      title: "Architecture",
      content: "# Architecture",
      sourceMessageIds: [source.id],
    });
    assert.equal(documentResponse.status, 201);
    const document = await documentResponse.json();
    assert.deepEqual(
      store
        .list("revisions")
        .find((revision) => revision.documentId === document.id)
        ?.sourceMessageIds,
      [source.id],
    );
    assert.equal(
      (
        await post("/api/documents", {
          projectId: "everyday",
          title: "Wrong sources",
          content: "# Wrong",
          sourceMessageIds: [source.id],
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await post("/api/conversations", {
          projectId: "workspace",
          title: "Wrong source",
          repositoryId: "other-project",
        })
      ).status,
      409,
    );
    store.put("conversations", {
      ...conversation,
      repositoryId: undefined,
    });
    assert.equal(buildContext(store, job.run).repository?.id, selected.id);
  } finally {
    store.close();
  }
});

test("conversation agent mounts the selected repository read-only without cloning or changing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-conversation-source-"));
  const repo = join(root, "managed", "source");
  const mountedRepo = realpathSync(root) + "/managed/source";
  const credentials = join(root, "auth.json");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(
    credentials,
    JSON.stringify({ tokens: { access_token: "fixture" } }),
  );
  let agentCreated = false;
  const fakeDocker: typeof command = async (executable, args) => {
    assert.equal(executable, "docker");
    if (args[0] === "inspect" && !args.includes("{{.State.ExitCode}}"))
      return { code: 1, stdout: "", stderr: "No such container" };
    if (args[0] === "create") {
      agentCreated = true;
      assert.ok(
        args.includes(`type=bind,src=${mountedRepo},dst=/repo,readonly`),
      );
    }
    if (args[0] === "run") {
      assert.ok(
        args.includes(`type=bind,src=${mountedRepo},dst=/repo,readonly`),
      );
      assert.ok(!args.includes("git init"));
    }
    if (args[0] === "logs")
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "Read repository files." },
        }),
      };
    return { code: 0, stderr: "", stdout: "0" };
  };
  try {
    const result = await executeJob(
      {
        run: {
          ...entity("conversation-run"),
          conversationId: "conversation-id",
          projectId: "workspace",
          role: "conversation",
          harness: "codex",
          model: "fixture-model",
          effort: "high",
          status: "running",
          attempt: 1,
          checkpoint: "",
          output: "",
        },
        context: {
          project: {
            ...entity("workspace"),
            name: "Workspace",
            description: "",
            direction: "",
            color: "#fff",
            links: [],
          },
          work: undefined,
          sources: [],
          conversation: {
            ...entity("conversation-id"),
            projectId: "workspace",
            title: "Architecture",
            repositoryId: "selected",
          },
          documents: [],
          messages: [],
          dependencyCommits: [],
          handover: "",
          diagnostics: undefined,
          repository: {
            ...entity("selected"),
            projectId: "workspace",
            name: "selected",
            path: repo,
            remote: "https://github.com/example/selected",
            defaultBranch: "main",
            verification: ["npm test"],
            setupStatus: "ready",
          },
        },
      },
      {
        root: join(root, "executions"),
        repositoryRoot: join(root, "managed"),
        image: "fixture-image",
        codexAuthFile: credentials,
      },
      fakeDocker,
    );
    assert.equal(result.status, "succeeded");
    assert.ok(agentCreated);
    assert.ok(existsSync(join(repo, ".git")));
    assert.ok(!existsSync(join(root, "executions", "conversation-id", "repo")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
