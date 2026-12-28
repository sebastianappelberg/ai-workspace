import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
  existsSync,
  lstatSync,
  mkdtempDisposableSync,
  readdirSync,
  renameSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  Runtime,
  hash,
  idleRetentionMs,
  projectTmpfs,
  setupCacheSnapshots,
} from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { defaultDefinition } from "../shared/types.ts";
import { definitionSchema } from "../server/validation.ts";
import { previewOwnerToken } from "../server/auth.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

// Setup orchestration uses a file-service double, just as it uses fake Docker.
// The real openat helper and its security boundary run in test:containers.
function mockSetupInputs(t: TestContext, runtime: Runtime) {
  t.mock.method(runtime, "read", async (id: string, path: string) => {
    const file = resolve(runtime.repo(id), path);
    if (lstatSync(file).isSymbolicLink())
      throw new Error("Unsafe fixture input");
    const bytes = readFileSync(file);
    return { path, content: bytes.toString("utf8"), version: hash(bytes) };
  });
}

test("runtimes get project caches, stable preview ports, data volumes and a one-time seed", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-prepare-args-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    {
      root,
      repositoryRoot: root,
      image: "agent",
      previewPorts: [42100, 42199],
      workerToken: "worker-test-secret",
    },
    docker.run,
  );
  const definition = {
    ...defaultDefinition(),
    ports: [5173],
    volumes: [{ name: "home", mount: "/data" }],
    seed: "node seed.js",
  };
  const first = await r.prepareChecked(fixtureSession("one", definition));
  assert.equal(first.error, undefined);
  const run = docker.started("workbench-one-runtime")!.join(" ");
  const port = r.state("one")!.publicPorts![5173];
  assert.ok(port >= 42100 && port <= 42199);
  // The workbench's door holds the session's address; Docker picks the
  // loopback port it forwards to.
  assert.ok(run.includes("-p 127.0.0.1::5173"));
  assert.ok(
    run.includes(
      `WORKBENCH_OWNER_TOKEN=${previewOwnerToken("worker-test-secret", "one")}`,
    ),
  );
  assert.ok(
    run.includes(`WORKBENCH_PUBLIC_URL_5173=http://s-one.localhost:${port}`),
  );
  assert.ok(
    run.includes(
      "type=volume,src=workbench-cache-project-1-npm,dst=/var/cache/workbench/npm -e npm_config_cache=/var/cache/workbench/npm",
    ),
  );
  assert.ok(
    run.includes("PLAYWRIGHT_BROWSERS_PATH=/var/cache/workbench/ms-playwright"),
  );
  assert.ok(run.includes("type=volume,src=workbench-one-data-home,dst=/data"));
  // New volumes belong to the runtime user; the seed ran exactly once.
  assert.ok(
    docker.calls.some(
      (a) =>
        a.includes("chown") &&
        a.includes("type=volume,src=workbench-one-data-home,dst=/volume"),
    ),
  );
  const seeds = () =>
    docker.calls.filter((a) => a[0] === "exec" && a.at(-1) === "node seed.js")
      .length;
  assert.equal(seeds(), 1);
  assert.ok(!existsSync(resolve(r.directory("one"), "seed.pending")));
  await r.sleep("one");
  docker.containers.delete("workbench-one-runtime");
  await r.prepareChecked(fixtureSession("one", definition));
  assert.equal(seeds(), 1);
  // A replaced container keeps its port; another session gets its own.
  assert.equal(r.state("one")!.publicPorts![5173], port);
  await r.prepareChecked(fixtureSession("two", definition));
  assert.notEqual(r.state("two")!.publicPorts![5173], port);
  // Saved project data replaces the seed for new sessions.
  await r.prepareChecked(
    fixtureSession("three", definition, {
      data: { snapshot: "abc", volumes: ["home"] },
    }),
  );
  assert.ok(
    docker.calls.some(
      (a) =>
        a.includes(
          "type=volume,src=workbench-project-project-1-abc-data-home,dst=/from,readonly",
        ) && a.includes("type=volume,src=workbench-three-data-home,dst=/to"),
    ),
  );
  assert.equal(seeds(), 2);
  // Resetting data recreates the volumes, so the seed runs again.
  await r.resetData("two");
  assert.ok(!docker.volumes.has("workbench-two-data-home"));
  await r.prepareChecked(fixtureSession("two", definition));
  assert.equal(seeds(), 3);
});

