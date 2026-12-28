import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { command } from "../server/execution.ts";
import { Runtime, idleCacheProjects } from "../server/runtime.ts";
import { idleCacheRetentionMs } from "../server/runtime/types.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

const cache = (name: string, project = "project-1") =>
  `workbench-cache-${project}-${name}`;

/** A runtime whose Docker labels volumes and refuses to remove used ones. */
function fixture(root: string) {
  const docker = fakeDocker();
  const labels = new Map<string, string>();
  const mounts = new Map<string, string[]>();
  const hooks: {
    before?: (args: string[]) => Promise<void> | void;
    anonymous?: string;
    /** Answers of `docker ps`, `volume ls` (added lines) and `network ls`. */
    listing?: Record<string, object>;
  } = {};
  // Containers are inspected by name and removed by id.
  const containerLabels = new Map<string, Record<string, string>>();
  const containerId = (name: string) => `id-of-${name}`;
  const run: typeof command = async (cmd, args, options) => {
    if (cmd !== "docker") return command(cmd, args, options);
    await hooks.before?.(args);
    const last = args.at(-1)!;
    const result = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "volume" && args[1] === "create")
      labels.set(
        last,
        /workbench\.installation=(\S+)/.exec(args.join(" "))?.[1] ?? "",
      );
    if (args[0] === "volume" && args[1] === "ls") {
      docker.calls.push(args);
      const extra: any = hooks.listing?.volume ?? {};
      const lines = [...docker.volumes].map((v) => {
        const project = /^workbench-cache-(project-\d)-/.exec(v)?.[1] ?? "";
        return `${v}\t${project}\t${labels.get(v) ?? ""}\t\t\t`;
      });
      for (const line of extra.stdout?.split("\n") ?? [])
        lines.push(`other\t\t${line}`);
      return { ...result(""), ...extra, stdout: lines.join("\n") };
    }
    if (args[0] === "ps" || (args[0] === "network" && args[1] === "ls")) {
      docker.calls.push(args);
      return { ...result(""), ...hooks.listing?.[args[0]] };
    }
    if (args[0] === "volume" && args[1] === "rm")
      for (const [container, used] of mounts)
        if (docker.containers.has(container) && used.includes(last))
          return { code: 1, stdout: "", stderr: "volume is in use" };
    if (args[0] === "run" && args.includes("-d")) {
      const name = args[args.indexOf("--name") + 1];
      mounts.set(
        name,
        args.flatMap((a) => /^type=volume,src=([^,]+)/.exec(a)?.[1] ?? []),
      );
      containerLabels.set(
        name,
        Object.fromEntries(
          args.flatMap((a, i) =>
            args[i - 1] === "--label" ? [a.split("=") as [string, string]] : [],
          ),
        ),
      );
    }
    const answer = await docker.run(cmd, args, options);
    if (args[0] === "rm")
      for (const name of docker.containers)
        if (containerId(name) === last) docker.containers.delete(name);
    if (args[0] !== "inspect" || !args.join(" ").includes(".Mounts"))
      return answer;
    const label = (key: string) =>
      `${key}=${containerLabels.get(last)?.[key] ?? ""}`;
    return answer.code
      ? answer
      : result(
          [
            containerId(last),
            answer.stdout,
            label("workbench.session"),
            label("workbench.installation"),
            [...(mounts.get(last) ?? []), hooks.anonymous ?? ""].join(" "),
          ].join("\t"),
        );
  };
  const r = new Runtime({ root, repositoryRoot: root, image: "agent" }, run);
  const definition = {
    ...defaultDefinition(),
    setup: "install tools",
    ports: [3000],
    caches: ["bazel"],
    volumes: [{ name: "home", mount: "/data" }],
    services: [
      {
        name: "db",
        image: "postgres:17",
        port: 5432,
        environment: {},
        volume: "db",
      },
    ],
  };
  const prepare = async (id: string) => {
    const { error } = await r.prepareChecked(fixtureSession(id, definition));
    assert.equal(error, undefined);
  };
  const setups = () =>
    docker.calls.filter((a) => a[0] === "exec" && a.at(-1) === "install tools")
      .length;
  const removals = () =>
    docker.calls.filter((a) => a[0] === "rm" || a[1] === "rm");
  const caches = () => [...docker.volumes].filter((v) => v.includes("-cache-"));
  return {
    r,
    docker,
    labels,
    containerLabels,
    hooks,
    definition,
    prepare,
    setups,
    removals,
    caches,
  };
}
const temporary = () =>
  mkdtempDisposableSync(resolve(tmpdir(), "workbench-idle-caches-"));

