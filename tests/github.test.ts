import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/store.ts";
import { createGitHubConnection, type GitHubRunner } from "../server/github.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, fail) => {
    const abort = () => fail(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    promise
      .then(done, fail)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
function setup() {
  const directory = mkdtempSync(resolve(tmpdir(), "workbench-github-"));
  const store = new Store(),
    login = deferred<void>(),
    profile = deferred<Response>();
  let emit: ((chunk: string) => void) | undefined;
  const runner: GitHubRunner = async (args, _env, signal, output) => {
    if (args[1] === "login") {
      emit = output;
      await abortable(login.promise, signal);
      return "";
    }
    return "synthetic-private-credential";
  };
  const github = createGitHubConnection(
    store,
    directory,
    runner,
    async (_input, init) => abortable(profile.promise, init!.signal!),
  );
  return {
    store,
    github,
    login,
    profile,
    emit: (chunk: string) => emit?.(chunk),
    async cleanup() {
      await github.stop();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
test("GitHub progress commits durable events immediately, including verification and completion", async () => {
  const f = setup();
  const observed: string[] = [];
  f.store.listeners.add(() => {
    const event = f.store.events(0).at(-1)!;
    const saved = JSON.parse(f.store.get("meta", "github:status")!.value);
    assert.deepEqual(
      event.data,
      saved,
      "state and event are visible together after commit",
    );
    observed.push(saved.status);
  });
  try {
    assert.equal(f.github.connect().status, "connecting");
    f.emit("First copy your code: ABCD-");
    assert.equal(f.github.status().status, "connecting");
    f.emit("1234\n");
    assert.equal(f.github.status().userCode, "ABCD-1234");
    f.emit("Waiting for browser authorization\n");
    assert.equal(
      f.store.events(0).length,
      2,
      "repeated CLI output does not duplicate the code event",
    );
    f.login.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.github.status().status, "verifying");
    f.profile.resolve(Response.json({ login: "fixture-owner" }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.github.status(), {
      status: "connected",
      login: "fixture-owner",
    });
    assert.deepEqual(observed, [
      "connecting",
      "awaiting_authorization",
      "verifying",
      "connected",
    ]);
    assert.ok(f.store.get("meta", "github:credential"));
    assert.ok(
      !JSON.stringify(f.store.events(0)).includes(
        "synthetic-private-credential",
      ),
    );
  } finally {
    await f.cleanup();
  }
});
test("cancelling GitHub verification publishes disconnection and rejects a late account response", async () => {
  const f = setup();
  try {
    f.github.connect();
    f.emit("ABCD-1234");
    f.login.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.github.status().status, "verifying");
    await f.github.disconnect();
    f.profile.resolve(Response.json({ login: "late-owner" }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.github.status(), { status: "disconnected" });
    assert.equal(f.store.get("meta", "github:credential"), undefined);
    assert.equal(
      (f.store.events(0).at(-1)!.data as any).status,
      "disconnected",
    );
  } finally {
    await f.cleanup();
  }
});
test("GitHub repositories list every page for the connected account and drop malformed entries", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "workbench-github-"));
  const store = new Store();
  const requests: { url: string; authorization: string | null }[] = [];
  const page = (n: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      full_name: `owner/repo-${n}-${i}`,
      html_url: `https://github.com/owner/repo-${n}-${i}`,
      private: i === 0,
      description: i === 0 ? "First" : null,
      pushed_at: "2026-10-01T00:00:00Z",
    }));
  const github = createGitHubConnection(
    store,
    directory,
    async (args) => (args[1] === "login" ? "" : "synthetic-private-credential"),
    async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("Authorization"),
      });
      if (url.endsWith("/user")) return Response.json({ login: "owner" });
      const n = Number(new URL(url).searchParams.get("page"));
      return Response.json(
        n === 1
          ? page(1, 100)
          : [
              ...page(2, 2),
              { full_name: "../escape", html_url: "https://example.com/x" },
              {
                full_name: "owner/elsewhere",
                html_url: "https://example.com/owner/elsewhere",
              },
            ],
      );
    },
  );
  try {
    await assert.rejects(github.repositories(), /Connect GitHub/);
    github.connect();
    while (github.status().status !== "connected")
      await new Promise((done) => setImmediate(done));
    const repositories = await github.repositories();
    assert.equal(repositories.length, 102);
    assert.deepEqual(repositories[0], {
      name: "owner/repo-1-0",
      remote: "https://github.com/owner/repo-1-0",
      private: true,
      description: "First",
      pushedAt: "2026-10-01T00:00:00Z",
    });
    assert.equal(repositories[1].description, undefined);
    const listed = requests.filter((r) => r.url.includes("/user/repos"));
    assert.deepEqual(
      listed.map((r) => new URL(r.url).searchParams.get("page")),
      ["1", "2"],
    );
    assert.ok(
      listed.every(
        (r) => r.authorization === "Bearer synthetic-private-credential",
      ),
    );
  } finally {
    await github.stop();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