test("declared caches are shared by the project's sessions alongside built-in toolchain caches, whose commands are on PATH", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-cache-args-"),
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
    caches: ["bazel"],
    variables: { BAZEL_CACHE: "/var/cache/workbench/bazel" },
  };
  for (const id of ["one", "two"]) {
    const prepared = await r.prepareChecked(fixtureSession(id, definition));
    assert.equal(prepared.error, undefined);
    const run = docker.started(`workbench-${id}-runtime`)!.join(" ");
    for (const mount of [
      "type=volume,src=workbench-cache-project-1-bazel,dst=/var/cache/workbench/bazel",
      "type=volume,src=workbench-cache-project-1-go-build,dst=/var/cache/workbench/go-build -e GOCACHE=/var/cache/workbench/go-build",
      "type=volume,src=workbench-cache-project-1-go-mod,dst=/var/cache/workbench/go-mod -e GOMODCACHE=/var/cache/workbench/go-mod",
      "type=volume,src=workbench-cache-project-1-pip,dst=/var/cache/workbench/pip -e PIP_CACHE_DIR=/var/cache/workbench/pip",
      "type=volume,src=workbench-cache-project-1-toolchains,dst=/var/cache/workbench/toolchains -e WORKBENCH_TOOLCHAINS=/var/cache/workbench/toolchains",
      // Commands setup links into the toolchains cache follow the image's,
      // so a project cannot replace the image's own commands.
      "PATH=/usr/local/bin:/usr/bin:/bin:/var/cache/workbench/toolchains/bin",
    ])
      assert.ok(run.includes(mount), mount);
  }
  // Changing the caches recreates the runtime container with its new mounts.
  await r.configure("one", { ...definition, caches: [] });
  assert.ok(
    docker.calls.some((a) => a.join(" ") === "rm -fv workbench-one-runtime"),
  );
  for (const caches of [
    ["npm"],
    ["ms-playwright"],
    ["go-build"],
    ["pip"],
    ["toolchains"],
    ["a", "a"],
    ["Go"],
  ])
    assert.equal(
      definitionSchema.safeParse({ ...definition, caches }).success,
      false,
      caches.join(","),
    );
});

test("archived sessions give back installed dependencies but keep source, tracked files and other ignored files", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-dependencies-"),
  );
  const root = rootDir.path;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    fakeDocker().run,
  );
  const definition = { ...defaultDefinition(), ports: [], setup: "npm ci" };
  const base = await r.initialize("s");
  const repo = r.repo("s");
  const file = (path: string, content = "x") => {
    mkdirSync(resolve(repo, path, ".."), { recursive: true });
    writeFileSync(resolve(repo, path), content);
  };
  // A tracked directory that happens to use a dependency name stays.
  file("vendor/.cache/kept.txt");
  await r.git("s", ["add", "-f", "vendor/.cache/kept.txt"]);
  await r.git("s", ["commit", "-m", "Vendor cache"]);
  writeFileSync(resolve(repo, ".gitignore"), ".env\n");
  file(".env", "SECRET=1");
  file("node_modules/pkg/index.js");
  file("packages/app/node_modules/dep/index.js");
  file(".venv/bin/python");
  file("src/main.ts");
  r.save("s", {
    definition,
    baseRevision: base,
    revision: base,
    branch: "workbench/s",
    status: "ready",
    services: [],
    generation: 0,
  });
  const done = resolve(r.directory("s"), "setup.done");
  writeFileSync(done, "done");
  // A running environment keeps everything.
  assert.deepEqual(await r.releaseDependencies("s"), []);
  r.save("s", { ...r.state("s")!, status: "sleeping" });
  assert.deepEqual((await r.releaseDependencies("s")).sort(), [
    ".venv/",
    "node_modules/",
    "packages/app/node_modules/",
  ]);
  for (const gone of ["node_modules", "packages/app/node_modules", ".venv"])
    assert.equal(existsSync(resolve(repo, gone)), false, gone);
  for (const kept of ["vendor/.cache/kept.txt", ".env", "src/main.ts"])
    assert.ok(existsSync(resolve(repo, kept)), kept);
  // Setup runs again on wake; until then there is nothing more to remove.
  assert.equal(existsSync(done), false);
  file("node_modules/late/index.js");
  assert.deepEqual(await r.releaseDependencies("s"), []);
  assert.ok(existsSync(resolve(repo, "node_modules/late/index.js")));
  assert.equal(
    readFileSync(resolve(r.directory("s"), "git", "info", "exclude"), "utf8"),
    "node_modules/\n.venv/\n.cache/\n.workbench-*\n",
  );
  const steps: string[] = [];
  await r.prepareChecked(fixtureSession("s", definition), undefined, (t) =>
    steps.push(t),
  );
  assert.ok(steps.includes("Running setup"));
});

