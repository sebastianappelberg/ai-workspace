import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  mkdtempDisposableSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { harnessLogins, loginPrompt } from "../server/logins.ts";
import { installLogin } from "../server/execution.ts";
import type { HarnessLoginState } from "../shared/types.ts";

// What the harnesses print without a terminal (codes replaced by fixtures).
const codexOutput =
  "\nWelcome to Codex [v\x1b[90m0.163.0\x1b[0m]\n\x1b[90mOpenAI's command-line coding agent\x1b[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mFIXT-URECD\x1b[0m\n";
const claudeOutput =
  "Opening browser to sign in…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=fixture\nPaste code here if prompted > ";

test("sign-in prompts relay only the provider's page and code", () => {
  assert.deepEqual(loginPrompt("codex", codexOutput), {
    url: "https://auth.openai.com/codex/device",
    userCode: "FIXT-URECD",
  });
  // The code arrives after the link; until then there is nothing to show.
  assert.equal(
    loginPrompt("codex", codexOutput.slice(0, codexOutput.indexOf("2."))),
    undefined,
  );
  assert.deepEqual(loginPrompt("claude", claudeOutput), {
    url: "https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=fixture",
    needsCode: true,
  });
  // Another site's address is never offered to the owner.
  assert.equal(
    loginPrompt("claude", "visit: https://claude.com.evil.example/oauth\n"),
    undefined,
  );
  assert.equal(
    loginPrompt("codex", "Open https://example.com/device\n   ABCD-EFGHI\n"),
    undefined,
  );
});

/** A login container: prints, reads stdin and exits as told. */
function fakeDocker() {
  const runs: { args: string[]; child: any; input: string[] }[] = [];
  const stopped: string[] = [];
  const spawn = (_command: string, args: string[]) => {
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const input: string[] = [];
    child.stdin = new PassThrough();
    child.stdin.on("data", (d: Buffer) => input.push(String(d)));
    child.kill = () => child.emit("close", null);
    runs.push({ args, child, input });
    return child;
  };
  const stop = async (name: string) => {
    stopped.push(name);
    const run = runs.find((r) => r.args.includes(name));
    run?.child.emit("close", 137);
  };
  return { runs, stopped, spawn, stop };
}
const flush = () => new Promise((done) => setImmediate(done));
const homeOf = (args: string[]) =>
  /src=([^,]+),dst=\/home\/agent/.exec(args.join(" "))![1];

test("a Claude sign-in relays the pasted code and installs the login it produced", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-logins-"));
  const root = rootDir.path;
  const config = {
    root,
    repositoryRoot: root,
    image: "agent-image",
    scope: "scope",
    claudeCredentialsFile: resolve(root, "login/.claude/.credentials.json"),
  };
  const reports: HarnessLoginState[] = [];
  const signed: string[] = [];
  const docker = fakeDocker();
  const logins = harnessLogins(config, (s) => reports.push(s), {
    spawn: docker.spawn as any,
    stop: docker.stop,
    signedIn: (h) => signed.push(h),
  });
  assert.throws(() => logins.input("claude", "code#state"), /No sign-in/);
  assert.equal(logins.start("claude").status, "starting");
  const [run] = docker.runs;
  const args = run.args.join(" ");
  // The container sees only its own fresh home: no worker credentials or runtime.
  assert.match(args, /--cap-drop=ALL/);
  assert.match(args, /--label workbench.role=login/);
  assert.match(args, /claude auth login --claudeai$/);
  const home = homeOf(run.args);
  assert.ok(home.startsWith(resolve(root, "logins")));
  assert.ok(!args.includes(config.claudeCredentialsFile));
  run.child.stdout.write(claudeOutput);
  await flush();
  assert.equal(reports.at(-1)!.status, "awaiting_user");
  assert.equal(reports.at(-1)!.needsCode, true);
  logins.input("claude", "pasted-code#state");
  await flush();
  assert.deepEqual(run.input, ["pasted-code#state\n"]);
  assert.equal(reports.at(-1)!.status, "verifying");
  // The harness wrote its login into the private home and exited.
  const login = {
    claudeAiOauth: {
      accessToken: "fixture-access",
      refreshToken: "r",
      expiresAt: Date.now() + 3600_000,
    },
  };
  writeFileSync(
    resolve(home, ".claude/.credentials.json"),
    JSON.stringify(login),
  );
  run.child.emit("close", 0);
  assert.equal(reports.at(-1)!.status, "succeeded");
  assert.equal(reports.at(-1)!.url, undefined);
  assert.deepEqual(
    JSON.parse(readFileSync(config.claudeCredentialsFile, "utf8")),
    login,
  );
  assert.deepEqual(signed, ["claude"]);
  assert.ok(!existsSync(home));
  assert.deepEqual(logins.states(), []);
});