test("a project is idle only when nothing in it was used for 7 days", () => {
  const now = Date.parse("2026-12-27T12:00:00Z");
  const at = (age: number) => new Date(now - age).toISOString();
  const old = at(idleCacheRetentionMs + 1000);
  const recent = at(idleCacheRetentionMs - 1000);
  const entry = (id: string, o: any = {}): any => ({
    environment: { lastUsedAt: old, ...o.environment },
    session: {
      id,
      projectId: "p",
      status: "idle",
      writer: null,
      lastInteractionAt: old,
      ...o.session,
    },
    project: { archived: false, lastInteractionAt: old, ...o.project },
  });
  assert.deepEqual(
    [...idleCacheProjects([entry("a"), entry("b")], now)],
    [["p", ["a", "b"]]],
  );
  // In days, so the 30 days of `idleRetentionMs` would fail here.
  const unusedFor = (days: number) => {
    const date = at(days * 24 * 60 * 60_000);
    return entry("a", {
      environment: { lastUsedAt: date },
      session: { lastInteractionAt: date },
      project: { lastInteractionAt: date },
    });
  };
  assert.equal(idleCacheProjects([unusedFor(8)], now).size, 1);
  assert.equal(idleCacheProjects([unusedFor(6)], now).size, 0);
  for (const used of [
    { environment: { lastUsedAt: recent } },
    { environment: { lastUsedAt: "never" } },
    { environment: { lastUsedAt: "2026-02-30T00:00:00.000Z" } },
    { environment: { lastUsedAt: undefined } },
    { environment: { operation: { status: "queued" } } },
    { environment: { operation: { status: "running" } } },
    { session: { lastInteractionAt: recent } },
    { session: { lastInteractionAt: "" } },
    { session: { writer: "owner" } },
    { session: { activeExecutionId: "e" } },
    { session: { status: "queued" } },
    { session: { status: "working" } },
    { project: { lastInteractionAt: recent } },
    { project: { lastInteractionAt: undefined } },
    { project: { archived: true } },
  ])
    // One such session keeps the whole project, whatever the order.
    for (const list of [
      [entry("a"), entry("b", used)],
      [entry("b", used), entry("a")],
    ])
      assert.equal(idleCacheProjects(list, now).size, 0, JSON.stringify(used));
  // Another project is judged on its own.
  assert.deepEqual(
    [
      ...idleCacheProjects(
        [
          entry("a", { session: { writer: "owner" } }),
          entry("c", { session: { projectId: "q" } }),
        ],
        now,
      ).keys(),
    ],
    ["q"],
  );
});