test("definitions validate data volumes, seeds and engines with reserved names", () => {
  const base = { ...defaultDefinition() };
  assert.ok(
    definitionSchema.safeParse({
      ...base,
      volumes: [{ name: "home", mount: "/data" }],
      seed: "npm run seed",
      engine: { preload: ["workspace-agent:local"] },
    }).success,
  );
  for (const invalid of [
    { volumes: [{ name: "home", mount: "/home/agent" }] },
    { volumes: [{ name: "home", mount: "/var/lib/docker" }] },
    { volumes: [{ name: "Home", mount: "/data" }] },
    {
      volumes: [
        { name: "a", mount: "/data" },
        { name: "b", mount: "/data" },
      ],
    },
    {
      volumes: [{ name: "db", mount: "/data" }],
      services: [
        {
          name: "db",
          image: "postgres:17-alpine",
          port: 5432,
          environment: {},
          volume: "db",
        },
      ],
    },
    {
      services: [
        { name: "engine", image: "redis", port: 6379, environment: {} },
      ],
    },
    { engine: { preload: ["image; rm -rf /"] } },
    { variables: { WORKBENCH_PUBLIC_URL_5173: "http://evil.example" } },
    { allowContainerEngine: true },
  ])
    assert.equal(
      definitionSchema.safeParse({ ...base, ...invalid }).success,
      false,
      JSON.stringify(invalid),
    );
});