test("a Codex sign-in shows its device code, and failures or cancellation install nothing", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-logins-"));
  const root = rootDir.path;
  const config = {
    root,
    repositoryRoot: root,
    image: "agent-image",
    scope: "scope",
    codexAuthFile: resolve(root, "login/.codex/auth.json"),
  };
  const reports: HarnessLoginState[] = [];
  const docker = fakeDocker();
  const logins = harnessLogins(config, (s) => reports.push(s), {
    spawn: docker.spawn as any,
    stop: docker.stop,
  });
  // Claude has no credential file configured on this worker.
  assert.throws(() => logins.start("claude"), /CLAUDE_CREDENTIALS_FILE/);
  logins.start("codex");
  const first = docker.runs[0];
  assert.match(first.args.join(" "), /codex login --device-auth/);
  first.child.stderr.write(codexOutput.slice(0, 200));
  first.child.stderr.write(codexOutput.slice(200));
  await flush();
  assert.deepEqual(
    { ...reports.at(-1), at: undefined, version: undefined },
    {
      harness: "codex",
      status: "awaiting_user",
      url: "https://auth.openai.com/codex/device",
      userCode: "FIXT-URECD",
      at: undefined,
      version: undefined,
    },
  );
  // Each change is newer than the last, and the latest is kept for reports.
  const versions = reports.map((r) => r.version!);
  assert.ok(versions.every((v, i) => i === 0 || v > versions[i - 1]));
  assert.deepEqual(logins.latest(), [reports.at(-1)]);
  // Codex takes no pasted code.
  assert.throws(() => logins.input("codex", "x"), /No sign-in/);
  // An API key login is refused: only subscriptions are supported.
  writeFileSync(
    resolve(homeOf(first.args), ".codex/auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "paid", tokens: { access_token: "t" } }),
  );
  first.child.emit("close", 0);
  assert.equal(reports.at(-1)!.status, "failed");
  assert.match(reports.at(-1)!.message!, /subscription/);
  assert.ok(!existsSync(config.codexAuthFile));

  // The harness's own last words explain a failed sign-in.
  logins.start("codex");
  const second = docker.runs[1];
  second.child.stdout.write("\x1b[31mError: device code expired\x1b[0m\n");
  second.child.emit("close", 1);
  assert.equal(reports.at(-1)!.message, "Error: device code expired");

  // Cancelling stops the container and removes its home.
  logins.start("codex");
  const third = docker.runs[2];
  const home = homeOf(third.args);
  await logins.cancel("codex");
  assert.ok(docker.stopped.some((name) => third.args.includes(name)));
  assert.equal(reports.at(-1)!.status, "cancelled");
  assert.ok(!existsSync(home));
  assert.ok(!existsSync(config.codexAuthFile));

  // Starting again replaces a sign-in still waiting.
  logins.start("codex");
  logins.start("codex");
  assert.equal(docker.runs.length, 5);
  assert.ok(docker.stopped.some((name) => docker.runs[3].args.includes(name)));
  assert.equal(logins.states().length, 1);
  await logins.stop();
  assert.deepEqual(logins.states(), []);
});

