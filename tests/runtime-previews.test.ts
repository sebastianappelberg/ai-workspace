import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  mkdtempDisposableSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Runtime } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";
import { sourceFor } from "./source-fixture.ts";

test("manual control prepares missing runtimes and preserves a running failed setup for repairs", async (t) => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-manual-"));
  const root = rootDir.path;
  let alive = false;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "test" },
    async () => ({
      code: alive ? 0 : 1,
      stdout: alive ? "true" : "",
      stderr: "",
    }),
  );
  mkdirSync(r.directory("session"), { recursive: true });
  const state = r.save("session", {
    definition: defaultDefinition(),
    baseRevision: "base",
    revision: "base",
    branch: "workbench/session",
    services: [],
    generation: 0,
    status: "sleeping",
  });
  const target = {
    session: { id: "session" },
    environment: { error: "Setup failed; sign in from the terminal" },
    project: {},
  } as any;
  const prepare = t.mock.method(r, "prepareChecked", async () => ({ state }));
  await r.prepareManual(target);
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(prepare.mock.calls[0].arguments[3], {
    deferPreview: true,
  });
  alive = true;
  state.status = "failed";
  r.save("session", state);
  const result = await r.prepareManual(target);
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(result.state.status, "failed");
  assert.equal(result.error, target.environment.error);
});

test("environment failures after checkout are reported, while a failed checkout still stops the turn", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-prepare-"),
  );
  const root = rootDir.path;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "test" },
    async (cmd, args, options) =>
      cmd === "docker"
        ? { code: 1, stdout: "", stderr: "preview container failed" }
        : command(cmd, args, options),
  );
  const target = (id: string, sources: any[] = []) => ({
    session: { id, sourceId: "repo" } as any,
    environment: {
      definition: defaultDefinition(),
      branch: `workbench/${id}`,
    } as any,
    project: { sources } as any,
  });
  const reported = await r.prepareChecked(target("session"));
  assert.equal(reported.state.status, "failed");
  assert.equal(r.state("session")?.status, "failed");
  assert.ok(reported.state.baseRevision);
  assert.match(reported.error!, /preview container failed/);
  const missing = target("missing", [
    {
      id: "repo",
      name: "missing",
      remote: pathToFileURL(resolve(root, "missing")).href,
    },
  ]);
  await assert.rejects(
    r.prepareChecked(missing, sourceFor(r, missing.project)),
  );
  assert.equal(r.state("missing"), undefined);
});

for (const start of ["preview", ""]) {
  test(`refresh-only configuration changes must prepare successfully ${start ? "with" : "without"} a preview`, async () => {
    using rootDir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-refresh-config-"),
    );
    const root = rootDir.path;
    const scripts: string[] = [];
    const r = new Runtime(
      { root, repositoryRoot: root, image: "test" },
      async (cmd, args) => {
        if (
          cmd === "docker" &&
          args[0] === "exec" &&
          [args.at(-3), args.at(-6)].includes("sh")
        ) {
          scripts.push(args.at(-1)!);
          if (args.at(-1) === "exit 1")
            return { code: 1, stdout: "", stderr: "invalid refresh command" };
        }
        return {
          code: 0,
          stdout: cmd === "git" ? "tree" : "true",
          stderr: "",
        };
      },
    );
    const definition = {
      ...defaultDefinition(),
      start,
      refresh: "build",
      ports: [],
    };
    mkdirSync(r.repo("session"), { recursive: true });
    writeFileSync(resolve(r.directory("session"), "setup.done"), "done");
    r.save("session", {
      definition,
      baseRevision: "base",
      revision: "base",
      branch: "workbench/session",
      services: [],
      generation: 3,
      status: "ready",
    });
    const target = {
      session: { id: "session" } as any,
      environment: { definition, branch: "workbench/session" } as any,
      project: { sources: [] } as any,
    };
    await r.configure("session", definition);
    assert.equal((await r.prepareChecked(target)).state.status, "ready");
    assert.deepEqual(scripts, []);
    await r.configure("session", { ...definition, refresh: "exit 1" });
    assert.equal(r.state("session")?.status, "sleeping");
    const failed = await r.prepareChecked(target);
    assert.deepEqual(scripts, ["exit 1"]);
    assert.equal(failed.state.status, "failed");
    assert.equal(r.state("session")?.status, "failed");
    assert.match(
      failed.error!,
      /Preview rebuild failed:[\s\S]*invalid refresh command/,
    );
    await r.configure("session", { ...definition, refresh: "fixed build" });
    const recovered = await r.prepareChecked(target);
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.state.status, "ready");
    assert.deepEqual(scripts, ["exit 1", "fixed build"]);
    assert.equal(recovered.state.generation, 3);
    assert.ok(existsSync(resolve(r.directory("session"), "setup.done")));
  });
}