test("setup snapshots reuse ignored dependencies only for the same project, image and input contents", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-setup-cache-"));
  const docker = fakeDocker();
  const installed: string[] = [];
  const images = new Map<string, string>();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    async (cmd, args, options) => {
      if (cmd === "docker" && args[0] === "run" && args.includes("-d"))
        images.set(
          args[args.indexOf("--name") + 1],
          args.includes("different-image") ? "sha256:new" : "sha256:original",
        );
      if (
        cmd === "docker" &&
        args[0] === "inspect" &&
        args.includes("{{.Image}}")
      )
        return { code: 0, stdout: images.get(args.at(-1)!) || "", stderr: "" };
      if (cmd === "docker" && args[0] === "exec" && args.at(-1) === "install") {
        const id = args[1].replace(/^workbench-/, "").replace(/-runtime$/, "");
        installed.push(id);
        const dependencies = resolve(r.repo(id), "node_modules");
        mkdirSync(dependencies, { recursive: true });
        writeFileSync(resolve(dependencies, "installed"), "cached package");
      }
      return docker.run(cmd, args, options);
    },
  );
  mockSetupInputs(t, r);
  const definition = {
    ...defaultDefinition(),
    setup: "install",
    ports: [],
    setupCache: { inputs: ["lock.txt"], directories: ["node_modules"] },
  };
  const initialize = async (id: string, lock = "v1") => {
    const base = await r.initialize(id);
    writeFileSync(resolve(r.repo(id), "lock.txt"), lock);
    r.save(id, {
      definition,
      baseRevision: base,
      revision: base,
      branch: `workbench/${id}`,
      status: "sleeping",
      generation: 0,
      services: [],
    });
  };
  try {
    for (const id of ["one", "two", "changed", "other"])
      await initialize(id, id === "changed" ? "v2" : "v1");
    assert.equal(
      (await r.prepareChecked(fixtureSession("one", definition))).error,
      undefined,
    );
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one"]);
    // Saving and restoring both date the snapshot; an unused one goes, and
    // the next preparation runs setup.
    const snapshots = resolve(root, "setup-cache", "project-1");
    const [saved] = readdirSync(snapshots);
    const snapshot = resolve(snapshots, saved);
    assert.ok(Date.now() - lstatSync(snapshot).mtimeMs < 60_000);
    const old = new Date(Date.now() - idleRetentionMs - 60_000);
    const again = async () => {
      await r.sleep("two");
      assert.deepEqual(await r.releaseDependencies("two"), ["node_modules/"]);
      const target = fixtureSession("two", definition);
      assert.equal((await r.prepareChecked(target)).error, undefined);
      assert.ok(existsSync(resolve(r.repo("two"), "node_modules/installed")));
    };
    utimesSync(snapshot, old, old);
    await again();
    assert.deepEqual(installed, ["one"]);
    assert.ok(Date.now() - lstatSync(snapshot).mtimeMs < 60_000);
    utimesSync(snapshot, old, old);
    assert.deepEqual(await r.maintainSetupCaches([]), [
      `setup-cache/project-1/${saved}`,
    ]);
    await again();
    assert.deepEqual(installed.splice(1), ["two"]);
    assert.equal(
      readFileSync(resolve(r.repo("two"), "node_modules", "installed"), "utf8"),
      "cached package",
    );
    assert.equal(
      (await r.prepareChecked(fixtureSession("changed", definition))).error,
      undefined,
    );
    assert.equal(
      (
        await r.prepareChecked(
          fixtureSession("other", definition, { id: "other-project" }),
        )
      ).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other"]);
    // Losing a warm container must recreate it before inspecting its image.
    docker.containers.delete(r.name("two"));
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other"]);
    writeFileSync(resolve(r.repo("two"), "lock.txt"), "v3");
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other", "two"]);
    await r.configure("two", { ...definition, image: "different-image" });
    assert.ok(!existsSync(resolve(r.directory("two"), "setup.done")));
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other", "two", "two"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup cache maintenance keeps recent snapshots and drops leftovers and archived projects", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-setup-maintain-"));
  const r = new Runtime({ root, repositoryRoot: root, image: "unused" });
  const key = (n: number) => String(n).repeat(64);
  const copy = (n: number) =>
    `${key(n)}-00000000-0000-4000-8000-00000000000${n}`;
  const at = (path: string, minutesAgo: number) => {
    const when = new Date(Date.now() - minutesAgo * 60_000);
    utimesSync(resolve(root, "setup-cache", path), when, when);
  };
  const make = (path: string, minutesAgo: number) => {
    mkdirSync(resolve(root, "setup-cache", path, "node_modules"), {
      recursive: true,
    });
    at(path, minutesAgo);
  };
  try {
    make(`live/${key(1)}`, 30);
    make(`live/${key(2)}`, 10);
    make(`live/${key(3)}`, 20);
    make(`live/${copy(4)}`, 120);
    make(`live/${copy(5)}`, 5);
    make("live/unrelated", 600);
    make(`archived/${key(1)}`, 1);
    assert.equal(setupCacheSnapshots, 2);
    assert.deepEqual(
      (await r.maintainSetupCaches(["archived"])).sort(),
      [
        "setup-cache/archived",
        `setup-cache/live/${copy(4)}`,
        `setup-cache/live/${key(1)}`,
      ].sort(),
    );
    assert.deepEqual(readdirSync(resolve(root, "setup-cache")), ["live"]);
    // The two most recently used snapshots, a copy that may still be in
    // progress elsewhere, and names that aren't the cache's own stay.
    assert.deepEqual(
      readdirSync(resolve(root, "setup-cache", "live")).sort(),
      [key(2), key(3), copy(5), "unrelated"].sort(),
    );
    assert.deepEqual(await r.maintainSetupCaches([]), []);
    // Unused for 30 days, even one of the two most recent goes.
    const days = 24 * 60;
    at(`live/${key(2)}`, 30 * days + 1);
    at(`live/${key(3)}`, 30 * days - 1);
    assert.deepEqual(await r.maintainSetupCaches([]), [
      `setup-cache/live/${key(2)}`,
    ]);
    assert.deepEqual(
      readdirSync(resolve(root, "setup-cache", "live")).sort(),
      [key(3), copy(5), "unrelated"].sort(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup cache rejects tracked source and unsafe inputs and never caches a failed setup", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-cache-boundary-"));
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    async (cmd, args, options) => {
      if (cmd === "docker" && args.at(-1) === "fail")
        return { code: 1, stdout: "", stderr: "setup failed" };
      return docker.run(cmd, args, options);
    },
  );
  mockSetupInputs(t, r);
  const definition = {
    ...defaultDefinition(),
    setup: "fail",
    ports: [],
    setupCache: { inputs: ["lock.txt"], directories: ["node_modules"] },
  };
  try {
    const base = await r.initialize("s");
    writeFileSync(resolve(r.repo("s"), "lock.txt"), "v1");
    r.save("s", {
      definition,
      baseRevision: base,
      revision: base,
      branch: "workbench/s",
      status: "sleeping",
      generation: 0,
      services: [],
    });
    const failed = await r.prepareChecked(fixtureSession("s", definition));
    assert.match(failed.error!, /setup failed/);
    assert.ok(!existsSync(resolve(r.directory("s"), "setup.done")));
    const linked = resolve(r.repo("s"), "lock-link");
    symlinkSync("lock.txt", linked);
    await r.configure("s", {
      ...definition,
      setupCache: { ...definition.setupCache, inputs: ["lock-link"] },
    });
    assert.match(
      (await r.prepareChecked(fixtureSession("s", definition))).error!,
      /unsafe/i,
    );
    await r.configure("s", {
      ...definition,
      setupCache: { ...definition.setupCache, directories: ["source"] },
    });
    mkdirSync(resolve(r.repo("s"), "source"));
    writeFileSync(resolve(r.repo("s"), "source", "code.txt"), "tracked source");
    await r.git("s", ["add", "source"]);
    assert.match(
      (await r.prepareChecked(fixtureSession("s", definition))).error!,
      /wholly ignored/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archived sessions give back containers, network, built image and data not saved as project data", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-release-archive-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const service = (name: string, volume?: string) => ({
    name,
    image: "postgres:17",
    port: 5432,
    environment: {},
    ...(volume && { volume }),
  });
  const definition = {
    ...defaultDefinition(),
    ports: [],
    volumes: [{ name: "home", mount: "/data" }],
    services: [service("db", "db"), service("cache")],
    engine: true,
    seed: "node seed.js",
  };
  const session = (id: string) =>
    fixtureSession(id, definition, { allowContainerEngine: true });
  assert.equal((await r.prepareChecked(session("one"))).error, undefined);
  // Every session resource names this installation.
  const [, installation] = r.sessionLabels("one");
  assert.ok(docker.started("workbench-one-runtime")!.includes(installation));
  assert.ok(docker.started("workbench-one-db")!.includes(installation));
  for (const volume of ["data-home", "data-db", "engine-shared"])
    assert.ok(docker.volumes.has(`workbench-one-${volume}`), volume);
  // A running runtime is never released.
  assert.equal(await r.releaseArchive("one"), false);
  await r.sleep("one");
  r.save("one", {
    ...r.state("one")!,
    definition: {
      ...r.state("one")!.definition,
      build: { dockerfile: "Dockerfile", context: "." },
    },
  });
  docker.volumes.add("workbench-one-checkout");
  docker.calls.length = 0;
  assert.equal(await r.releaseArchive("one"), true);
  assert.ok(!docker.volumes.has("workbench-one-checkout"));
  for (const container of ["runtime", "engine", "db", "cache"])
    assert.ok(!docker.containers.has(`workbench-one-${container}`));
  const commands = docker.calls.map((a) => a.join(" "));
  // Removing a container also removes the unnamed volumes its image declared.
  assert.ok(commands.includes("rm -fv workbench-one-cache"));
  assert.ok(commands.includes("network rm workbench-one-network"));
  assert.ok(commands.includes("image rm workbench-one-image"));
  for (const volume of ["data-home", "data-db", "engine-shared"])
    assert.ok(!docker.volumes.has(`workbench-one-${volume}`), volume);
  // Released once; restoring recreates everything, and the seed runs again.
  docker.calls.length = 0;
  assert.equal(await r.releaseArchive("one"), false);
  assert.equal(docker.calls.length, 0);
  r.save("one", { ...r.state("one")!, definition });
  assert.equal((await r.prepareChecked(session("one"))).error, undefined);
  assert.ok(docker.containers.has("workbench-one-runtime"));
  assert.ok(docker.volumes.has("workbench-one-data-home"));
  assert.ok(
    docker.calls.some((a) => a[0] === "exec" && a.at(-1) === "node seed.js"),
  );
  assert.equal(r.state("one")!.releasedArchive, undefined);
  // A session released before data was released too is released again.
  await r.sleep("one");
  r.save("one", { ...r.state("one")!, released: true } as any);
  assert.equal(await r.releaseArchive("one"), true);
  assert.ok(!docker.volumes.has("workbench-one-data-home"));
  // A volume Docker refuses to remove is tried again on the next pass.
  const busy = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) =>
      args.join(" ") === "volume rm workbench-one-data-home"
        ? { code: 1, stdout: "", stderr: "volume is in use" }
        : docker.run(cmd, args, options),
  );
  r.save("one", { ...r.state("one")!, releasedArchive: undefined });
  assert.equal(await busy.releaseArchive("one"), false);
  assert.equal(busy.state("one")!.releasedArchive, undefined);
  // Saved project data is never part of a session's release.
  docker.volumes.add("workbench-project-project-1-abc-data-home");
  await r.prepareChecked(
    fixtureSession("two", definition, {
      allowContainerEngine: true,
      data: { snapshot: "abc", volumes: ["home"] },
    }),
  );
  await r.sleep("two");
  assert.equal(await r.releaseArchive("two"), true);
  assert.ok(!docker.volumes.has("workbench-two-data-home"));
  assert.ok(docker.volumes.has("workbench-project-project-1-abc-data-home"));
});

