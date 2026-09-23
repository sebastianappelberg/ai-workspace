import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import {
  claimRun,
  completeRun,
  buildContext,
  workAction,
} from "../server/workflow.ts";
import {
  githubRepository,
  parseRepositoryDiscovery,
} from "../server/repositories.ts";
import {
  repositoryCloneScript,
  repositoryCloneEnvironment,
} from "../server/repository-clone.ts";
import { command, executeJob, type Job } from "../server/execution.ts";
import { entity } from "../server/store.ts";

function fixture() {
  const store = new Store();
  const app = createApp(store, {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: "/tmp/unused-repository-test",
  });
  const post = (path: string, data: unknown) =>
    app.request(`http://localhost:3080${path}`, {
      method: "POST",
      headers: {
        Origin: "http://localhost:3080",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(data),
    });
  const models = () => {
    const settings = store.require("settings", "settings");
    settings.roles.planning.model = "synthetic-planner";
    store.put("settings", settings);
  };
  return { store, post, models };
}
const discovered = {
  path: "/managed/repo",
  defaultBranch: "develop",
  verification: ["npm ci", "npm test"],
  summary: "package.json and CI define npm ci followed by tests.",
};

test("GitHub references normalize and reject credentials, paths, unsupported hosts and argument injection", () => {
  for (const value of [
    "owner/repo",
    "https://github.com/owner/repo.git/",
    "git@github.com:owner/repo.git",
  ])
    assert.deepEqual(githubRepository(value), {
      name: "repo",
      remote: "https://github.com/owner/repo",
    });
  for (const value of [
    "../repo",
    "owner/..",
    "https://github.com/owner/repo/tree/main",
    "https://token@github.com/owner/repo",
    "https://evil.example/owner/repo",
    "/local/repo",
    "-x/repo",
    "owner/repo?token=secret",
    "owner/repo;echo pwned",
  ])
    assert.throws(() => githubRepository(value));
});

test("one-field connection waits for a model, discovers settings without a work item, and retains selected context", async () => {
  const s = fixture();
  try {
    const before = s.store.list("workItems").length;
    const response = await s.post("/api/repositories", {
      projectId: "workspace",
      remote: "owner/repo.git",
    });
    assert.equal(response.status, 201);
    const repo = await response.json();
    assert.equal(repo.name, "repo");
    assert.equal(repo.path, "");
    assert.equal(claimRun(s.store), null);
    assert.equal(
      (
        await s.post("/api/repositories", {
          projectId: "everyday",
          remote: "https://github.com/OWNER/REPO",
        })
      ).status,
      409,
    );
    s.store.put("workItems", {
      ...s.store.require("workItems", "first-improvement"),
      repositoryId: repo.id,
    });
    assert.throws(
      () => workAction(s.store, "first-improvement", "plan"),
      /setup must finish/,
    );
    s.models();
    const job = claimRun(s.store)!;
    assert.equal(job.run.role, "repository_setup");
    assert.equal(job.run.model, "synthetic-planner");
    assert.equal(job.run.workItemId, undefined);
    assert.equal(job.context.repository?.id, repo.id);
    assert.deepEqual(job.context.documents, []);
    assert.deepEqual(job.context.messages, []);
    assert.throws(
      () => buildContext(s.store, { ...job.run, projectId: "everyday" }),
      /context mismatch/,
    );
    const result = {
      status: "succeeded" as const,
      output: discovered.summary,
      repositorySetup: discovered,
      actualModel: "reported-model",
    };
    completeRun(s.store, job.run.id, job.run.leaseToken!, result);
    completeRun(s.store, job.run.id, job.run.leaseToken!, result);
    assert.equal(s.store.require("repositories", repo.id).setupStatus, "ready");
    assert.deepEqual(
      s.store.require("repositories", repo.id).verification,
      discovered.verification,
    );
    assert.equal(s.store.list("workItems").length, before);
    assert.equal(s.store.list("runs").length, 1);
    assert.equal(
      s.store.require("runs", job.run.id).actualModel,
      "reported-model",
    );
    workAction(s.store, "first-improvement", "plan");
  } finally {
    s.store.close();
  }
});

test("ambiguous discovery asks for guidance and creates a fresh setup run with the owner's answer", async () => {
  const s = fixture();
  try {
    s.models();
    const repo = await (
      await s.post("/api/repositories", {
        projectId: "workspace",
        remote: "owner/monorepo",
      })
    ).json();
    const first = claimRun(s.store)!;
    completeRun(s.store, first.run.id, first.run.leaseToken!, {
      status: "succeeded",
      output: "Choose app",
      repositorySetup: {
        ...discovered,
        verification: [],
        question: "Should checks cover the web app or the mobile app?",
      },
    });
    assert.equal(
      s.store.require("repositories", repo.id).setupStatus,
      "needs_input",
    );
    assert.equal(
      s.store.list("attention").filter((a) => !a.resolvedAt).length,
      1,
    );
    assert.equal(
      (
        await s.post(`/api/repositories/${repo.id}/setup`, {
          guidance: "The web app only",
        })
      ).status,
      201,
    );
    const next = claimRun(s.store)!;
    assert.notEqual(next.run.id, first.run.id);
    assert.equal(next.context.repository?.id, repo.id);
    assert.match(next.context.handover, /The web app only/);
    assert.equal(
      s.store.list("attention").filter((a) => !a.resolvedAt).length,
      0,
    );
    completeRun(s.store, next.run.id, next.run.leaseToken!, {
      status: "succeeded",
      output: "Discovered",
      repositorySetup: discovered,
    });
    assert.equal(s.store.require("repositories", repo.id).setupStatus, "ready");
    assert.equal(
      (
        await s.post(`/api/repositories/${repo.id}/setup`, {
          guidance: "Change it",
        })
      ).status,
      409,
    );
  } finally {
    s.store.close();
  }
});

test("interrupted and quota-paused setup resumes the same run without blocking unrelated repositories", async () => {
  const s = fixture();
  try {
    s.models();
    await s.post("/api/repositories", {
      projectId: "workspace",
      remote: "owner/first",
    });
    const first = claimRun(s.store)!;
    s.store.put("runs", { ...first.run, leaseUntil: "2000-01-01T00:00:00Z" });
    assert.equal(claimRun(s.store), null);
    assert.equal(s.store.require("runs", first.run.id).status, "paused");
    assert.equal(
      s.store.list("attention").filter((a) => !a.resolvedAt).length,
      1,
    );
    await s.post("/api/repositories", {
      projectId: "everyday",
      remote: "owner/second",
    });
    assert.equal(
      (await s.post(`/api/runs/${first.run.id}/resume`, {})).status,
      200,
    );
    const resumed = claimRun(s.store)!;
    assert.equal(resumed.run.id, first.run.id);
    assert.notEqual(resumed.run.leaseToken, first.run.leaseToken);
    assert.throws(
      () =>
        completeRun(s.store, first.run.id, first.run.leaseToken!, {
          status: "succeeded",
          output: "old",
          repositorySetup: discovered,
        }),
      /Stale/,
    );
    completeRun(s.store, resumed.run.id, resumed.run.leaseToken!, {
      status: "paused",
      output: "Quota exhausted",
      retryAt: "2000-01-01T00:00:00Z",
      sessionId: "native-session",
    });
    const quotaResumed = claimRun(s.store)!;
    assert.equal(quotaResumed.run.id, first.run.id);
    assert.equal(quotaResumed.run.sessionId, "native-session");
    assert.throws(() =>
      completeRun(s.store, quotaResumed.run.id, quotaResumed.run.leaseToken!, {
        status: "succeeded",
        output: "No settings",
      }),
    );
    assert.equal(s.store.require("runs", first.run.id).status, "running");
    completeRun(s.store, quotaResumed.run.id, quotaResumed.run.leaseToken!, {
      status: "succeeded",
      output: "Discovered",
      repositorySetup: discovered,
    });
    assert.equal(claimRun(s.store)?.context.repository?.name, "second");
  } finally {
    s.store.close();
  }
});

test("discovery output fails closed instead of silently accepting missing checks", () => {
  assert.throws(() => parseRepositoryDiscovery("Use npm test"));
  assert.throws(() =>
    parseRepositoryDiscovery('{"verification":[],"summary":"No tests found"}'),
  );
  assert.throws(() =>
    parseRepositoryDiscovery('{"verification":[""],"summary":"Empty command"}'),
  );
  const parsed = parseRepositoryDiscovery(
    '```json\n{"verification":[],"summary":"Two independent apps","question":"Which app?","path":"/untrusted"}\n```',
  );
  assert.equal(parsed.question, "Which app?");
  assert.equal("path" in parsed, false);
});

test("setup executor replaces interrupted clones, isolates discovery, and replays a saved result without another invocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-setup-executor-"));
  const repositoryRoot = join(root, "repositories");
  const repo = join(repositoryRoot, "repo-id");
  const credentials = join(root, "codex-auth.json");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(
    join(repo, "partial-clone"),
    "Interrupted clone must not be reused",
  );
  writeFileSync(
    credentials,
    JSON.stringify({ tokens: { access_token: "synthetic-subscription" } }),
  );
  const run: Job["run"] = {
    ...entity("setup-run"),
    repositoryId: "repo-id",
    projectId: "workspace",
    role: "repository_setup",
    harness: "codex",
    model: "selected-model",
    effort: "high",
    status: "running",
    attempt: 1,
    checkpoint: "",
    output: "",
  };
  const job: Job = {
    run,
    context: {
      project: {
        ...entity("workspace"),
        name: "Workspace",
        description: "",
        direction: "",
        color: "#ffffff",
        links: [],
      },
      work: undefined,
      conversation: undefined,
      documents: [],
      messages: [],
      dependencyCommits: [],
      handover: "",
      diagnostics: undefined,
      repository: {
        ...entity("repo-id"),
        projectId: "workspace",
        name: "repo",
        path: "",
        remote: "https://github.com/owner/repo",
        defaultBranch: "",
        verification: [],
        setupStatus: "pending",
      },
    },
  };
  let calls = 0,
    cloneCalls = 0;
  const fakeDocker: typeof command = async (executable, args) => {
    calls++;
    assert.equal(executable, "docker");
    if (args[0] === "inspect" && !args.includes("{{.State.ExitCode}}"))
      return { code: 1, stdout: "", stderr: "No such container" };
    if (args.includes(repositoryCloneScript)) {
      cloneCalls++;
      assert.ok(!existsSync(join(repo, "partial-clone")));
      assert.ok(args.includes("DELIVERY_TOKEN=private-clone-token"));
      mkdirSync(join(repo, ".git"));
    }
    if (args[0] === "create") {
      assert.ok(args.includes(`type=bind,src=${repo},dst=/repo,readonly`));
      assert.ok(!args.join(" ").includes("private-clone-token"));
      assert.ok(!args.join(" ").includes("DELIVERY_TOKEN"));
      assert.ok(args.includes("selected-model"));
    }
    if (args[0] === "logs")
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: JSON.stringify({
              verification: ["npm test"],
              summary: "package.json defines the test script.",
              path: "/agent-cannot-pick-storage",
              defaultBranch: "agent-cannot-pick-branch",
            }),
          },
        }),
      };
    return {
      code: 0,
      stderr: "",
      stdout: args.includes("symbolic-ref") ? "origin/develop" : "0",
    };
  };
  const config = {
    root: join(root, "executions"),
    repositoryRoot,
    image: "fixture-image",
    codexAuthFile: credentials,
    deliveryToken: "private-clone-token",
  };
  try {
    const result = await executeJob(job, config, fakeDocker);
    assert.equal(result.status, "succeeded");
    assert.equal(result.repositorySetup?.path, repo);
    assert.equal(result.repositorySetup?.defaultBranch, "develop");
    assert.equal(cloneCalls, 1);
    assert.ok(existsSync(`${repo}.workspace-clone-ready`));
    const callsBeforeReplay = calls;
    assert.deepEqual(
      await executeJob(job, config, fakeDocker),
      JSON.parse(JSON.stringify(result)),
    );
    assert.equal(calls, callsBeforeReplay);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed clone preserves the remote default branch and does not run repository scripts or retain credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-clone-"));
  const source = join(root, "source"),
    checkout = join(root, "checkout");
  const run = async (...args: string[]) => {
    const result = await command("git", args, { cwd: source });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    mkdirSync(source);
    mkdirSync(checkout);
    await run("init", "-b", "develop");
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({
        scripts: { postinstall: `touch ${join(root, "unexpected")}` },
      }),
    );
    await run("add", ".");
    await run(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-m",
      "Fixture",
    );
    const script = repositoryCloneScript
      .replaceAll("/tmp/source.git", join(root, "source.git"))
      .replaceAll("/tmp/askpass", join(root, "askpass"))
      .replaceAll("/repo", checkout);
    const result = await command("sh", ["-eu", "-c", script], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        CLONE_REMOTE: source,
        SOURCE_REMOTE: "https://github.com/fixture/repo",
        DELIVERY_TOKEN: "never-store-this-secret",
      },
    });
    assert.equal(result.code, 0, result.stderr);
    const branch = await command(
      "git",
      ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      { cwd: checkout },
    );
    assert.equal(branch.stdout.trim(), "origin/develop");
    const config = readFileSync(join(checkout, ".git/config"), "utf8");
    assert.match(config, /https:\/\/github.com\/fixture\/repo/);
    assert.ok(!config.includes("never-store-this-secret"));
    assert.ok(!existsSync(join(root, "unexpected")));
    assert.ok(!existsSync(join(root, "askpass")));
    assert.ok(
      repositoryCloneEnvironment("https://github.com/fixture/repo").includes(
        "DELIVERY_TOKEN=",
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