test("an idle project loses its caches, snapshots and stopped runtimes, and setup reruns", async () => {
  using dir = temporary();
  const f = fixture(dir.path);
  const { r, docker } = f;
  await f.prepare("one");
  await f.prepare("two");
  await r.sleep("one");
  await r.sleep("two");
  await r.cacheArgs("project-2");
  docker.volumes.add(cache("foreign"));
  f.labels.set(cache("foreign"), "another");
  const snapshots = resolve(dir.path, "setup-cache", "project-1");
  mkdirSync(resolve(snapshots, "a".repeat(64)), { recursive: true });
  const other = resolve(dir.path, "setup-cache", "project-2");
  mkdirSync(other, { recursive: true });
  const ports = r.state("one")!.publicPorts;
  const kept = [...docker.volumes].filter((v) => v.includes("-data-"));
  assert.equal(kept.length, 4);
  docker.calls.length = 0;
  // Nothing goes before setup is due and the snapshots are gone.
  f.hooks.before = (args) => {
    if (args[0] !== "volume" || args[1] !== "rm") return;
    for (const id of ["one", "two"])
      assert.ok(existsSync(resolve(r.directory(id), "setup.stale")));
    assert.ok(!existsSync(snapshots));
  };
  const idle = async () => ["one", "two"];
  const removed = await r.releaseIdleCaches(["project-1"], idle);
  f.hooks.before = undefined;
  for (const name of [
    "npm",
    "playwright",
    "go-build",
    "go-mod",
    "pip",
    "toolchains",
    "bazel",
  ]) {
    assert.ok(removed.includes(cache(name)), name);
    assert.ok(!docker.volumes.has(cache(name)), name);
  }
  assert.ok(removed.includes("setup-cache/project-1"));
  assert.deepEqual(
    docker.calls.filter((a) => a[0] === "rm"),
    [
      ["rm", "id-of-workbench-one-runtime"],
      ["rm", "id-of-workbench-two-runtime"],
    ],
  );
  // Data, backing services, source and other owners' caches stay.
  for (const volume of kept) assert.ok(docker.volumes.has(volume), volume);
  assert.ok(docker.containers.has("workbench-one-db"));
  assert.ok(existsSync(r.repo("one")));
  assert.ok(docker.volumes.has(cache("foreign")));
  assert.ok(docker.volumes.has(cache("npm", "project-2")));
  assert.ok(existsSync(other));
  // Another pass finds nothing to do.
  docker.volumes.delete(cache("foreign"));
  docker.calls.length = 0;
  assert.deepEqual(await r.releaseIdleCaches(["project-1"], idle), []);
  assert.deepEqual(
    docker.calls.map((a) => a.slice(0, 2)),
    [["volume", "ls"]],
  );
  // Every session runs setup again on its next preparation, once.
  await f.prepare("one");
  await f.prepare("two");
  assert.equal(f.setups(), 2);
  assert.deepEqual(r.state("one")!.publicPorts, ports);
  assert.ok(docker.volumes.has(cache("toolchains")));
  await r.sleep("one");
  await f.prepare("one");
  assert.equal(f.setups(), 2);
});

test("a session that must keep its container keeps the project untouched", async () => {
  using dir = temporary();
  const f = fixture(dir.path);
  await f.prepare("one");
  await f.prepare("two");
  await f.r.sleep("one");
  const before = f.caches();
  const idle = async () => ["one", "two"];
  f.docker.calls.length = 0;
  // Awake.
  assert.deepEqual(await f.r.releaseIdleCaches(["project-1"], idle), []);
  await f.r.sleep("two");
  f.docker.calls.length = 0;
  // Its image declared a volume without a name, which may hold data.
  f.hooks.anonymous = "b".repeat(64);
  assert.deepEqual(await f.r.releaseIdleCaches(["project-1"], idle), []);
  f.hooks.anonymous = undefined;
  // Another session's or installation's container has the name, or one that
  // doesn't say whose it is.
  const runtime = "workbench-two-runtime";
  const own = f.containerLabels.get(runtime)!;
  assert.ok(own["workbench.session"] && own["workbench.installation"]);
  for (const labels of [
    { ...own, "workbench.installation": "another" },
    { ...own, "workbench.session": "one" },
    { "workbench.session": "two" },
    { "workbench.installation": own["workbench.installation"] },
    {},
  ]) {
    f.containerLabels.set(runtime, labels as Record<string, string>);
    assert.deepEqual(
      await f.r.releaseIdleCaches(["project-1"], idle),
      [],
      JSON.stringify(labels),
    );
  }
  f.containerLabels.set(runtime, own);
  // Work started since the listing.
  assert.deepEqual(
    await f.r.releaseIdleCaches(["project-1"], async () => undefined),
    [],
  );
  assert.deepEqual(f.removals(), []);
  assert.deepEqual(f.caches(), before);
  assert.ok(!existsSync(resolve(f.r.directory("one"), "setup.stale")));
});

test("caches survive work that starts before their removal", async () => {
  using dir = temporary();
  const f = fixture(dir.path);
  await f.prepare("one");
  await f.r.sleep("one");
  const before = f.caches();
  let asked = 0;
  const removed = await f.r.releaseIdleCaches(["project-1"], async () => {
    if (++asked === 1) return ["one"];
    // Asked again under the lock: a turn created its volumes meanwhile.
    return undefined;
  });
  assert.equal(asked, 2);
  assert.deepEqual(removed, ["workbench-one-runtime"]);
  assert.deepEqual(f.caches(), before);
});