test("dependencies that can't be listed or inspected stay due for release", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-release-retry-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  let listing: "fails" | "replaced" | undefined;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    async (cmd, args, options) => {
      if (!args.includes("--ignored")) return docker.run(cmd, args, options);
      if (listing === "fails")
        return { code: 128, stdout: "", stderr: "fatal: out of memory" };
      const result = await docker.run(cmd, args, options);
      if (listing === "replaced") {
        renameSync(resolve(repo, "app"), resolve(repo, "moved"));
        writeFileSync(resolve(repo, "app"), "a file");
      }
      return result;
    },
  );
  const base = await r.initialize("s");
  const repo = r.repo("s");
  for (const path of ["node_modules/dep", "app/node_modules/dep"]) {
    mkdirSync(resolve(repo, path), { recursive: true });
    writeFileSync(resolve(repo, path, "index.js"), "x");
  }
  // Git lists a folder that only holds ignored files as a whole.
  writeFileSync(resolve(repo, "app", "index.ts"), "x");
  r.save("s", {
    definition: { ...defaultDefinition(), ports: [], setup: "npm ci" },
    baseRevision: base,
    revision: base,
    branch: "workbench/s",
    status: "sleeping",
    services: [],
    generation: 0,
  });
  const done = resolve(r.directory("s"), "setup.done");
  writeFileSync(done, "done");
  const kept = () => {
    assert.ok(existsSync(done));
    assert.ok(existsSync(resolve(repo, "node_modules/dep/index.js")));
  };
  listing = "fails";
  assert.deepEqual(await r.releaseDependencies("s"), []);
  kept();
  // Windows reports a path below a file as missing, which is nothing to keep.
  if (process.platform !== "win32") {
    listing = "replaced";
    await assert.rejects(r.releaseDependencies("s"), /ENOTDIR/);
    kept();
    rmSync(resolve(repo, "app"));
    renameSync(resolve(repo, "moved"), resolve(repo, "app"));
  }
  // The next pass finds everything again.
  listing = undefined;
  assert.deepEqual((await r.releaseDependencies("s")).sort(), [
    "app/node_modules/",
    "node_modules/",
  ]);
  assert.ok(!existsSync(done));
  assert.ok(!existsSync(resolve(repo, "node_modules")));
  assert.ok(existsSync(resolve(repo, "app/index.ts")));
});

