import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  browserCommand,
  loadLocal,
  localChecks,
  localEnvironments,
  loginArgs,
} from "../server/local.ts";
import {
  hostUpdatePlan,
  normalizeRemote,
  sourceGraph,
  type HostCheckout,
} from "../server/supervisor.ts";
import { credentials, returnCredentials } from "../server/execution.ts";
import { ignoredByUi, uiHost } from "../server/dev-ui.ts";
test("local startup requires Docker and the image, while subscription setup can happen in the UI", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-local-checks-"));
  try {
    const config = loadLocal(root);
    let dockerAvailable = true;
    let imageAvailable = true;
    const run: Parameters<typeof localChecks>[1] = async (_command, args) => ({
      code:
        args[0] === "info" ? (dockerAvailable ? 0 : 1) : imageAvailable ? 0 : 1,
      stdout: args[0] === "info" ? "fixture-version" : "",
      stderr: "",
    });
    const requiredFailures = async () =>
      (await localChecks(config, run)).filter(
        (check) => check.required && !check.ok,
      );
    assert.deepEqual(await requiredFailures(), []);
    const subscriptions = (await localChecks(config, run)).filter((check) =>
      check.name.endsWith("subscription"),
    );
    assert.equal(subscriptions.length, 2);
    for (const check of subscriptions) {
      assert.equal(check.ok, false);
      assert.match(check.detail, /Settings → Subscriptions/);
    }
    // Using just one provider must work too.
    writeFileSync(
      config.codexAuthFile,
      JSON.stringify({ tokens: { access_token: "fixture-token" } }),
    );
    assert.deepEqual(await requiredFailures(), []);
    imageAvailable = false;
    assert.deepEqual(
      (await requiredFailures()).map((check) => check.name),
      ["Agent image"],
    );
    dockerAvailable = false;
    assert.deepEqual(
      (await requiredFailures()).map((check) => check.name),
      ["Docker", "Agent image"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fresh launcher profiles and child environments exclude ambient infrastructure credentials", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-local-"));
  try {
    const c = loadLocal(root);
    assert.equal(c.dataDir, resolve(root, ".local/workbench-data"));
    assert.equal(c.executionDir, resolve(root, ".local/workbench-runtime"));
    const env = localEnvironments(c, {
      PATH: "/bin",
      HOME: "/home/owner",
      OPENAI_API_KEY: "paid",
      GH_TOKEN: "github",
      AWS_SECRET_ACCESS_KEY: "cloud",
      DOCKER_HOST: "unix:///socket",
    });
    assert.equal(env.app.OPENAI_API_KEY, undefined);
    assert.equal(env.worker.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(env.app.GH_TOKEN, undefined);
    assert.equal(env.worker.DOCKER_HOST, "unix:///socket");
    assert.equal(env.app.DOCKER_HOST, undefined);
    for (const provider of ["codex", "claude"] as const) {
      const args = loginArgs(c, provider, false).join(" ");
      assert.ok(!args.includes("WORKER_TOKEN"));
      assert.ok(!args.includes(c.executionDir));
      assert.ok(args.includes(c.loginHome));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("provider homes cannot use a symlink to redirect credential adoption or writes", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-auth-"));
  try {
    const source = resolve(root, "source.json"),
      home = resolve(root, "home"),
      outside = resolve(root, "outside");
    mkdirSync(home);
    mkdirSync(outside);
    const original = {
      tokens: { access_token: "fixture-token", account_id: "fixture-account" },
      last_refresh: new Date(Date.now() - 10000).toISOString(),
    };
    writeFileSync(source, JSON.stringify(original));
    writeFileSync(
      resolve(outside, "auth.json"),
      JSON.stringify({ ...original, last_refresh: new Date().toISOString() }),
    );
    symlinkSync(outside, resolve(home, ".codex"));
    const config = {
      root,
      repositoryRoot: root,
      image: "fixture",
      codexAuthFile: source,
    };
    returnCredentials(config, "codex", home);
    assert.equal(readFileSync(source, "utf8"), JSON.stringify(original));
    assert.throws(
      () => credentials(config, "codex", home),
      /Unsafe provider credential path/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("development reload restarts only the service whose source graph changed", () => {
  const graph = (entry: string) => sourceGraph(resolve(entry));
  const app = graph("server/index.ts"),
    worker = graph("server/worker.ts");
  assert.ok(app.has(resolve("server/app.ts")));
  assert.ok(!worker.has(resolve("server/app.ts")));
  assert.ok(worker.has(resolve("server/runtime.ts")));
  assert.ok(!app.has(resolve("server/runtime.ts")));
  for (const shared of [app, worker])
    assert.ok(shared.has(resolve("shared/types.ts")));
  const root = mkdtempSync(resolve(tmpdir(), "workbench-graph-"));
  try {
    mkdirSync(resolve(root, "lib"));
    writeFileSync(
      resolve(root, "entry.ts"),
      'import type { B } from "./lib/b.ts";\nconst c = await import("./c.ts");\nimport "node:fs";\n',
    );
    writeFileSync(resolve(root, "lib/b.ts"), 'export * from "../entry.ts";\n');
    writeFileSync(resolve(root, "c.ts"), "export {};\n");
    writeFileSync(resolve(root, "unused.ts"), "export {};\n");
    assert.deepEqual(
      [...sourceGraph(resolve(root, "entry.ts"))].sort(),
      ["c.ts", "entry.ts", "lib/b.ts"].map((f) => resolve(root, f)).sort(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("the host follows origin/main only from a clean main checkout it can fast-forward", () => {
  const checkout = (patch: Partial<HostCheckout> = {}): HostCheckout => ({
    branch: "main",
    dirty: false,
    head: "a".repeat(40),
    remote: "b".repeat(40),
    behind: true,
    ahead: false,
    changed: ["README.md"],
    launcherFiles: ["scripts/local.ts", "server/local.ts"],
    ...patch,
  });
  assert.deepEqual(hostUpdatePlan(checkout({ remote: "a".repeat(40) })), {
    action: "current",
  });
  // Local commits that are not on origin/main are the owner's to push.
  assert.deepEqual(hostUpdatePlan(checkout({ behind: false, ahead: true })), {
    action: "current",
  });
  assert.match(
    (hostUpdatePlan(checkout({ branch: "feature" })) as any).reason,
    /on feature, not main/,
  );
  assert.match(
    (hostUpdatePlan(checkout({ dirty: true })) as any).reason,
    /local changes/,
  );
  assert.match(
    (hostUpdatePlan(checkout({ behind: false })) as any).reason,
    /not on origin\/main/,
  );
  // Documentation alone needs no restart.
  assert.deepEqual(hostUpdatePlan(checkout()), {
    action: "update",
    install: false,
    restart: false,
    relaunch: false,
  });
  assert.deepEqual(
    hostUpdatePlan(checkout({ changed: ["package-lock.json", "web/App.tsx"] })),
    { action: "update", install: true, restart: true, relaunch: false },
  );
  assert.deepEqual(hostUpdatePlan(checkout({ changed: ["server/local.ts"] })), {
    action: "update",
    install: false,
    restart: true,
    relaunch: true,
  });
});
test("merge notifications match the host origin regardless of remote spelling", () => {
  const origin = normalizeRemote(
    "https://github.com/SebastianAppelberg/ai-workspace.git",
  );
  for (const remote of [
    "https://github.com/sebastianappelberg/ai-workspace",
    "https://x-access-token@github.com/sebastianappelberg/ai-workspace/",
    "git@github.com:sebastianappelberg/ai-workspace.git",
    "ssh://git@github.com/sebastianappelberg/ai-workspace.git",
  ])
    assert.equal(normalizeRemote(remote), origin);
  assert.notEqual(
    normalizeRemote("https://github.com/sebastianappelberg/other"),
    origin,
  );
});
test("an installation can run from a relocated home inside a session preview", () => {
  const code = mkdtempSync(resolve(tmpdir(), "workbench-code-"));
  const home = mkdtempSync(resolve(tmpdir(), "workbench-home-"));
  try {
    const executionDir = resolve(home, "engine/runtime");
    const c = loadLocal(code, {
      WORKBENCH_HOME: home,
      HOST: "0.0.0.0",
      EXECUTION_DIR: executionDir,
      APP_ORIGIN: "http://s-session.localhost:41000",
      OPENAI_API_KEY: "paid",
      WORKBENCH_OWNER_TOKEN: "session-owner",
    });
    assert.equal(c.envFile, resolve(home, ".env.local"));
    assert.equal(c.dataDir, resolve(home, ".local/workbench-data"));
    assert.equal(c.executionDir, executionDir);
    assert.equal(c.host, "0.0.0.0");
    assert.equal(c.origin, "http://s-session.localhost:41000");
    assert.equal(c.previewOrigin, "http://preview.s-session.localhost:41000");
    // The relocated profile does not follow the checkout it runs from.
    assert.equal(c.autoUpdate, false);
    assert.equal(localEnvironments(c, {}).app.HOST, "0.0.0.0");
    // Its owner arrives vouched for by the enclosing workbench, not through a
    // browser opened here.
    assert.equal(c.openBrowser, false);
    assert.equal(
      localEnvironments(c, { WORKBENCH_OWNER_TOKEN: "session-owner" }).app
        .WORKBENCH_OWNER_TOKEN,
      "session-owner",
    );
    assert.equal(
      localEnvironments(c, { WORKBENCH_OWNER_TOKEN: "session-owner" }).worker
        .WORKBENCH_OWNER_TOKEN,
      undefined,
    );
    // A machine name exported as HOST is not a listen address.
    const owner = loadLocal(code, { HOST: "workstation" });
    assert.equal(owner.host, "127.0.0.1");
    assert.equal(owner.autoUpdate, true);
    assert.equal(owner.previewOrigin, "http://preview.localhost:3080");
    assert.equal(owner.openBrowser, true);
    assert.equal(loadLocal(code, { OPEN_BROWSER: "false" }).openBrowser, false);
  } finally {
    rmSync(code, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
test("the development UI watches only its own sources, never session checkouts or data", () => {
  const root = resolve("workbench");
  for (const path of ["", "web/App.tsx", "shared/types.ts", "index.html"])
    assert.equal(ignoredByUi(root, resolve(root, path)), false, path);
  for (const path of [
    ".local/executions/sessions/s/repo/index.html",
    ".local/executions/sessions/s/repo/tsconfig.json",
    "dist/index.html",
    "server/app.ts",
  ])
    assert.equal(ignoredByUi(root, resolve(root, path)), true, path);
});
test("the development UI serves forwarded hosts but never preview hosts", () => {
  const config = {
    origin: "http://s-session.localhost:41000",
    previewOrigin: "http://preview.s-session.localhost:41000",
    devAuth: true,
    dataDir: "data",
  };
  // A workbench preview gateway forwards with its own host.
  for (const host of ["s-session.localhost:41000", "127.0.0.1:41000"])
    assert.equal(uiHost(config, host), true, host);
  for (const host of [
    "preview.s-session.localhost:41000",
    "s-other-p-5173.preview.s-session.localhost:41000",
  ])
    assert.equal(uiHost(config, host), false, host);
});

test("the launcher opens the workspace with each platform's own browser opener", () => {
  const url = "http://localhost:3080/auth/local?code=abc";
  assert.deepEqual(browserCommand(url, "darwin"), ["open", [url]]);
  assert.deepEqual(browserCommand(url, "linux", false), ["xdg-open", [url]]);
  for (const [platform, wsl, executable] of [
    ["win32", false, "rundll32"],
    ["linux", true, "rundll32.exe"],
  ] as const)
    assert.deepEqual(browserCommand(url, platform, wsl), [
      executable,
      ["url.dll,FileProtocolHandler", url],
    ]);
});

test("the local launcher validates and forwards profile and shell container pids limits", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-local-pids-"));
  try {
    const defaults = loadLocal(root, {});
    const profile = readFileSync(defaults.envFile, "utf8");
    const environments = (parent: NodeJS.ProcessEnv = {}) =>
      localEnvironments(loadLocal(root, parent), parent);
    assert.equal(environments().worker.CONTAINER_PIDS_LIMIT, "1024");
    assert.equal(environments().app.CONTAINER_PIDS_LIMIT, undefined);
    writeFileSync(defaults.envFile, profile + "\nCONTAINER_PIDS_LIMIT=2048\n");
    assert.equal(environments().worker.CONTAINER_PIDS_LIMIT, "2048");
    assert.equal(
      environments({ CONTAINER_PIDS_LIMIT: "4096" }).worker
        .CONTAINER_PIDS_LIMIT,
      "4096",
    );
    for (const value of [
      "0",
      "-1",
      "1.5",
      "NaN",
      "Infinity",
      "9007199254740992",
      "bad",
    ]) {
      assert.throws(
        () => environments({ CONTAINER_PIDS_LIMIT: value }),
        /CONTAINER_PIDS_LIMIT must be a positive safe integer/,
      );
      writeFileSync(
        defaults.envFile,
        profile + `\nCONTAINER_PIDS_LIMIT=${value}\n`,
      );
      assert.throws(
        () => environments(),
        /CONTAINER_PIDS_LIMIT must be a positive safe integer/,
      );
      assert.equal(
        environments({ CONTAINER_PIDS_LIMIT: "4096" }).worker
          .CONTAINER_PIDS_LIMIT,
        "4096",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