for (const failure of ["network inspect", "network create", "ready inspect"]) {
  test(`${failure} failure persists failed status and preserves the causal error`, async () => {
    using rootDir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-network-failure-"),
    );
    const root = rootDir.path;
    const cause = `Docker ${failure} unavailable`;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "test" },
      async (cmd, args, options) => {
        if (cmd !== "docker") return command(cmd, args, options);
        if (failure === "ready inspect" || failure === "network inspect")
          throw new Error(cause);
        return {
          code: 1,
          stdout: "",
          stderr: args[1] === "create" ? cause : "network missing",
        };
      },
    );
    const definition = defaultDefinition();
    const base = await r.initialize("session");
    mkdirSync(r.repo("session"), { recursive: true });
    r.save("session", {
      definition,
      baseRevision: base,
      revision: base,
      branch: "workbench/session",
      services: [],
      generation: 0,
      status: failure === "ready inspect" ? "ready" : "sleeping",
    });
    const target = {
      session: { id: "session" } as any,
      environment: { definition, branch: "workbench/session" } as any,
      project: { sources: [] } as any,
    };
    if (failure !== "ready inspect") {
      await assert.rejects(
        r.prepare(target.session, target.environment, target.project),
        { message: cause },
      );
      assert.equal(r.state("session")?.status, "failed");
    }
    const result = await r.prepareChecked(target);
    assert.equal(result.state.status, "failed");
    assert.equal(r.state("session")?.status, "failed");
    assert.equal(result.error, `Error: ${cause}`);
    assert.equal(result.state.baseRevision, base);
  });
}