test("data volumes a changed definition no longer declares are removed", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-configure-volumes-"),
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
    volumes: [
      { name: "home", mount: "/data" },
      { name: "old", mount: "/old" },
    ],
  };
  await r.prepareChecked(fixtureSession("one", definition));
  assert.ok(docker.volumes.has("workbench-one-data-old"));
  await r.configure("one", {
    ...definition,
    volumes: [{ name: "home", mount: "/data" }],
  });
  assert.ok(!docker.volumes.has("workbench-one-data-old"));
  assert.ok(docker.volumes.has("workbench-one-data-home"));
});

test("the orphan sweep removes only this installation's resources of sessions that no longer exist", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-orphans-"),
  );
  const root = rootDir.path;
  const calls: string[][] = [];
  let r: Runtime;
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (cmd !== "docker") return command(cmd, args, options);
      calls.push(args);
      const mine = r.sessionLabels("x")[1].split("=")[1];
      const listing: Record<string, string[]> = {
        ps: ["workbench-gone-runtime\tgone", "workbench-one-runtime\tone"],
        "network ls": [
          "workbench-gone-network\tgone",
          "workbench-one-network\tone",
          "unrelated\tgone",
        ],
        "image ls": ["workbench-gone-image", "workbench-one-image"],
        "volume ls": [
          `workbench-gone-data-home\tgone\t${mine}`,
          "workbench-elsewhere-data-home\telsewhere\tother",
          "workbench-legacy-data-home\tlegacy\t",
          `workbench-one-data-home\tone\t${mine}`,
          "workbench-one-data-old\tone\t",
          `workbench-one-engine-shared\tone\t${mine}`,
        ],
      };
      const key = args[0] === "ps" ? "ps" : `${args[0]} ${args[1]}`;
      return ok((listing[key] ?? []).join("\n"));
    },
  );
  mkdirSync(r.directory("one"), { recursive: true });
  r.save("one", {
    definition: {
      ...defaultDefinition(),
      volumes: [{ name: "home", mount: "/data" }],
    },
    baseRevision: "a",
    revision: "a",
    branch: "b",
    services: [],
    generation: 0,
    status: "sleeping",
  });
  const removed = await r.releaseOrphans();
  assert.deepEqual(removed.sort(), [
    "workbench-gone-data-home",
    "workbench-gone-image",
    "workbench-gone-network",
    "workbench-gone-runtime",
    "workbench-one-data-old",
  ]);
  const [, installation] = r.sessionLabels("x");
  for (const list of calls.filter(
    (a) => ["ps", "network", "image"].includes(a[0]) && a.includes("--filter"),
  ))
    assert.ok(list.includes(`label=${installation}`), list.join(" "));
  calls.length = 0;
  await r.pruneImages();
  assert.deepEqual(
    calls.slice(0, 2).map((a) => a.join(" ")),
    [
      `image prune --force --filter label=${installation}`,
      "image prune --force --filter label=workspace.agent-revision",
    ],
  );
});

test("the default builder's cache is capped with buildx, unless that is off", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-prune-builder-"),
  );
  const root = rootDir.path;
  for (const [buildx, buildCacheLimit, expected] of [
    [true, undefined, "2GB"],
    [true, "20GB", "20GB"],
    [true, "off", undefined],
    [false, undefined, undefined],
  ] as const) {
    const calls: string[] = [];
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent", buildCacheLimit },
      async (cmd, args, options) => {
        if (cmd !== "docker") return command(cmd, args, options);
        calls.push(args.join(" "));
        return args[0] === "buildx" && !buildx
          ? { code: 1, stdout: "", stderr: "unknown command: docker buildx" }
          : { code: 0, stdout: "", stderr: "" };
      },
    );
    await r.pruneImages();
    assert.deepEqual(
      calls.filter((c) => c.startsWith("builder ")),
      expected ? [`builder prune --force --keep-storage ${expected}`] : [],
    );
  }
});

