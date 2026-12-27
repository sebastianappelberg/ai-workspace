// Long-idle sessions give back installed dependencies, unless work started
// since they were listed.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  longIdle,
  releaseIdleDependencies,
  type SessionUse,
} from "../server/idle-dependencies.ts";
import { Runtime, idleRetentionMs } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker } from "./runtime-fixture.ts";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const old = ago(idleRetentionMs + 60_000);
const recent = ago(idleRetentionMs - 60_000);

const use = (id: string, session = {}, environment = {}, archived = false) =>
  ({
    session: { id, lastInteractionAt: old, writer: null, ...session },
    environment: { status: "sleeping", lastUsedAt: old, ...environment },
    project: { archived },
  }) as unknown as SessionUse;

async function fixture(t: TestContext, ids: string[]) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-idle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const docker = fakeDocker();
  const runtime = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    docker.run,
  );
  for (const id of ids) {
    const base = await runtime.initialize(id);
    runtime.save(id, {
      definition: { ...defaultDefinition(), ports: [], setup: "npm ci" },
      baseRevision: base,
      revision: base,
      branch: `workbench/${id}`,
      status: "sleeping",
      services: [],
      generation: 0,
    });
    const repo = runtime.repo(id);
    mkdirSync(resolve(repo, "node_modules"));
    writeFileSync(resolve(repo, "node_modules", "installed"), "x");
    writeFileSync(resolve(repo, ".gitignore"), ".env\n");
    writeFileSync(resolve(repo, ".env"), "SECRET=1");
    writeFileSync(resolve(repo, "uncommitted.ts"), "x");
    writeFileSync(resolve(runtime.directory(id), "setup.done"), "done");
  }
  docker.calls.length = 0;
  const logs = t.mock.method(console, "log", () => {});
  const errors = t.mock.method(console, "error", () => {});
  const asked: string[] = [];
  const pass = (
    environments: SessionUse[],
    o: Partial<Parameters<typeof releaseIdleDependencies>[0]> = {},
  ) =>
    releaseIdleDependencies({
      environments,
      busy: (s) => !!s.writer || !!s.activeExecutionId,
      current: async (id) => {
        asked.push(id);
        return environments.find((e) => e.session.id === id)!;
      },
      release: (id, permit) => runtime.releaseDependencies(id, permit),
      stopping: () => false,
      ...o,
    });
  const installed = (id: string) =>
    existsSync(resolve(runtime.repo(id), "node_modules", "installed"));
  return { runtime, docker, logs, errors, asked, pass, installed };
}

test("only sleeping sessions whose both dates are 30 days old are long idle", () => {
  assert.equal(longIdle(use("s")), true);
  for (const used of [
    use("s", { lastInteractionAt: recent }),
    use("s", {}, { lastUsedAt: recent }),
    use("s", { lastInteractionAt: "invalid" }),
    use("s", {}, { lastUsedAt: undefined }),
    use("s", { lastInteractionAt: "2021-02-30T00:00:00.000Z" }),
    use("s", {}, { lastUsedAt: "2021-02-30T00:00:00.000Z" }),
    use("s", {}, { status: "ready" }),
    use("s", {}, { status: "failed" }),
    use("s", { archivedAt: old }),
  ])
    assert.equal(longIdle(used), false);
});

test("a long-idle session gives back dependencies once and keeps the rest", async (t) => {
  const f = await fixture(t, ["idle", "used", "working", "archived"]);
  const listed = [
    use("idle"),
    use("used", { lastInteractionAt: recent }),
    use("working", { activeExecutionId: "e" }),
    use("archived", {}, {}, true),
  ];
  await f.pass(listed);
  assert.equal(f.installed("idle"), false);
  for (const id of ["used", "working", "archived"])
    assert.ok(f.installed(id), id);
  for (const kept of [".env", "uncommitted.ts", ".gitignore"])
    assert.ok(existsSync(resolve(f.runtime.repo("idle"), kept)), kept);
  assert.equal(
    existsSync(resolve(f.runtime.directory("idle"), "setup.done")),
    false,
  );
  // Containers, network and volumes are not touched.
  assert.deepEqual(f.docker.calls, []);
  assert.deepEqual(
    f.logs.mock.calls.map((c) => c.arguments[0]),
    ["Removed installed dependencies of long-idle session idle: node_modules/"],
  );
  // Later passes neither list files, ask the application nor log.
  const git = t.mock.method(f.runtime, "gitResult");
  await f.pass(listed);
  assert.deepEqual(f.asked, ["idle"]);
  assert.equal(git.mock.callCount(), 0);
  assert.equal(f.logs.mock.callCount(), 1);
});

test("removed paths are logged without credentials", async (t) => {
  const f = await fixture(t, ["s"]);
  const path = "secret=hunter2/node_modules";
  mkdirSync(resolve(f.runtime.repo("s"), path), { recursive: true });
  await f.pass([use("s")]);
  assert.equal(existsSync(resolve(f.runtime.repo("s"), path)), false);
  const line = String(f.logs.mock.calls[0].arguments[0]);
  assert.match(line, /secret=\[redacted\]/);
  assert.doesNotMatch(line, /hunter2/);
});