test("work that starts during a removal waits and gets new, owned volumes", async () => {
  using dir = temporary();
  const f = fixture(dir.path);
  await f.prepare("one");
  await f.r.sleep("one");
  f.docker.calls.length = 0;
  let work: Promise<unknown> | undefined;
  f.hooks.before = async (args) => {
    if (work || args[0] !== "volume" || args[1] !== "rm") return;
    work = Promise.all([
      f.prepare("one"),
      f.r.cacheArgs("project-1", ["bazel"]),
    ]);
    // Long enough for unguarded work to look at the volumes.
    await new Promise((done) => setTimeout(done, 100));
  };
  await f.r.releaseIdleCaches(["project-1"], async () => ["one"]);
  await work;
  const calls = f.docker.calls.map((a) => a.slice(0, 2).join(" "));
  assert.ok(calls.lastIndexOf("volume rm") < calls.indexOf("volume create"));
  assert.equal(calls.filter((c) => c === "volume create").length, 7);
  assert.equal(f.caches().length, 7);
  assert.equal(f.setups(), 1);
});

test("one project's failure doesn't keep another's caches", async (t) => {
  using dir = temporary();
  const f = fixture(dir.path);
  await f.r.cacheArgs("project-1");
  await f.r.cacheArgs("project-2");
  const errors = t.mock.method(console, "error", () => {});
  const removed = await f.r.releaseIdleCaches(
    ["project-1", "project-2"],
    async (project) => {
      if (project === "project-1") throw new Error("unreachable");
      return [];
    },
  );
  assert.equal(removed.length, 6);
  assert.ok(removed.every((v) => v.includes("project-2")));
  assert.match(String(errors.mock.calls[0].arguments[0]), /unreachable/);
});

test("archived, never prepared and failed sessions don't keep an idle project's caches", async () => {
  using dir = temporary();
  const f = fixture(dir.path);
  const { r, docker } = f;
  // Archived: its container, data and dependencies went already.
  await f.prepare("archived");
  await r.sleep("archived");
  await r.releaseDependencies("archived");
  assert.equal(await r.releaseArchive("archived"), true);
  // Archived before the worker could release anything.
  await f.prepare("archived-late");
  await r.sleep("archived-late");
  // Failed: the environment sleeps after its idle time like a ready one.
  await f.prepare("failed");
  await r.sleep("failed");
  f.hooks.before = (args) => {
    if (args.at(-1) === "install tools") throw new Error("setup broke");
  };
  writeFileSync(resolve(r.directory("failed"), "setup.stale"), "");
  const failed = await r.prepareChecked(fixtureSession("failed", f.definition));
  assert.match(failed.error!, /setup broke/);
  f.hooks.before = undefined;
  assert.equal(r.state("failed")!.status, "failed");
  const listed = (id: string, session = {}): any => ({
    environment: { lastUsedAt: "2026-01-01T00:00:00.000Z" },
    session: {
      id,
      projectId: "project-1",
      status: "idle",
      writer: null,
      lastInteractionAt: "2026-01-01T00:00:00.000Z",
      ...session,
    },
    project: { archived: false, lastInteractionAt: "2026-01-01T00:00:00.000Z" },
  });
  const archivedAt = "2026-01-01T00:00:00.000Z";
  const environments = [
    listed("archived", { archivedAt }),
    listed("archived-late", { archivedAt }),
    listed("never"),
    listed("failed"),
  ];
  const idle = async (project: string) =>
    idleCacheProjects(environments).get(project);
  assert.equal((await idle("project-1"))?.length, 4);
  assert.ok(!existsSync(r.directory("never")));
  // Until it sleeps, the failed one keeps them.
  assert.deepEqual(await r.releaseIdleCaches(["project-1"], idle), []);
  await r.sleep("failed");
  await r.releaseIdleCaches(["project-1"], idle);
  assert.deepEqual(f.caches(), []);
  assert.ok(!docker.containers.has("workbench-failed-runtime"));
  assert.ok(!docker.containers.has("workbench-archived-late-runtime"));
  assert.ok(!existsSync(r.directory("never")));
});