test("archived projects' caches are released; other projects' caches stay", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-release-caches-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) =>
      args[0] === "volume" && args[1] === "ls"
        ? {
            code: 0,
            stdout: [...docker.volumes]
              .map(
                (v) =>
                  `${v}\t${/^workbench-cache-(project-\d)-/.exec(v)?.[1] ?? ""}`,
              )
              .join("\n"),
            stderr: "",
          }
        : docker.run(cmd, args, options),
  );
  await r.cacheArgs("project-1", ["bazel"]);
  await r.cacheArgs("project-2");
  assert.deepEqual(await r.releaseCaches([]), []);
  const removed = await r.releaseCaches(["project-1"]);
  assert.ok(removed.includes("workbench-cache-project-1-bazel"));
  assert.ok(removed.includes("workbench-cache-project-1-toolchains"));
  assert.ok(removed.every((v) => v.startsWith("workbench-cache-project-1-")));
  assert.ok(![...docker.volumes].some((v) => v.includes("project-1")));
  assert.ok(docker.volumes.has("workbench-cache-project-2-npm"));
  // The volumes carry the project they belong to, and the installation, by
  // which deploy/uninstall.sh tells them from others' volumes.
  assert.ok(
    docker.calls.some(
      (a) =>
        a[1] === "create" &&
        a.includes("workbench.cache=project-2") &&
        a.some((arg) => /^workbench\.installation=[0-9a-f]{12}$/.test(arg)) &&
        a.at(-1) === "workbench-cache-project-2-npm",
    ),
  );
});

test("runtimes get an executable /tmp", async () => {
  // Docker adds noexec to a tmpfs unless exec is explicit.
  assert.match(projectTmpfs, /^\/tmp:rw,exec,nosuid,nodev,size=\d+m$/);
  assert.doesNotMatch(projectTmpfs, /noexec/);
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-tmpfs-runtime-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const definition = { ...defaultDefinition(), ports: [] };
  await r.prepareChecked(fixtureSession("one", definition));
  const run = docker.started("workbench-one-runtime")!;
  assert.equal(run[run.indexOf("--tmpfs") + 1], projectTmpfs);
});

