import test from "node:test";
import { harnessIds } from "../shared/harnesses.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  rmSync,
  mkdtempDisposableSync,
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
  inspectCheckout,
  normalizeRemote,
  runningCheckout,
  sourceGraph,
  type HostCheckout,
} from "../server/supervisor.ts";
import { credentials, returnCredentials } from "../server/execution.ts";
import { ignoredByUi, uiHost } from "../server/dev-ui.ts";
test("local startup requires Docker and the image, while subscription setup can happen in the UI", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-local-checks-"),
  );
  const root = rootDir.path;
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
  assert.equal(subscriptions.length, harnessIds.length);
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
});

test("fresh launcher profiles and child environments exclude ambient infrastructure credentials", () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-local-"));
  const root = rootDir.path;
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
});
test("provider homes cannot use a symlink to redirect credential adoption or writes", () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-auth-"));
  const root = rootDir.path;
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
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-graph-"));
  const root = rootDir.path;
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
});
test("the host follows origin/main only from a clean main checkout it can fast-forward", () => {
  const checkout = (patch: Partial<HostCheckout> = {}): HostCheckout => ({
    releases: false,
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
  const ahead = hostUpdatePlan(checkout({ behind: false, ahead: true }));
  assert.equal(ahead.action, "wait");
  assert.match(
    (ahead as any).reason,
    /main is at bbbbbbb, which does not contain the running revision aaaaaaa/,
  );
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
test("the host moves to a release only forward, from main or a checked-out tag", () => {
  const checkout = (patch: Partial<HostCheckout> = {}): HostCheckout => ({
    releases: true,
    release: "v1.3.0",
    branch: "main",
    dirty: false,
    head: "a".repeat(40),
    remote: "b".repeat(40),
    behind: true,
    ahead: false,
    changed: ["README.md"],
    launcherFiles: [],
    ...patch,
  });
  const plan = (patch?: Partial<HostCheckout>) =>
    hostUpdatePlan(checkout(patch)) as { action: string; reason?: string };
  assert.equal(plan().action, "update");
  assert.equal(plan({ branch: "" }).action, "update");
  // On main, the same checkout says how to return to a branch.
  assert.match(
    plan({ releases: false, release: undefined, branch: "" }).reason!,
    /detached HEAD, not main; run git switch main/,
  );
  assert.equal(plan({ branch: "feature" }).action, "skip");
  assert.equal(plan({ dirty: true }).action, "skip");
  assert.equal(plan({ remote: "a".repeat(40) }).action, "current");
  const newer = plan({ behind: false, ahead: true });
  assert.equal(newer.action, "wait");
  assert.match(
    newer.reason!,
    /aaaaaaa is newer than the latest release, v1\.3/,
  );
  // A fork's own commits are in none of the original's releases.
  const own = plan({ behind: false });
  assert.equal(own.action, "wait");
  assert.match(own.reason!, /does not contain the running revision aaaaaaa/);
  assert.match(own.reason!, /tag your own there, or follow main/);
  // A fork has no tags until its owner copies them.
  const none = plan({ release: undefined, remote: "a".repeat(40) });
  assert.equal(none.action, "wait");
  assert.match(none.reason!, /change Follow in Settings/);
  assert.match(none.reason!, /git fetch upstream --tags && git push origin/);
});
test("the newest release is the highest version tag on the origin's main", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-tags-"));
  const origin = resolve(rootDir.path, "origin"),
    clone = resolve(rootDir.path, "clone");
  const run = (cwd: string, args: string[]) =>
    spawnSync(
      "git",
      ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@e.com", ...args],
      { encoding: "utf8" },
    );
  const git = (cwd: string, ...args: string[]) => {
    const r = run(cwd, args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (name: string) => {
    git(origin, "commit", "-q", "--allow-empty", "-m", name);
    return git(origin, "rev-parse", "HEAD");
  };
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  const first = commit("first");
  git(rootDir.path, "clone", "-q", origin, clone);
  const hostGit = async (args: string[]) => {
    const r = run(clone, args);
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const inspect = (releases = true) => inspectCheckout(hostGit, releases, []);
  assert.equal((await inspect()).release, undefined);
  git(origin, "tag", "v1.9.0");
  const second = commit("second");
  git(origin, "tag", "-a", "v1.10.0", "-m", "annotated");
  const third = commit("third");
  for (const tag of ["v2.0.0-rc.1", "v2.0", "2.0.0", "v02.0.0", "nightly"])
    git(origin, "tag", tag);
  git(origin, "checkout", "-qb", "side");
  commit("off main");
  git(origin, "tag", "v9.0.0");
  git(origin, "checkout", "-q", "main");
  const found = await inspect();
  assert.deepEqual(
    [found.release, found.remote, found.behind],
    ["v1.10.0", second, true],
  );
  assert.equal((await inspect(false)).remote, third);
  // The owner's own tags are neither read nor changed.
  git(clone, "tag", "v7.0.0");
  assert.equal((await inspect()).release, "v1.10.0");
  assert.equal(git(clone, "tag"), "v7.0.0");
  assert.deepEqual(await runningCheckout(hostGit), {
    revision: first,
    version: "v1.9.0",
  });
  // One withdrawn at the origin is gone here too.
  git(origin, "tag", "-d", "v1.10.0");
  assert.equal((await inspect()).release, "v1.9.0");
  git(clone, "merge", "-q", "--ff-only", "origin/main");
  const ahead = await inspect();
  assert.deepEqual([ahead.ahead, ahead.behind], [true, false]);
});
test("only a new local profile starts on releases", () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-local-"));
  const root = rootDir.path;
  const follows = resolve(root, ".local/workbench-data/follow-releases");
  loadLocal(root);
  assert.equal(existsSync(follows), true);
  // Interrupted before it finished, the first launch starts over: the profile,
  // which makes an installation an existing one, is written last.
  rmSync(resolve(root, ".env.local"));
  rmSync(resolve(root, ".local"), { recursive: true });
  mkdirSync(follows, { recursive: true });
  assert.throws(() => loadLocal(root), { code: "EISDIR" });
  assert.equal(existsSync(resolve(root, ".env.local")), false);
  rmSync(follows, { recursive: true });
  loadLocal(root);
  assert.equal(existsSync(follows), true);
  assert.equal(existsSync(resolve(root, ".env.local")), true);
  // The owner's later choice of main stays.
  rmSync(follows);
  loadLocal(root);
  assert.equal(existsSync(follows), false);
  // A profile written again for existing data keeps following main.
  writeFileSync(resolve(root, ".local/workbench-data/workbench.sqlite"), "");
  rmSync(resolve(root, ".env.local"));
  loadLocal(root);
  assert.equal(existsSync(follows), false);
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
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-local-pids-"),
  );
  const root = rootDir.path;
  const defaults = loadLocal(root, {});
  const profile = readFileSync(defaults.envFile, "utf8");
  const environments = (parent: NodeJS.ProcessEnv = {}) =>
    localEnvironments(loadLocal(root, parent), parent);
  assert.equal(environments().worker.CONTAINER_PIDS_LIMIT, "1024");
  assert.equal(environments().app.CONTAINER_PIDS_LIMIT, undefined);
  // This Docker holds the developer's own build cache too.
  assert.equal(environments().worker.BUILD_CACHE_LIMIT, "off");
  assert.equal(
    environments({ BUILD_CACHE_LIMIT: "5GB" }).worker.BUILD_CACHE_LIMIT,
    "5GB",
  );
  writeFileSync(defaults.envFile, profile + "\nCONTAINER_PIDS_LIMIT=2048\n");
  assert.equal(environments().worker.CONTAINER_PIDS_LIMIT, "2048");
  assert.equal(
    environments({ CONTAINER_PIDS_LIMIT: "4096" }).worker.CONTAINER_PIDS_LIMIT,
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
});