test("a cut Git listing never removes the directory its partial first path names", async (t) => {
  const f = await fixture(t, ["s"]);
  const repo = f.runtime.repo("s");
  await f.runtime.git("s", ["add", "-f", "node_modules/installed"]);
  await f.runtime.git("s", ["commit", "-m", "Vendor dependencies"]);
  writeFileSync(resolve(repo, "node_modules", "installed"), "uncommitted");
  mkdirSync(resolve(repo, "app", "node_modules"), { recursive: true });
  // The real command runner cuts a listing that starts "packages/app/".
  const rest = "node_modules/\0app/node_modules/\0";
  const script = `process.stdout.write("packages/app/" + ${JSON.stringify(rest)} + "x".repeat(${1_000_000 - rest.length}))`;
  const listed = await command(process.execPath, ["-e", script]);
  assert.equal(listed.truncated, true);
  assert.ok(listed.stdout.startsWith(rest));
  const git = f.runtime.gitResult.bind(f.runtime);
  t.mock.method(f.runtime, "gitResult", (id: string, args: string[]) =>
    args[0] === "ls-files" ? Promise.resolve(listed) : git(id, args),
  );
  await f.pass([use("s")]);
  assert.ok(f.installed("s"));
  assert.equal(existsSync(resolve(repo, "app", "node_modules")), false);
});

test("a path that was not decoded exactly never removes the directory it then names", async (t) => {
  const f = await fixture(t, ["s"]);
  const repo = f.runtime.repo("s");
  // An invalid byte, and a character split across two reads.
  const script = `
    process.stdout.write(Buffer.from([0xff]));
    process.stdout.write("/node_modules/\\0node_modules/\\0");
    process.stdout.write(Buffer.from([0xc3]));
    setTimeout(() => {
      process.stdout.write(Buffer.from([0xa9]));
      process.stdout.write("/node_modules/\\0");
    }, 200);`;
  const listed = await command(process.execPath, ["-e", script]);
  const misread = ["\ufffd/node_modules", "\ufffd\ufffd/node_modules"];
  assert.deepEqual(listed.stdout.split("\0"), [
    `${misread[0]}/`,
    "node_modules/",
    `${misread[1]}/`,
    "",
  ]);
  for (const path of misread) {
    mkdirSync(resolve(repo, path), { recursive: true });
    writeFileSync(resolve(repo, path, "tracked"), "x");
    await f.runtime.git("s", ["add", "-f", `${path}/tracked`]);
  }
  await f.runtime.git("s", ["commit", "-m", "Vendor dependencies"]);
  for (const path of misread)
    writeFileSync(resolve(repo, path, "tracked"), "uncommitted");
  const git = f.runtime.gitResult.bind(f.runtime);
  t.mock.method(f.runtime, "gitResult", (id: string, args: string[]) =>
    args[0] === "ls-files" ? Promise.resolve(listed) : git(id, args),
  );
  await f.pass([use("s")]);
  for (const path of misread)
    assert.ok(existsSync(resolve(repo, path, "tracked")), path);
  assert.equal(f.installed("s"), false);
});

test("work that started since the listing keeps the dependencies", async (t) => {
  const f = await fixture(t, ["s"]);
  const listed = [use("s")];
  // The records changed: a turn was claimed, or came and went.
  for (const now of [
    use("s", { activeExecutionId: "e", writer: "agent" }),
    use("s", {}, { lastUsedAt: ago(0) }),
  ]) {
    await f.pass(listed, { current: async () => now });
    assert.ok(f.installed("s"));
  }
  // A read-only turn left the lock after its checkout and still runs here.
  let running = false;
  await f.pass(listed, {
    busy: () => running,
    current: async () => {
      running = true;
      return listed[0];
    },
  });
  assert.ok(f.installed("s"));
  assert.ok(existsSync(resolve(f.runtime.directory("s"), "setup.done")));
});

test("a turn starting during removal waits for it at the session lock", async (t) => {
  const f = await fixture(t, ["s"]);
  const listed = [use("s")];
  let checkout: Promise<boolean> | undefined;
  await f.pass(listed, {
    current: async () => {
      // As a read-only turn's checkout does before its agent starts.
      checkout = f.runtime
        .checkout(listed[0].session, listed[0].environment)
        .then(() => f.installed("s"));
      return listed[0];
    },
  });
  assert.equal(await checkout, false);
});

test("one session's failure is logged and the others still give back", async (t) => {
  const f = await fixture(t, ["a", "b"]);
  const listed = [use("a"), use("b")];
  await f.pass(listed, {
    current: async (id) => {
      if (id === "a") throw new Error("unreachable");
      return listed[1];
    },
  });
  assert.ok(f.installed("a"));
  assert.equal(f.installed("b"), false);
  assert.match(
    String(f.errors.mock.calls[0].arguments[0]),
    /idle a: .*unreachable/,
  );
});