test("new runtimes and backing services share the worker pids limit", async () => {
  for (const limit of [undefined, 2048]) {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-pids-"));
    const docker = fakeDocker();
    try {
      const runtime = new Runtime(
        {
          root,
          repositoryRoot: root,
          image: "fixture",
          containerPidsLimit: limit,
        },
        docker.run,
      );
      const definition = {
        ...defaultDefinition(),
        ports: [],
        services: [{ name: "db", image: "postgres", environment: {} }],
      };
      const result = await runtime.prepareChecked(
        fixtureSession("s", definition),
      );
      assert.equal(result.error, undefined);
      for (const role of ["runtime", "db"]) {
        const args = docker.started(`workbench-s-${role}`)!;
        assert.deepEqual(
          args.filter((arg) => arg.startsWith("--pids-limit=")),
          [`--pids-limit=${limit ?? 1024}`],
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("prepare recreates a running or sleeping runtime container when its image tag moves to a new ID", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-stale-runtime-image-"),
  );
  const root = rootDir.path;
  const images = { "workspace-agent:local": "sha256:v1" };
  const docker = fakeDocker(images);
  const r = new Runtime(
    { root, repositoryRoot: root, image: "workspace-agent:local" },
    docker.run,
  );
  const definition = { ...defaultDefinition(), ports: [] };
  const session = fixtureSession("stale", definition);
  const runtimeName = r.name("stale");
  const runs = () =>
    docker.calls.filter(
      (a) => a[0] === "run" && a[a.indexOf("--name") + 1] === runtimeName,
    );
  const removals = () =>
    docker.calls.filter((a) => a[0] === "rm" && a.at(-1) === runtimeName);

  // Initial prepare creates the runtime container from sha256:v1.
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(runs().length, 1);

  // Unchanged image ID reuses the ready container.
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(runs().length, 1);

  // Moving the tag on the host recreates the running container on the next prepare.
  images["workspace-agent:local"] = "sha256:v2";
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(removals().length, 1);
  assert.equal(runs().length, 2);

  // Sleeping stops the container; moving the tag before wake recreates it instead of starting the old one.
  await r.sleep("stale");
  images["workspace-agent:local"] = "sha256:v3";
  const startsBefore = docker.calls.filter(
    (a) => a[0] === "start" && a.at(-1) === runtimeName,
  ).length;
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(removals().length, 2);
  assert.equal(runs().length, 3);
  assert.equal(
    docker.calls.filter((a) => a[0] === "start" && a.at(-1) === runtimeName)
      .length,
    startsBefore,
  );
});

test("runtime image inspection or stale-container removal failures never silently reuse an outdated container", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-stale-fail-closed-"),
  );
  const root = rootDir.path;
  const images = { "workspace-agent:local": "sha256:v1" };
  const base = fakeDocker(images);
  let failInspect: "error" | "empty" | undefined;
  let failRm = false;
  const run: typeof command = async (cmd, args, options) => {
    if (
      cmd === "docker" &&
      args[0] === "inspect" &&
      args.includes("{{.Image}}")
    ) {
      base.calls.push(args);
      if (failInspect === "error")
        return { code: 1, stdout: "", stderr: "daemon busy" };
      if (failInspect === "empty") return { code: 0, stdout: "\n", stderr: "" };
    }
    if (cmd === "docker" && args[0] === "rm" && failRm) {
      base.calls.push(args);
      return { code: 1, stdout: "", stderr: "container removal failed" };
    }
    return base.run(cmd, args, options);
  };
  const r = new Runtime(
    { root, repositoryRoot: root, image: "workspace-agent:local" },
    run,
  );
  const definition = { ...defaultDefinition(), ports: [] };
  const session = fixtureSession("failclosed", definition);
  assert.equal((await r.prepareChecked(session)).error, undefined);

  // Moving the tag while container image inspection fails must fail closed, not reuse.
  images["workspace-agent:local"] = "sha256:v2";
  failInspect = "error";
  const errResult = await r.prepareChecked(session);
  assert.match(errResult.error ?? "", /Cannot inspect runtime container image/);
  assert.equal(errResult.state.status, "failed");

  // Empty inspection output must also fail closed.
  failInspect = "empty";
  const emptyResult = await r.prepareChecked(session);
  assert.match(
    emptyResult.error ?? "",
    /Cannot inspect runtime container image/,
  );
  assert.equal(emptyResult.state.status, "failed");

  // If stale-container removal fails, surface the Docker error without creating a duplicate container.
  failInspect = undefined;
  failRm = true;
  const runsBefore = base.calls.filter(
    (a) =>
      a[0] === "run" && a[a.indexOf("--name") + 1] === r.name("failclosed"),
  ).length;
  const rmResult = await r.prepareChecked(session);
  assert.match(rmResult.error ?? "", /container removal failed/);
  assert.equal(
    base.calls.filter(
      (a) =>
        a[0] === "run" && a[a.indexOf("--name") + 1] === r.name("failclosed"),
    ).length,
    runsBefore,
  );
});

test("missing host tag for an existing runtime container pulls the image before comparing IDs", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-missing-tag-pull-"),
  );
  const root = rootDir.path;
  const images: Record<string, string | undefined> = {
    "node:22": "sha256:node-v1",
  };
  let nextPullId = "sha256:node-v1";
  const base = fakeDocker(images as Record<string, string>);
  const pulls: string[] = [];
  const run: typeof command = async (cmd, args, options) => {
    if (cmd === "docker" && args[0] === "image" && args.includes("{{.Id}}")) {
      base.calls.push(args);
      const name = args.at(-1)!;
      const id = images[name];
      return id
        ? { code: 0, stdout: `${id}\n`, stderr: "" }
        : { code: 1, stdout: "", stderr: `Error: No such image: ${name}` };
    }
    if (cmd === "docker" && args[0] === "pull") {
      base.calls.push(args);
      const name = args.at(-1)!;
      pulls.push(name);
      images[name] = nextPullId;
      return {
        code: 0,
        stdout: `Digest: sha256:${"a".repeat(64)}\nStatus: Image is up to date for ${name}\n`,
        stderr: "",
      };
    }
    return base.run(cmd, args, options);
  };
  const r = new Runtime(
    { root, repositoryRoot: root, image: "workspace-agent:local" },
    run,
  );
  const definition = { ...defaultDefinition(), image: "node:22", ports: [] };
  const session = fixtureSession("missingtag", definition);
  const runtimeName = r.name("missingtag");
  const runs = () =>
    base.calls.filter(
      (a) => a[0] === "run" && a[a.indexOf("--name") + 1] === runtimeName,
    );

  // Initial prepare creates the container from sha256:node-v1.
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(runs().length, 1);

  // Remove the host tag while the container still exists; pulling the same ID
  // recovers and keeps the existing container without recreating it.
  delete images["node:22"];
  nextPullId = "sha256:node-v1";
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.deepEqual(pulls, ["node:22"]);
  assert.equal(runs().length, 1);

  // Sleep, remove the host tag again, and have pull return a newer image ID;
  // prepare pulls the image and recreates the stale container.
  await r.sleep("missingtag");
  delete images["node:22"];
  nextPullId = "sha256:node-v2";
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.deepEqual(pulls, ["node:22", "node:22"]);
  assert.equal(runs().length, 2);
});