test("a sign-in that is never completed times out", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-logins-"));
  const root = rootDir.path;
  const reports: HarnessLoginState[] = [];
  const docker = fakeDocker();
  const logins = harnessLogins(
    {
      root,
      repositoryRoot: root,
      image: "agent-image",
      scope: "scope",
      codexAuthFile: resolve(root, "auth.json"),
    },
    (s) => reports.push(s),
    { spawn: docker.spawn as any, stop: docker.stop, lifetime: 20 },
  );
  logins.start("codex");
  await new Promise((done) => setTimeout(done, 60));
  assert.equal(reports.at(-1)!.status, "failed");
  assert.match(reports.at(-1)!.message!, /timed out/);
  assert.equal(docker.stopped.length, 1);
});

test("a login home cannot redirect the installed login through a link", () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-logins-"));
  const root = rootDir.path;
  const home = resolve(root, "home"),
    outside = resolve(root, "outside.json");
  mkdirSync(resolve(home, ".codex"), { recursive: true });
  writeFileSync(outside, JSON.stringify({ tokens: { access_token: "t" } }));
  symlinkSync(outside, resolve(home, ".codex/auth.json"));
  const config = {
    root,
    repositoryRoot: root,
    image: "i",
    codexAuthFile: resolve(root, "auth.json"),
  };
  assert.throws(() => installLogin(config, "codex", home));
  assert.ok(!existsSync(config.codexAuthFile));
});

test("the workspace relays sign-ins to the worker and keeps their codes out of stored events", async () => {
  const { Store } = await import("../server/store.ts");
  const { createApp } = await import("../server/app.ts");
  const { localOwnerCookie, localOwnerKey } = await import("../server/auth.ts");
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const store = new Store();
  const calls: unknown[] = [];
  const at = new Date().toISOString();
  const app = createApp(store, config, {
    call: async () => ({}),
    login: async (input) => {
      calls.push(input);
      if (input.action === "cancel") return { ok: true };
      return {
        harness: input.harness,
        status: input.action === "start" ? "starting" : "verifying",
        at,
      };
    },
  });
  const owner = {
    cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
    origin: config.origin,
    "content-type": "application/json",
  };
  const worker = {
    authorization: `Bearer ${config.workerToken}`,
    "content-type": "application/json",
  };
  const state = async () =>
    (await (await app.request("/api/state", { headers: owner })).json()).logins;
  assert.equal(
    (
      await app.request("/api/subscriptions/claude/login", {
        method: "POST",
        headers: { origin: config.origin },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await app.request("/api/subscriptions/other/login", {
        method: "POST",
        headers: owner,
      })
    ).status,
    400,
  );
  const started = await app.request("/api/subscriptions/claude/login", {
    method: "POST",
    headers: owner,
  });
  assert.equal(started.status, 200);
  assert.deepEqual(calls.at(-1), { action: "start", harness: "claude" });
  // The worker reports the page to open; only the owner's state shows it.
  const prompt = {
    harness: "claude",
    status: "awaiting_user",
    url: "https://claude.com/cai/oauth/authorize?state=fixture",
    needsCode: true,
    at,
  };
  assert.equal(
    (
      await app.request("/api/worker/logins", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(prompt),
      })
    ).status,
    401,
  );
  await app.request("/api/worker/logins", {
    method: "POST",
    headers: worker,
    body: JSON.stringify(prompt),
  });
  assert.deepEqual(await state(), [prompt]);
  const events = store.db
    .prepare("SELECT data FROM events")
    .all()
    .map((e) => String(e.data));
  assert.ok(events.some((e) => e.includes("awaiting_user")));
  assert.ok(!events.some((e) => e.includes("oauth")));
  // Codes must be printable without spaces; the worker gets them as pasted.
  assert.equal(
    (
      await app.request("/api/subscriptions/claude/login/code", {
        method: "POST",
        headers: owner,
        body: JSON.stringify({ code: "has space" }),
      })
    ).status,
    400,
  );
  await app.request("/api/subscriptions/claude/login/code", {
    method: "POST",
    headers: owner,
    body: JSON.stringify({ code: " pasted#state " }),
  });
  assert.deepEqual(calls.at(-1), {
    action: "input",
    harness: "claude",
    code: "pasted#state",
  });
  assert.equal((await state())[0].status, "verifying");
  // A worker that restarted no longer runs the sign-in, which then cannot finish.
  await app.request("/api/worker/logins", {
    method: "POST",
    headers: worker,
    body: JSON.stringify({
      ...prompt,
      status: "verifying",
      url: undefined,
      at: new Date(Date.now() - 60_000).toISOString(),
    }),
  });
  await app.request("/api/worker/status", {
    method: "POST",
    headers: worker,
    body: JSON.stringify({
      id: "w",
      status: "ready",
      activeLogins: [],
      subscriptions: { codex: true, claude: false },
    }),
  });
  assert.equal((await state())[0].status, "failed");
  assert.match((await state())[0].message, /interrupted/);
  const view = await (
    await app.request("/api/state", { headers: owner })
  ).json();
  assert.deepEqual(view.worker.subscriptions, { codex: true, claude: false });
  await app.request("/api/subscriptions/claude/login", {
    method: "DELETE",
    headers: owner,
  });
  assert.deepEqual(calls.at(-1), { action: "cancel", harness: "claude" });
});

test("a refused Claude code says so without the harness's prompt", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-logins-"));
  const root = rootDir.path;
  const reports: HarnessLoginState[] = [];
  const docker = fakeDocker();
  const logins = harnessLogins(
    {
      root,
      repositoryRoot: root,
      image: "i",
      scope: "s",
      claudeCredentialsFile: resolve(root, "c.json"),
    },
    (s) => reports.push(s),
    { spawn: docker.spawn as any, stop: docker.stop },
  );
  logins.start("claude");
  const [run] = docker.runs;
  run.child.stdout.write(claudeOutput);
  await flush();
  logins.input("claude", "bogus#state");
  run.child.stdout.write("Login failed: Request failed with status code 400\n");
  run.child.emit("close", 1);
  assert.equal(
    reports.at(-1)!.message,
    "The code was not accepted. Start again and paste the whole code. Login failed: Request failed with status code 400",
  );
});