test("backing services may recover from an early unhealthy check, but exited services fail with their causal logs", async () => {
  for (const exited of [false, true]) {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-service-start-"));
    const docker = fakeDocker();
    let checks = 0;
    const runner: typeof command = async (exe, args, options) => {
      if (args.includes("{{.State.Health.Status}}"))
        return {
          code: 0,
          stdout: ++checks < 3 || exited ? "unhealthy" : "healthy",
          stderr: "",
        };
      if (
        args.includes("{{.State.Running}}") &&
        args.at(-1) === "workbench-s-db"
      )
        return { code: 0, stdout: exited ? "false" : "true", stderr: "" };
      if (args[0] === "logs")
        return {
          code: 0,
          stdout: "database initialization failed",
          stderr: "",
        };
      return docker.run(exe, args, options);
    };
    try {
      const runtime = new Runtime(
        { root, repositoryRoot: root, image: "fixture" },
        runner,
      );
      runtime.serviceWait = { timeoutMs: 1000, pollMs: 1 };
      const definition = {
        ...defaultDefinition(),
        ports: [],
        services: [
          {
            name: "db",
            image: "postgres",
            environment: {},
            health: ["pg_isready"],
          },
        ],
      };
      const result = await runtime.prepareChecked(
        fixtureSession("s", definition),
      );
      if (exited) assert.match(result.error!, /database initialization failed/);
      else {
        assert.equal(result.error, undefined);
        assert.equal(checks, 3);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("preview addresses use the stable door port instead of Docker's published port", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-door-address-"));
  const server = createServer((_request, response) => response.end("ready"));
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const docker = fakeDocker();
    const r = new Runtime(
      {
        root,
        repositoryRoot: root,
        image: "agent",
        previewPorts: [42100, 42199],
      },
      (cmd, args, options) =>
        cmd === "docker" && args[0] === "port"
          ? Promise.resolve({ code: 0, stdout: target.slice(7), stderr: "" })
          : docker.run(cmd, args, options),
    );
    const definition = {
      ...defaultDefinition(),
      ports: [5173],
      start: "preview",
    };
    const prepared = await r.prepareChecked(fixtureSession("door", definition));
    assert.equal(prepared.error, undefined);
    const state = r.state("door")!;
    const port = state.publicPorts![5173];
    assert.deepEqual(state.services, [
      { port: 5173, target, url: `http://s-door.localhost:${port}` },
    ]);
    assert.notEqual(new URL(target).port, String(port));
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
});

test("preparation reports only the steps that run", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-phases-"));
  const root = rootDir.path;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    fakeDocker().run,
  );
  const definition = {
    ...defaultDefinition(),
    ports: [],
    setup: "go mod download",
  };
  const steps: string[] = [];
  const phase = (title: string, detail?: string) =>
    steps.push(detail ? `${title}: ${detail}` : title);
  await r.prepareChecked(fixtureSession("s", definition), undefined, phase);
  // Without a repository nothing is cloned.
  assert.deepEqual(steps, [
    "Creating an empty checkout",
    "Preparing session data and network",
    "Starting the runtime container: workspace-agent:local",
    "Running setup: go mod download",
  ]);
  // A running, ready environment has nothing to prepare.
  steps.length = 0;
  await r.prepareChecked(fixtureSession("s", definition), undefined, phase);
  assert.deepEqual(steps, []);
});

test("an empty definition prepares the checkout as is, whatever its manifests say, until one is configured", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-empty-"));
  const root = rootDir.path;
  const source = resolve(root, "source");
  mkdirSync(source);
  for (const args of [
    ["init", "-b", "main"],
    ["add", "."],
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@localhost",
      "commit",
      "-m",
      "Initial",
    ],
  ]) {
    if (args[0] === "add")
      writeFileSync(
        resolve(source, "package.json"),
        '{"scripts":{"dev":"vite","test":"vitest run"}}',
      );
    const result = await command("git", args, { cwd: source });
    assert.equal(result.code, 0, result.stderr);
  }
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    fakeDocker().run,
  );
  const empty = defaultDefinition();
  const target = (id: string) => {
    const t = fixtureSession(id, empty);
    t.session.sourceId = "repo";
    t.project.sources = [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: pathToFileURL(source).href,
      },
    ];
    return t;
  };
  // A Build turn prepares at once; a Plan turn first only checks out.
  const planned = target("planned");
  const checkout = await r.checkout(
    planned.session,
    planned.environment,
    sourceFor(r, planned.project),
  );
  assert.deepEqual(checkout.definition, empty);
  for (const t of [target("built"), planned]) {
    const id = t.session.id;
    const steps: string[] = [];
    const prepared = await r.prepareChecked(
      t,
      sourceFor(r, t.project),
      (title) => steps.push(title),
    );
    assert.equal(prepared.error, undefined);
    assert.equal(prepared.state.status, "ready");
    assert.equal(prepared.state.preview?.status, "none");
    assert.deepEqual(prepared.state.definition, empty);
    assert.ok(existsSync(resolve(r.repo(id), "package.json")));
    assert.ok(!steps.includes("Running setup"));
    // Without a preview or a test command there is nothing to check.
    await r.checkPreview(id, { start: true });
    assert.equal((await r.validate(id)).status, "skipped");
    // The Build turn's own definition then replaces it and runs.
    const tuned = { ...empty, setup: "npm ci", ports: [] };
    await r.configure(id, tuned);
    steps.length = 0;
    const proved = await r.prepareChecked(t, undefined, (title) =>
      steps.push(title),
    );
    assert.equal(proved.error, undefined);
    assert.deepEqual(proved.state.definition, tuned);
    assert.ok(steps.includes("Running setup"));
  }
});

