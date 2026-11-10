import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../server/store.ts";
import {
  createGitHubConnection,
  lastPage,
  type GitHubRunner,
} from "../server/github.ts";
import { remoteGitError } from "../server/git-credentials.ts";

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
      { status: saved.status },
      "state and event are visible together after commit; the event names only the status",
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
    // The one-time device code stays out of the durable event stream.
    assert.ok(!JSON.stringify(f.store.events(0)).includes("ABCD-1234"));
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
function listing(pages: number) {
  const directory = mkdtempSync(resolve(tmpdir(), "workbench-github-"));
  const store = new Store();
  const requests: { url: string; authorization: string | null }[] = [];
  let version = 0,
    inFlight = 0,
    maxInFlight = 0;
  const gate = { hold: false, release: () => {} };
  const page = (n: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      full_name: `owner/repo-${n}-${i}-v${version}`,
      html_url: `https://github.com/owner/repo-${n}-${i}-v${version}`,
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
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (gate.hold)
        await new Promise<void>((done) => {
          gate.release = done;
        });
      await new Promise((done) => setImmediate(done));
      inFlight--;
      const n = Number(new URL(url).searchParams.get("page"));
      // GitHub keeps the request's parameter order, so page sits mid-URL.
      const link = (page: number, rel: string) =>
        `<https://api.github.com/user/repos?sort=pushed&per_page=100&page=${page}&affiliation=owner,collaborator,organization_member>; rel="${rel}"`;
      const last = `${link(Math.min(n + 1, pages), "next")}, ${link(pages, "last")}`;
      return Response.json(
        n < pages
          ? page(n, 100)
          : [
              ...page(n, 2),
              { full_name: "../escape", html_url: "https://example.com/x" },
              {
                full_name: "owner/elsewhere",
                html_url: "https://example.com/owner/elsewhere",
              },
            ],
        { headers: pages > 1 ? { link: last } : {} },
      );
    },
  );
  return {
    store,
    github,
    requests,
    gate,
    bump: () => version++,
    maxInFlight: () => maxInFlight,
    listed: () => requests.filter((r) => r.url.includes("/user/repos")),
    async connect() {
      github.connect();
      while (github.status().status !== "connected")
        await new Promise((done) => setImmediate(done));
    },
    async cleanup() {
      await github.stop();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
test("GitHub repositories load every page in parallel after the first and drop malformed entries", async () => {
  const f = listing(3);
  try {
    await assert.rejects(f.github.repositories(), /Connect GitHub/);
    await f.connect();
    const repositories = await f.github.repositories();
    assert.equal(repositories.length, 202);
    assert.deepEqual(repositories[0], {
      name: "owner/repo-1-0-v0",
      remote: "https://github.com/owner/repo-1-0-v0",
      private: true,
      description: "First",
      pushedAt: "2026-10-01T00:00:00Z",
    });
    assert.equal(repositories[1].description, undefined);
    assert.deepEqual(
      f.listed().map((r) => new URL(r.url).searchParams.get("page")),
      ["1", "2", "3"],
      "connecting warms the list once; the request shares it",
    );
    assert.equal(f.maxInFlight(), 2, "pages after the first load together");
    assert.ok(
      f
        .listed()
        .every(
          (r) => r.authorization === "Bearer synthetic-private-credential",
        ),
    );
  } finally {
    await f.cleanup();
  }
});
test("GitHub repositories are answered from memory, refreshed in the background once stale, and forgotten on disconnect", async (t) => {
  const f = listing(1);
  try {
    await f.connect();
    const first = await f.github.repositories();
    assert.equal(first[0].name, "owner/repo-1-0-v0");
    const loadedAt = f.github.status().repositoriesAt;
    assert.ok(loadedAt, "status tells pickers when the list changed");
    assert.ok(
      f.store.events(0).some((e) => e.type === "github.repositories.updated"),
    );
    assert.equal(await f.github.repositories(), first);
    assert.equal(f.listed().length, 1, "a fresh list is not fetched again");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 });
    f.bump();
    f.gate.hold = true;
    assert.equal(
      await f.github.repositories(),
      first,
      "a stale list is answered at once",
    );
    while (f.listed().length < 2)
      await new Promise((done) => setImmediate(done));
    f.gate.release();
    while (f.github.status().repositoriesAt === loadedAt)
      await new Promise((done) => setImmediate(done));
    f.gate.hold = false;
    assert.equal((await f.github.repositories())[0].name, "owner/repo-1-0-v1");
    await f.github.disconnect();
    assert.equal(f.github.status().repositoriesAt, undefined);
    await assert.rejects(f.github.repositories(), /Connect GitHub/);
  } finally {
    t.mock.timers.reset();
    await f.cleanup();
  }
});
test("the last page is read from GitHub's Link header wherever page sits", () => {
  const url = (page: number) =>
    `https://api.github.com/user/repos?sort=pushed&per_page=100&page=${page}&affiliation=owner,collaborator,organization_member`;
  assert.equal(lastPage(`<${url(2)}>; rel="next", <${url(7)}>; rel="last"`), 7);
  assert.equal(
    lastPage(`<${url(1)}>; rel="prev", <${url(1)}>; rel="first"`),
    undefined,
    "the last page has no rel=last link",
  );
  assert.equal(lastPage(`<${url(3)}>; rel="lastly"`), undefined);
  assert.equal(lastPage(null), undefined);
  assert.equal(lastPage('<not a url>; rel="last"'), undefined);
});
test("GitHub login requests the workflow scope and the status names a credential that lacks it", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "workbench-github-"));
  const store = new Store();
  const logins: string[][] = [];
  let scopes: string | undefined = "gist, read:org, repo";
  const fetcher = async (input: RequestInfo | URL) =>
    Response.json(String(input).endsWith("/user") ? { login: "owner" } : [], {
      headers: scopes === undefined ? {} : { "x-oauth-scopes": scopes },
    });
  const github = createGitHubConnection(
    store,
    directory,
    async (args) => {
      if (args[1] === "login") logins.push(args);
      return args[1] === "login" ? "" : "synthetic-private-credential";
    },
    fetcher,
  );
  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 1000 && !done(); i++)
      await new Promise((r) => setImmediate(r));
    assert.ok(done());
  };
  try {
    github.connect();
    await settle(() => github.status().status === "connected");
    const [args] = logins;
    assert.deepEqual(
      args.slice(args.indexOf("--scopes"), args.indexOf("--scopes") + 2),
      ["--scopes", "workflow"],
    );
    assert.deepEqual(github.status().missingScopes, ["workflow"]);
    assert.equal(github.status().login, "owner", "the connection still works");
    assert.equal(await github.token(), "synthetic-private-credential");

    // A connection saved before the scope was requested, as stored then, is
    // checked from the repository listing's headers.
    const saved = JSON.parse(store.get("meta", "github:status")!.value);
    delete saved.missingScopes;
    store.put("meta", {
      ...store.get("meta", "github:status")!,
      value: JSON.stringify(saved),
    });
    assert.equal(github.status().missingScopes, undefined);
    github.refreshRepositories();
    await settle(() => !!github.status().missingScopes);
    assert.deepEqual(github.status().missingScopes, ["workflow"]);

    // An unreported scope list changes nothing; a reconnect that grants it clears it.
    scopes = undefined;
    github.refreshRepositories();
    await settle(() => !!github.status().repositoriesAt);
    assert.deepEqual(github.status().missingScopes, ["workflow"]);
    scopes = "gist, read:org, repo, workflow";
    await github.disconnect();
    github.connect();
    await settle(() => github.status().status === "connected");
    assert.equal(github.status().missingScopes, undefined);
  } finally {
    await github.stop();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
test("a push GitHub refuses for lacking the workflow scope says to reconnect, keeping GitHub's text", () => {
  const stderr =
    "To https://github.com/owner/app\n ! [remote rejected] abc123 -> master (refusing to allow an OAuth App to create or update workflow `.github/workflows/release.yml` without `workflow` scope)\nerror: failed to push some refs";
  const message = remoteGitError({ stdout: "", stderr }, "gho_secret");
  assert.match(
    message,
    /^GitHub refused .*Reconnect GitHub in Settings.*retry\./,
  );
  assert.ok(message.endsWith(stderr), "GitHub's original error follows");
  const other = " ! [rejected] abc -> main (fetch first)";
  assert.equal(remoteGitError({ stdout: "", stderr: other }), other);
});