// An ended worker can leave each of these. Sleeping would stop containers and
// drop the engine by name, before their owner is known.
for (const status of ["preparing", "ready", "failed"] as const)
  test(`a session awake as ${status} is never put to sleep and keeps the caches`, async () => {
    using dir = temporary();
    const f = fixture(dir.path);
    const { r, docker } = f;
    await f.prepare("one");
    await f.prepare("two");
    await r.sleep("two");
    r.save("one", { ...r.state("one")!, status });
    const idle = async () => ["two", "one"];
    docker.calls.length = 0;
    assert.deepEqual(await r.releaseIdleCaches(["project-1"], idle), []);
    assert.deepEqual(
      docker.calls.filter((a) => a[0] !== "inspect" && a[1] !== "ls"),
      [],
    );
    assert.equal(r.state("one")!.status, status);
    assert.ok(!existsSync(resolve(r.directory("two"), "setup.stale")));
    // Once it was prepared and slept again, they go.
    await f.prepare("one");
    await r.sleep("one");
    await r.releaseIdleCaches(["project-1"], idle);
    assert.deepEqual(f.caches(), []);
  });

test("unlabelled caches go only when nothing shows another installation", async () => {
  using dir = temporary();
  const f = fixture(dir.path);
  const { r, docker } = f;
  await f.prepare("one");
  await r.sleep("one");
  const before = f.caches();
  const own = f.labels.get(cache("npm"))!;
  assert.match(own, /^[0-9a-f]{12}$/);
  for (const name of before) f.labels.set(name, "");
  const snapshots = resolve(dir.path, "setup-cache", "project-1");
  mkdirSync(snapshots, { recursive: true });
  const idle = async () => ["one"];
  const release = () => r.releaseIdleCaches(["project-1"], idle);
  const at = (column: number, value: string) =>
    ["", "", "", ""].with(column, value).join("\t");
  const answers: [string, object][] = [];
  for (const kind of ["volume", "ps", "network"]) {
    // Any of the four labels that name an installation.
    for (const column of [0, 1, 2, 3])
      answers.push([kind, { stdout: `${at(0, own)}\n${at(column, "other")}` }]);
    answers.push([kind, { truncated: true }]);
    if (kind !== "volume") answers.push([kind, { code: 1 }]);
  }
  for (const [kind, answer] of answers) {
    f.hooks.listing = { [kind]: answer };
    docker.calls.length = 0;
    assert.deepEqual(await release(), [], JSON.stringify([kind, answer]));
    // Nothing is given up for caches that stay, on this pass or any other.
    assert.deepEqual(f.removals(), []);
    assert.ok(!docker.calls.some((a) => a[0] === "inspect"));
    assert.ok(!existsSync(resolve(r.directory("one"), "setup.stale")));
    assert.ok(existsSync(snapshots));
  }
  assert.deepEqual(f.caches(), before);
  // Volumes with this installation's label go all the same.
  f.labels.set(cache("npm"), own);
  f.hooks.listing = { ps: { stdout: at(0, "other") } };
  assert.ok((await release()).includes(cache("npm")));
  assert.equal(f.caches().length, before.length - 1);
  // This installation's own labels don't hold them back.
  f.hooks.listing = {
    volume: { stdout: at(2, own) },
    ps: { stdout: at(3, own) },
    network: { stdout: at(0, own) },
  };
  await release();
  assert.deepEqual(f.caches(), []);
});

// Windows removes a directory whatever its mode, so none can be locked there.
test(
  "an interrupted snapshot removal leaves none that could be restored",
  { skip: process.platform === "win32" },
  async (t) => {
    using dir = temporary();
    const f = fixture(dir.path);
    await f.r.cacheArgs("project-1");
    const snapshots = resolve(dir.path, "setup-cache", "project-1");
    const complete = ["a", "b"].map((key) =>
      resolve(snapshots, key.repeat(64), "complete"),
    );
    for (const path of complete) {
      mkdirSync(resolve(path, "..", "node_modules"), { recursive: true });
      writeFileSync(path, "done");
    }
    // Part of a snapshot can't be removed, as when the worker ends midway.
    t.mock.method(console, "error", () => {});
    const locked = resolve(complete[1], "..", "node_modules");
    writeFileSync(resolve(locked, "kept"), "");
    chmodSync(locked, 0o500);
    try {
      await f.r.releaseIdleCaches(["project-1"], async () => []);
      assert.ok(existsSync(locked));
      for (const path of complete) assert.ok(!existsSync(path), path);
      // The caches wait until the snapshots are gone.
      assert.equal(f.caches().length, 6);
    } finally {
      chmodSync(locked, 0o700);
    }
    await f.r.releaseIdleCaches(["project-1"], async () => []);
    assert.ok(!existsSync(snapshots));
    assert.deepEqual(f.caches(), []);
  },
);