test("a preview rebuild finds a runtime removed outside the workbench asleep, and preparation recreates it", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-vanished-runtime-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const definition = {
    ...defaultDefinition(),
    ports: [],
    refresh: "npm run build",
  };
  const target = fixtureSession("gone", definition);
  assert.equal((await r.prepareChecked(target)).error, undefined);
  // For example `docker system prune` after Docker Desktop restarted.
  docker.containers.delete("workbench-gone-runtime");
  docker.calls.length = 0;
  const refreshed = await r.refreshPreview("gone", true);
  assert.equal(refreshed.status, "sleeping");
  assert.deepEqual(refreshed.services, []);
  assert.ok(!docker.calls.some((a) => a[0] === "exec"));
  const woken = await r.prepareChecked(target);
  assert.equal(woken.error, undefined);
  assert.equal(woken.state.status, "ready");
  assert.ok(
    docker.calls.some(
      (a) => a[0] === "run" && a.includes("workbench-gone-runtime"),
    ),
  );
});

test("a failed preview rebuild leaves the runtime failed until preparation rebuilds it", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-rebuild-failed-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  let failing = false;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (
        cmd === "docker" &&
        args[0] === "exec" &&
        args.at(-1) === "npm run build" &&
        failing
      ) {
        docker.calls.push(args);
        return { code: 1, stdout: "", stderr: "Type error in main.ts" };
      }
      return docker.run(cmd, args, options);
    },
  );
  const definition = {
    ...defaultDefinition(),
    ports: [],
    refresh: "npm run build",
  };
  const target = fixtureSession("s", definition);
  assert.equal((await r.prepareChecked(target)).error, undefined);
  // Releasing manual control rebuilds the preview, which fails.
  failing = true;
  await assert.rejects(
    r.refreshPreview("s", true),
    /Preview rebuild failed:[\s\S]*Type error/,
  );
  assert.equal(r.state("s")!.status, "failed");
  // The next agent preparation retries the rebuild instead of reporting ready.
  const steps: string[] = [];
  const retried = await r.prepareChecked(target, undefined, (t) =>
    steps.push(t),
  );
  assert.ok(steps.includes("Rebuilding the preview"));
  assert.match(retried.error!, /Type error/);
  failing = false;
  const repaired = await r.prepareChecked(target);
  assert.equal(repaired.error, undefined);
  assert.equal(repaired.state.status, "ready");
});