test("a sign-in change whose announcement failed is announced by the next worker report", async () => {
  const { Store } = await import("../server/store.ts");
  const { createApp } = await import("../server/app.ts");
  const { localOwnerCookie, localOwnerKey } = await import("../server/auth.ts");
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const store = new Store();
  try {
    const app = createApp(store, config, { call: async () => ({}) });
    const owner = {
      cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
    };
    const worker = {
      authorization: `Bearer ${config.workerToken}`,
      "content-type": "application/json",
    };
    const announced = () =>
      store
        .events(0, 1000)
        .filter((e) => e.type === "subscription.login.updated")
        .map((e) => (e.data as { status: string }).status);
    const prompt = {
      harness: "claude",
      status: "awaiting_user",
      url: "https://claude.com/cai/oauth/authorize?state=fixture",
      needsCode: true,
      at: new Date().toISOString(),
    };
    const event = store.event.bind(store);
    store.event = ((...args: Parameters<typeof event>) => {
      if (args[0] === "subscription.login.updated")
        throw new Error("disk full");
      return event(...args);
    }) as typeof store.event;
    const reported = await app.request("/api/worker/logins", {
      method: "POST",
      headers: worker,
      body: JSON.stringify(prompt),
    });
    assert.equal(reported.status, 500);
    store.event = event;
    assert.deepEqual(announced(), []);
    // The prompt stays in memory, its code never in an event.
    const logins = (
      await (await app.request("/api/state", { headers: owner })).json()
    ).logins;
    assert.equal(logins[0].status, "awaiting_user");
    await app.request("/api/worker/status", {
      method: "POST",
      headers: worker,
      body: JSON.stringify({ id: "w", status: "ready" }),
    });
    assert.deepEqual(announced(), ["awaiting_user"]);
    await app.request("/api/worker/status", {
      method: "POST",
      headers: worker,
      body: JSON.stringify({ id: "w", status: "ready" }),
    });
    assert.deepEqual(announced(), ["awaiting_user"]);
    assert.ok(
      !store
        .events(0, 1000)
        .some((e) => JSON.stringify(e.data).includes("oauth")),
    );
  } finally {
    store.close();
  }
});

