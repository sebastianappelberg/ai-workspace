import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import {
  createGitHubConnection,
  githubEnvironment,
  type GitHubRunner,
  type GitHubConnection,
} from "../server/github.ts";
import { createApp } from "../server/app.ts";
import { repositoryCloneError } from "../server/repository-clone.ts";

test("GitHub browser connection exposes only a device code and account, keeps credentials isolated and disconnects", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-github-"));
  const store = new Store();
  let finishLogin!: () => void;
  let logins = 0;
  const runner: GitHubRunner = async (args, env, _signal, output) => {
    assert.equal(env.HOME, env.GH_CONFIG_DIR);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.WORKER_TOKEN, undefined);
    assert.equal(statSync(env.HOME!).mode & 0o777, 0o700);
    if (args[1] === "login") {
      logins++;
      assert.ok(args.includes("--insecure-storage"));
      assert.ok(args.includes("--web"));
      output?.("First copy your one-time code: ABCD-");
      output?.("1234\n");
      await new Promise<void>((done) => {
        finishLogin = done;
      });
      return "Authenticated";
    }
    return "test-private-token";
  };
  const connection = createGitHubConnection(
    store,
    root,
    runner,
    async (_url, init) => {
      assert.equal(
        (init?.headers as Record<string, string>).Authorization,
        "Bearer test-private-token",
      );
      return Response.json({ login: "owner" });
    },
  );
  try {
    assert.equal(connection.connect().status, "awaiting_authorization");
    assert.equal(connection.status().userCode, "ABCD-1234");
    connection.connect();
    assert.equal(logins, 1);
    assert.equal(await connection.token(), undefined);
    finishLogin();
    for (let i = 0; i < 30 && connection.status().status !== "connected"; i++)
      await new Promise((done) => setImmediate(done));
    assert.deepEqual(connection.status(), {
      status: "connected",
      login: "owner",
    });
    assert.equal(await connection.token(), "test-private-token");
    assert.ok(
      !JSON.stringify(store.list("meta")).includes("test-private-token"),
    );
    const restored = createGitHubConnection(store, root, runner);
    assert.equal(restored.status().login, "owner");
    assert.equal(await restored.token(), "test-private-token");
    await connection.disconnect();
    assert.equal(await connection.token(), undefined);
    assert.equal(connection.status().status, "disconnected");
    assert.equal(githubEnvironment(root).OPENAI_API_KEY, undefined);
  } finally {
    await connection.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelled, failed and interrupted authorization cannot leave an account connected or expose CLI output", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-github-cancel-"));
  const store = new Store();
  const connection = createGitHubConnection(
    store,
    root,
    async (_args, _env, signal, output) => {
      output?.("First copy your one-time code: ABCD-5678");
      await new Promise<void>((_, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new Error("secret-output-must-not-leak")),
          { once: true },
        ),
      );
      return "";
    },
  );
  try {
    connection.connect();
    assert.equal(createGitHubConnection(store, root).status().status, "error");
    await connection.disconnect();
    assert.equal(connection.status().status, "disconnected");
    assert.equal(await connection.token(), undefined);
    assert.ok(!JSON.stringify(store.list("meta")).includes("secret-output"));
  } finally {
    await connection.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the trusted worker receives GitHub credentials; UI connection mutations require authentication and origin", async () => {
  const store = new Store();
  let connectCalls = 0;
  const connection: GitHubConnection = {
    status: () => ({ status: "connected", login: "owner" }),
    connect: () => {
      connectCalls++;
      return { status: "connecting" };
    },
    token: async () => "hidden-repo-token",
    disconnect: async () => {},
    stop: async () => {},
  };
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: "/tmp/github-api-unused",
    workerToken: "worker-secret",
  };
  const app = createApp(store, config, fetch, connection);
  const post = (path: string, headers: Record<string, string> = {}) =>
    app.request(config.origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
    });
  try {
    assert.equal((await post("/api/github/connect")).status, 403);
    assert.equal(
      (await post("/api/github/connect", { Origin: "https://other.example" }))
        .status,
      403,
    );
    assert.equal(
      (await post("/api/github/connect", { Origin: config.origin })).status,
      202,
    );
    assert.equal(connectCalls, 1);
    assert.equal(
      (await post("/api/worker/github/token", { Origin: config.origin }))
        .status,
      401,
    );
    const secret = await post("/api/worker/github/token", {
      Authorization: "Bearer worker-secret",
    });
    assert.equal(secret.headers.get("cache-control"), "no-store");
    assert.deepEqual(await secret.json(), { token: "hidden-repo-token" });
    const state = await (
      await app.request(config.origin + "/api/state")
    ).text();
    assert.ok(!state.includes("hidden-repo-token"));
    assert.ok(!state.includes("worker-secret"));
    const locked = createApp(
      store,
      { ...config, devAuth: false },
      fetch,
      connection,
    );
    assert.equal(
      (
        await locked.request(config.origin + "/api/github/connect", {
          method: "POST",
          headers: {
            Origin: config.origin,
            "Content-Type": "application/json",
          },
          body: "{}",
        })
      ).status,
      401,
    );
  } finally {
    store.close();
  }
});

test("clone failures distinguish GitHub authorization from container errors and redact credentials", () => {
  assert.match(
    repositoryCloneError(
      new Error(
        "fatal: could not read Password for https://github.com: terminal prompts disabled",
      ),
    ),
    /Connect GitHub/,
  );
  const privateError = repositoryCloneError(
    new Error(
      "Authentication failed https://secret@github.com ghp_hidden private-token",
    ),
    "private-token",
  );
  assert.match(privateError, /permissions/);
  assert.ok(!privateError.includes("private-token"));
  assert.ok(!privateError.includes("ghp_hidden"));
  assert.ok(!privateError.includes("secret@"));
  assert.match(
    repositoryCloneError(new Error("Cannot connect to the Docker daemon")),
    /Docker and the agent image/,
  );
  assert.match(
    repositoryCloneError(
      new Error("fatal: ref refs/remotes/origin/HEAD is not a symbolic ref"),
    ),
    /initial commit/,
  );
});