async function deferredPreviewFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-deferred-preview-"));
  const docker = fakeDocker();
  const responses = new Set<import("node:http").ServerResponse>();
  let requestArrived!: () => void;
  const arrived = new Promise<void>((done) => (requestArrived = done));
  let ready = false;
  const server = createServer((_request, response) => {
    requestArrived();
    if (ready) response.end("ready");
    else responses.add(response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const runtime = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    (cmd, args, options) =>
      cmd === "docker" && args[0] === "port"
        ? Promise.resolve({ code: 0, stdout: `127.0.0.1:${port}`, stderr: "" })
        : docker.run(cmd, args, options),
  );
  const definition = {
    ...defaultDefinition(),
    start: "preview",
    refresh: "build",
    ports: [5173],
    previewAlwaysOn: true,
  };
  return {
    runtime,
    docker,
    definition,
    arrived,
    open() {
      ready = true;
      for (const response of responses) response.end("ready");
    },
    async close() {
      await runtime.stopPreviewChecks();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("workspace preparation returns before a slow preview, while explicit waits and warm turns share its check", async () => {
  const f = await deferredPreviewFixture();
  try {
    const target = fixtureSession("slow", f.definition);
    const result = await f.runtime.prepareChecked(
      target,
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.state.status, "ready");
    assert.equal(result.state.preview?.status, "starting");
    await f.arrived;
    const warm = await f.runtime.prepareChecked(target, undefined, undefined, {
      deferPreview: true,
    });
    assert.equal(warm.state.preview?.attempt, result.state.preview?.attempt);
    let settled = false;
    const waiting = f.runtime.waitForPreview("slow").then((state) => {
      settled = true;
      return state;
    });
    await new Promise((done) => setImmediate(done));
    assert.equal(settled, false);
    f.open();
    const ready = await waiting;
    assert.equal(ready.preview?.status, "ready");
    assert.ok(ready.startup!.previewMs! >= ready.startup!.workspaceMs!);
    assert.ok(
      ready.startup!.steps.some((step) => step.name === "Starting the preview"),
    );
    assert.equal(
      f.docker.calls.filter(
        (args) => args[0] === "exec" && args.at(-1) === "build",
      ).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("saving edits for a watching preview retains its pending HTTP readiness", async () => {
  const f = await deferredPreviewFixture();
  f.definition.refresh = "";
  try {
    const prepared = await f.runtime.prepareChecked(
      fixtureSession("s", f.definition),
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(prepared.error, undefined);
    await f.arrived;
    writeFileSync(resolve(f.runtime.repo("s"), "edited.txt"), "new source");
    const updated = await f.runtime.refreshPreview("s");
    assert.equal(updated.preview?.status, "starting");
    assert.equal(updated.preview?.attempt, prepared.state.preview?.attempt);
    f.open();
    assert.equal(
      (await f.runtime.waitForPreview("s")).preview?.status,
      "ready",
    );
  } finally {
    await f.close();
  }
});

test("configuration changes and sleep cancel old preview checks without publishing stale readiness", async () => {
  for (const action of ["configure", "sleep"]) {
    const f = await deferredPreviewFixture();
    try {
      await f.runtime.prepareChecked(
        fixtureSession("s", f.definition),
        undefined,
        undefined,
        { deferPreview: true },
      );
      await f.arrived;
      if (action === "configure")
        await f.runtime.configure("s", {
          ...f.definition,
          variables: { GENERATION: "new" },
        });
      else await f.runtime.sleep("s");
      f.open();
      await f.runtime.stopPreviewChecks();
      assert.equal(f.runtime.state("s")?.status, "sleeping");
      assert.equal(f.runtime.state("s")?.preview?.status, "none");
      await assert.rejects(
        f.runtime.waitForPreview("s"),
        /Prepare the environment/,
      );
    } finally {
      await f.close();
    }
  }
});

test("worker restart resumes a pending preview check without restarting the application", async () => {
  const f = await deferredPreviewFixture();
  try {
    await f.runtime.prepareChecked(
      fixtureSession("s", f.definition),
      undefined,
      undefined,
      { deferPreview: true },
    );
    await f.arrived;
    await f.runtime.stopPreviewChecks();
    const restarted = new Runtime(f.runtime.config, f.runtime.run);
    const oldAttempt = restarted.state("s")!.preview!.attempt;
    restarted.resumePreviewCheck("s");
    f.open();
    const ready = await restarted.waitForPreview("s");
    assert.equal(ready.preview?.status, "ready");
    assert.equal(ready.preview?.attempt, oldAttempt);
    assert.equal(
      f.docker.calls.filter(
        (args) => args[0] === "exec" && args.at(-1) === "build",
      ).length,
      1,
    );
    await restarted.stopPreviewChecks();
  } finally {
    await f.close();
  }
});

test("watching servers skip only the initial refresh and still support explicit rebuilds", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-watch-build-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    docker.run,
  );
  const definition = {
    ...defaultDefinition(),
    start: "preview",
    ports: [],
    refresh: "build",
    refreshOnPrepare: false,
  };
  const target = fixtureSession("s", definition);
  const first = await r.prepareChecked(target);
  assert.equal(first.error, undefined);
  assert.equal(
    docker.calls.filter((args) => args.at(-1) === "build").length,
    0,
  );
  await r.refreshPreview("s", true);
  assert.equal(
    docker.calls.filter((args) => args.at(-1) === "build").length,
    1,
  );
});

test("a deferred preview failure retains a usable workspace and its causal error", async () => {
  const f = await deferredPreviewFixture();
  try {
    const originalWait = f.runtime.awaitPreview.bind(f.runtime);
    f.runtime.awaitPreview = async () => {
      throw new Error("Preview process exited before port 5173 opened");
    };
    const prepared = await f.runtime.prepareChecked(
      fixtureSession("s", f.definition),
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(prepared.error, undefined);
    await assert.rejects(
      f.runtime.waitForPreview("s"),
      /Preview process exited/,
    );
    assert.equal(f.runtime.state("s")?.status, "ready");
    assert.equal(f.runtime.state("s")?.preview?.status, "failed");
    f.runtime.awaitPreview = originalWait;
    f.open();
    assert.equal(
      (await f.runtime.prepareChecked(fixtureSession("s", f.definition))).state
        .preview?.status,
      "ready",
    );
  } finally {
    await f.close();
  }
});

test("the test command runs bounded in the runtime container, and a passing run is reused until the code or definition changes", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-validate-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const runs: string[][] = [];
  let reply = { code: 0, stdout: "ok", stderr: "" };
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (args[0] === "exec" && args.includes("validate")) {
        runs.push(args);
        return reply;
      }
      return docker.run(cmd, args, options);
    },
  );
  const definition = {
    ...defaultDefinition(),
    ports: [],
    test: "go test ./...",
  };
  await r.prepareChecked(fixtureSession("one", definition));
  const first = await r.validate("one", { timeoutMs: 90_000 });
  assert.equal(first.status, "passed");
  assert.equal(runs.length, 1);
  // The container's own user, variables and /repo; the bound applies inside.
  assert.deepEqual(runs[0].slice(0, 4), [
    "exec",
    "workbench-one-runtime",
    "sh",
    "-c",
  ]);
  assert.match(runs[0][4], /exec timeout -k 10 "\$1" sh -c "\$2"/);
  assert.deepEqual(runs[0].slice(5), ["validate", "90", "go test ./..."]);
  assert.match(
    readFileSync(resolve(r.directory("one"), "logs", "validation.log"), "utf8"),
    /\$ go test \.\/\.\.\.\nok/,
  );
  // Nothing changed: the passing run is reused.
  const again = await r.validate("one");
  assert.equal(again.cached, true);
  assert.equal(runs.length, 1);
  // Changed code runs it again.
  writeFileSync(resolve(r.repo("one"), "main.go"), "package main\n");
  reply = { code: 1, stdout: "", stderr: "permission denied" };
  const failed = await r.validate("one");
  assert.equal(failed.status, "failed");
  assert.equal(failed.code, 1);
  assert.match(failed.output, /permission denied/);
  assert.equal(runs.length, 2);
  // A failure is never reused.
  reply = { code: 0, stdout: "ok", stderr: "" };
  assert.equal((await r.validate("one")).cached, undefined);
  assert.equal(runs.length, 3);
  assert.equal((await r.validate("one")).cached, true);
  // A changed test command runs again.
  await r.configure("one", { ...definition, test: "go test ./pkg/..." });
  await r.validate("one");
  assert.equal(runs.length, 4);
  assert.equal(runs[3].at(-1), "go test ./pkg/...");
  // So does a changed start, rebuild or initial-rebuild setting, which
  // the test may exercise; the idle timeout does not.
  await r.validate("one");
  assert.equal(runs.length, 4);
  const changes = [
    { start: "go run ./cmd/server" },
    { start: "go run ./cmd/server", refresh: "go build ./..." },
    {
      start: "go run ./cmd/server",
      refresh: "go build ./...",
      refreshOnPrepare: false,
    },
  ];
  for (const [i, change] of changes.entries()) {
    await r.configure("one", {
      ...definition,
      test: "go test ./pkg/...",
      ...change,
    });
    await r.validate("one");
    assert.equal(runs.length, 5 + i);
  }
  await r.configure("one", {
    ...definition,
    test: "go test ./pkg/...",
    ...changes[2],
    idleMinutes: 5,
  });
  assert.equal((await r.validate("one")).cached, true);
  assert.equal(runs.length, 7);
  reply = { code: 124, stdout: "", stderr: "" };
  writeFileSync(resolve(r.repo("one"), "main.go"), "package main\n\n");
  assert.equal((await r.validate("one")).status, "timed_out");
  // A caller asking about a definition the session no longer has gets no
  // result: the check and the run happen under the session lock.
  const asked = { ...definition, test: "false" };
  const ran = runs.length;
  await r.configure("one", { ...definition, test: "true" });
  const stale = await r.validate("one", { definition: asked });
  assert.equal(stale.status, "superseded");
  assert.equal(runs.length, ran);
  await r.configure("one", asked);
  reply = { code: 1, stdout: "", stderr: "" };
  assert.equal(
    (await r.validate("one", { definition: asked })).status,
    "failed",
  );
  assert.equal(runs.at(-1)!.at(-1), "false");
  await r.configure("one", { ...definition, test: "" });
  assert.equal((await r.validate("one")).status, "skipped");
  assert.equal(runs.length, 9);
});

test("a ready runtime whose preview was built from another tree rebuilds it on preparation", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-stale-preview-"),
  );
  const root = rootDir.path;
  const scripts: string[] = [];
  let tree = "old-tree";
  const r = new Runtime(
    { root, repositoryRoot: root, image: "test" },
    async (cmd, args) => {
      if (
        cmd === "docker" &&
        args[0] === "exec" &&
        [args.at(-3), args.at(-6)].includes("sh")
      )
        scripts.push(args.at(-1)!);
      if (cmd === "git")
        return {
          code: 0,
          stdout: args.includes("write-tree")
            ? tree
            : args.includes("diff")
              ? ""
              : "rev",
          stderr: "",
        };
      return { code: 0, stdout: "true", stderr: "" };
    },
  );
  const definition = {
    ...defaultDefinition(),
    start: "",
    refresh: "build",
    ports: [],
  };
  mkdirSync(r.repo("session"), { recursive: true });
  mkdirSync(resolve(r.directory("session"), "logs"), { recursive: true });
  writeFileSync(resolve(r.directory("session"), "setup.done"), "done");
  r.save("session", {
    definition,
    baseRevision: "base",
    revision: "base",
    branch: "workbench/session",
    services: [],
    generation: 1,
    status: "ready",
    previewTree: "old-tree",
  });
  const target = {
    session: { id: "session" } as any,
    environment: { definition, branch: "workbench/session" } as any,
    project: { sources: [] } as any,
  };
  // Unchanged tree: the ready runtime is reused as it is.
  assert.equal((await r.prepareChecked(target)).state.status, "ready");
  assert.deepEqual(scripts, []);
  // Following main moved the code: the next preparation rebuilds once.
  tree = "new-tree";
  const rebuilt = await r.prepareChecked(target);
  assert.equal(rebuilt.state.status, "ready", rebuilt.error);
  assert.deepEqual(scripts, ["build"]);
  assert.equal(r.state("session")?.previewTree, "new-tree");
  await r.prepareChecked(target);
  assert.deepEqual(scripts, ["build"]);
  // A watching start command (refreshOnPrepare false) needs no rebuild.
  r.save("session", {
    ...r.state("session")!,
    definition: { ...definition, refreshOnPrepare: false },
  });
  tree = "newer-tree";
  await r.prepareChecked(target);
  assert.deepEqual(scripts, ["build"]);
});