test("a sign-in keeps its newest state through an out-of-order reply and an application restart", async () => {
  const { Store } = await import("../server/store.ts");
  const { createApp } = await import("../server/app.ts");
  const { localOwnerCookie, localOwnerKey } = await import("../server/auth.ts");
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const store = new Store();
  try {
    const at = new Date().toISOString();
    const prompt = {
      harness: "claude" as const,
      status: "awaiting_user" as const,
      url: "https://claude.com/cai/oauth/authorize?state=fixture",
      needsCode: true,
      at,
      version: 2,
    };
    const worker = {
      authorization: `Bearer ${config.workerToken}`,
      "content-type": "application/json",
    };
    // The worker reports the prompt before its answer to the start call,
    // which still says Starting, reaches the application.
    let app: ReturnType<typeof createApp>;
    app = createApp(store, config, {
      call: async () => ({}),
      login: async () => {
        await app.request("/api/worker/logins", {
          method: "POST",
          headers: worker,
          body: JSON.stringify(prompt),
        });
        return { harness: "claude", status: "starting", at, version: 1 };
      },
    });
    const owner = {
      cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
      origin: config.origin,
    };
    const logins = async (on = app) =>
      (await (await on.request("/api/state", { headers: owner })).json())
        .logins;
    const started = await app.request("/api/subscriptions/claude/login", {
      method: "POST",
      headers: owner,
    });
    assert.equal((await started.json()).status, "awaiting_user");
    assert.deepEqual(await logins(), [prompt]);

    // A restarted application learns the prompt from the next worker report,
    // which carries the latest sign-ins; it stays out of the stored report.
    const restarted = createApp(store, config, { call: async () => ({}) });
    assert.deepEqual(await logins(restarted), []);
    const report = (body: object) =>
      restarted.request("/api/worker/status", {
        method: "POST",
        headers: worker,
        body: JSON.stringify({
          id: "w",
          status: "ready",
          activeLogins: ["claude"],
          ...body,
        }),
      });
    assert.equal((await report({ logins: [prompt] })).status, 200);
    assert.deepEqual(await logins(restarted), [prompt]);
    assert.ok(!store.require("meta", "worker:status").value.includes("oauth"));
    // An older state reported later doesn't replace it.
    await report({ logins: [{ ...prompt, status: "starting", version: 1 }] });
    assert.equal((await logins(restarted))[0].status, "awaiting_user");
    // A finished sign-in whose own report was lost arrives with the next one.
    const done = {
      harness: "claude",
      status: "succeeded",
      message: "Signed in.",
      at,
      version: 3,
    };
    await report({ activeLogins: [], logins: [done] });
    assert.deepEqual(await logins(restarted), [done]);
  } finally {
    store.close();
  }
});

test("an older sign-in's delayed cleanup never replaces a newer attempt's prompt", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-logins-"));
  const root = rootDir.path;
  const reports: HarnessLoginState[] = [];
  const docker = fakeDocker();
  // Stopping a container takes until the test lets it finish.
  const stops: (() => void)[] = [];
  const logins = harnessLogins(
    {
      root,
      repositoryRoot: root,
      image: "i",
      scope: "s",
      claudeCredentialsFile: resolve(root, "c.json"),
    },
    (s) => reports.push(s),
    {
      spawn: docker.spawn as any,
      stop: (name) =>
        new Promise<void>((done) =>
          stops.push(() => void docker.stop(name).then(done)),
        ),
      lifetime: 50,
    },
  );
  const prompted = async (index: number) => {
    docker.runs[index].child.stdout.write(claudeOutput);
    await flush();
    assert.equal(reports.at(-1)!.status, "awaiting_user");
    return reports.at(-1)!;
  };
  // Cancelled, and started again while the old container still stops.
  logins.start("claude");
  await prompted(0);
  const cancelling = logins.cancel("claude");
  await flush();
  logins.start("claude");
  const second = await prompted(1);
  stops.shift()!();
  await cancelling;
  await flush();
  assert.deepEqual(reports.at(-1), second);
  assert.deepEqual(logins.latest(), [second]);
  // Timed out, and started again while its container still stops.
  await new Promise((done) => setTimeout(done, 80));
  logins.start("claude");
  const third = await prompted(2);
  for (const stop of stops.splice(0)) stop();
  await flush();
  await flush();
  assert.deepEqual(reports.at(-1), third);
  assert.deepEqual(logins.latest(), [third]);
  const stopping = logins.stop();
  for (const stop of stops.splice(0)) stop();
  await stopping;
});

test("a delayed worker report never dismisses a newer sign-in prompt", async () => {
  const { Store } = await import("../server/store.ts");
  const { createApp } = await import("../server/app.ts");
  const { localOwnerCookie, localOwnerKey } = await import("../server/auth.ts");
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const store = new Store();
  try {
    const app = createApp(store, config, { call: async () => ({}) });
    const owner = {
      cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
    };
    const worker = {
      authorization: `Bearer ${config.workerToken}`,
      "content-type": "application/json",
    };
    const shown = async () =>
      (await (await app.request("/api/state", { headers: owner })).json())
        .logins[0];
    // Old enough that the state's age alone would call it interrupted.
    const prompt = {
      harness: "claude",
      status: "awaiting_user",
      url: "https://claude.com/cai/oauth/authorize?state=fixture",
      needsCode: true,
      at: new Date(Date.now() - 60_000).toISOString(),
      version: 100,
    };
    await app.request("/api/worker/logins", {
      method: "POST",
      headers: worker,
      body: JSON.stringify(prompt),
    });
    const report = (sequence: number, version: number, body: object = {}) =>
      app.request("/api/worker/status", {
        method: "POST",
        headers: worker,
        body: JSON.stringify({
          id: "w1",
          status: "ready",
          activeLogins: [],
          loginSnapshot: { sequence, version },
          ...body,
        }),
      });
    // Sampled before the sign-in started, delivered after its prompt.
    await report(1, 99);
    assert.deepEqual(await shown(), prompt);
    // A newer report shows it active; one sampled before it, delayed behind
    // it, is ignored even though it postdates the prompt's version.
    await report(3, 100, { activeLogins: ["claude"], logins: [prompt] });
    await report(2, 100);
    assert.deepEqual(await shown(), prompt);
    // A current report without it means the worker no longer runs it.
    await report(4, 101);
    assert.equal((await shown()).status, "failed");
    // Anything newer the worker says supersedes that.
    const again = { ...prompt, at: new Date().toISOString(), version: 102 };
    await report(5, 102, { activeLogins: ["claude"], logins: [again] });
    assert.deepEqual(await shown(), again);
    // A restarted worker process starts its own sequence.
    await report(1, 103, { id: "w2" });
    assert.equal((await shown()).status, "failed");
  } finally {
    store.close();
  }
});

test("a sign-in prompt the application would refuse is never kept, nor refuses a worker report", async () => {
  const long = `https://claude.com/cai/oauth/authorize?state=${"x".repeat(2_000)}`;
  assert.equal(loginPrompt("claude", `visit: ${long}\n`), undefined);
  assert.equal(
    loginPrompt(
      "codex",
      `Open https://auth.openai.com/codex/device\n   ${"A".repeat(60)}-BCDEF\n`,
    ),
    undefined,
  );
  const { Store } = await import("../server/store.ts");
  const { createApp } = await import("../server/app.ts");
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const store = new Store();
  try {
    const app = createApp(store, config, { call: async () => ({}) });
    const valid = {
      harness: "codex",
      status: "succeeded",
      message: "Signed in.",
      at: new Date().toISOString(),
      version: 5,
    };
    const reported = await app.request("/api/worker/status", {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "w",
        status: "ready",
        activeLogins: ["claude"],
        logins: [
          { ...valid, harness: "claude", status: "awaiting_user", url: long },
          valid,
        ],
      }),
    });
    // The worker stays alive; only the malformed sign-in is left out.
    assert.equal(reported.status, 200);
    assert.ok(store.get("meta", "worker:status"));
  } finally {
    store.close();
  }
});
