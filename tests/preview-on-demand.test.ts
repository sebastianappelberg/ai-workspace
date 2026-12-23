// A preview that starts when needed and stops when unused, at the runtime:
// state transitions, shared starts, failures and worker restarts.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Runtime, type RuntimeState } from "../server/runtime.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

const yes = async () => true;

/** A session whose application answers whenever its start command ran. */
async function fixture(t: TestContext, overrides: object = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-on-demand-"));
  const docker = fakeDocker();
  const app = {
    running: false,
    broken: false,
    buildFails: false,
    wontEnd: false,
    foreign: false,
  };
  // Lets a test act while a stop ends the application.
  const during: { stop?: () => Promise<void> } = {};
  const events: string[] = [];
  const server = createServer((_req, res) =>
    app.running ? res.end("ok") : res.destroy(),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const ok = { code: 0, stdout: "", stderr: "" };
  let building: Promise<void> | undefined;
  // Ends a build that runs, if it carries the mark.
  let endBuild: (() => void) | undefined;
  const run: Runtime["run"] = async (cmd, args, options) => {
    if (cmd !== "docker") return docker.run(cmd, args, options);
    if (args[0] === "port") return { ...ok, stdout: `127.0.0.1:${port}` };
    if (args[0] !== "exec") return docker.run(cmd, args, options);
    const script = args.at(-1)!;
    if (script === "build") {
      events.push("build");
      const ended = new Promise<boolean>((done) => {
        if (args.includes("WORKBENCH_PREVIEW_BUILD=1"))
          endBuild = () => {
            building = undefined;
            done(true);
          };
      });
      if (await Promise.race([building, ended])) return { ...ok, code: 143 };
      endBuild = undefined;
      return app.buildFails ? { ...ok, code: 1, stdout: "syntax error" } : ok;
    }
    if (script === "install") events.push("setup");
    if (script === "tests") {
      events.push("tests");
      await building;
      return ok;
    }
    if (script.includes("signal.SIGTERM")) {
      if (script.includes("WORKBENCH_PREVIEW_BUILD=1")) {
        if (endBuild) events.push("end build");
        endBuild?.();
        endBuild = undefined;
      }
      if (!script.includes("WORKBENCH_PREVIEW=1")) return ok;
      events.push("stop");
      if (app.wontEnd) return { ...ok, code: 1, stderr: "docker failed" };
      await during.stop?.();
      app.running = false;
    } else if (args[1] === "-d") {
      events.push("start");
      app.running = !app.broken;
      const logs = resolve(root, "sessions", "s", "logs");
      writeFileSync(resolve(logs, "preview.pid"), "2");
    } else if (script.includes("listening.discard"))
      // Whether everything on its ports belongs to it.
      return { ...ok, code: app.foreign ? 1 : 0 };
    else if (args.some((a) => a.includes("/proc/net/tcp")))
      return { ...ok, code: app.running ? 0 : 1 };
    // No start command runs yet as far as `startPreview` can see.
    else if (script.includes("os.kill(pid,0)")) return { ...ok, code: 1 };
    return ok;
  };
  const definition = {
    ...defaultDefinition(),
    start: "serve",
    test: "tests",
    ports: [5173],
    ...overrides,
  };
  const make = () => {
    const runtime = new Runtime(
      { root, repositoryRoot: root, image: "fixture" },
      run,
    );
    runtime.onPreviewChanged = async (_id, state) =>
      void events.push(state.preview!.status);
    return runtime;
  };
  const runtime = make();
  const target = fixtureSession("s", definition);
  t.after(async () => {
    await runtime.stopPreviewChecks();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    runtime,
    make,
    app,
    during,
    events,
    target,
    status: (r = runtime) => r.state("s")?.preview?.status,
    prepare: (options = {}) =>
      runtime.prepareChecked(target, undefined, undefined, {
        deferPreview: true,
        ...options,
      }),
    edit: () => writeFileSync(resolve(runtime.repo("s"), "edit.txt"), "new"),
    /** Holds builds and tests until the result is called. */
    hold() {
      let release!: () => void;
      building = new Promise((done) => (release = done));
      return () => {
        building = undefined;
        release();
      };
    },
  };
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++)
    await new Promise((done) => setTimeout(done, 5));
  assert.ok(check());
};

test("a prepared preview is stopped, starts on request, and stops and starts again on the same address", async (t) => {
  const f = await fixture(t);
  const { state, error } = await f.prepare();
  assert.equal(error, undefined);
  assert.equal(state.status, "ready");
  assert.equal(state.preview?.status, "stopped");
  assert.equal(state.preview?.error, undefined);
  // Its address is registered, though nothing listens there yet.
  assert.equal(state.services.length, 1);
  assert.deepEqual(f.events, []);
  const opened = await f.runtime.waitForPreview("s");
  assert.equal(opened.preview?.status, "ready");
  assert.deepEqual(f.events, ["starting", "stop", "start", "ready"]);
  await f.runtime.stopUnusedPreview("s", yes);
  const stopped = f.runtime.state("s")!;
  assert.equal(stopped.status, "ready");
  assert.equal(stopped.preview?.status, "stopped");
  assert.deepEqual(stopped.services, state.services);
  assert.deepEqual(stopped.publicPorts, state.publicPorts);
  assert.equal(f.app.running, false);
  assert.equal(
    (await f.runtime.waitForPreview("s")).preview?.attempt,
    state.preview?.attempt,
  );
  assert.deepEqual(f.runtime.state("s")!.services, state.services);
});

test("simultaneous requests share one start", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  await Promise.all([
    f.runtime.openPreview("s"),
    f.runtime.openPreview("s"),
    f.runtime.waitForPreview("s"),
    f.runtime.waitForPreview("s"),
  ]);
  assert.equal(f.events.filter((e) => e === "start").length, 1);
});

test("a failed start ends its process and repeats only when asked explicitly", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  f.app.broken = true;
  await f.runtime.openPreview("s");
  await until(() => f.status() === "failed");
  assert.match(
    f.runtime.state("s")!.preview!.error!,
    /exited before port 5173 opened/,
  );
  assert.equal(f.runtime.state("s")!.status, "ready");
  assert.deepEqual(f.events, ["starting", "stop", "start", "stop", "failed"]);
  // A page that keeps reloading asks again and again.
  for (let i = 0; i < 3; i++) await f.runtime.openPreview("s");
  assert.equal(f.status(), "failed");
  assert.equal(f.events.filter((e) => e === "start").length, 1);
  f.app.broken = false;
  await f.runtime.openPreview("s", true);
  await until(() => f.status() === "ready");
  assert.equal(f.runtime.state("s")!.preview!.error, undefined);
});

test("a start waits for running tests, and none begins beside tests a stopped worker left", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  const release = f.hold();
  const tests = f.runtime.validate("s");
  await until(() => f.events.includes("tests"));
  let begun = false;
  const asked = f.runtime.openPreview("s").then(() => (begun = true));
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(begun, false);
  assert.equal(f.status(), "stopped");
  release();
  await tests;
  await asked;
  await until(() => f.status() === "ready");
  await f.runtime.stopUnusedPreview("s", yes);
  const starts = f.events.filter((e) => e === "start").length;
  writeFileSync(resolve(f.runtime.directory("s"), "tests-running"), "left");
  await f.runtime.openPreview("s");
  await assert.rejects(f.runtime.waitForPreview("s"), /No preview is ready/);
  assert.equal(f.events.filter((e) => e === "start").length, starts);
  assert.equal(f.status(), "stopped");
});

test("only an unused preview that nothing else holds stops", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  await f.runtime.waitForPreview("s");
  await f.runtime.stopUnusedPreview("s", async () => false);
  assert.equal(f.status(), "ready");
  // A busy session is left for the next look instead of waited for.
  const release = f.hold();
  const tests = f.runtime.validate("s");
  await until(() => f.events.includes("tests"));
  await f.runtime.stopUnusedPreview("s", () => assert.fail("asked while busy"));
  release();
  await tests;
  assert.equal(f.status(), "ready");
  // Something it didn't start holds its port: nothing of it is ended.
  f.app.foreign = true;
  await f.runtime.stopUnusedPreview("s", () => assert.fail("asked"));
  assert.equal(f.status(), "ready");
  assert.equal(f.app.running, true);
  // A restart that someone asks for works all the same.
  f.runtime.save("s", {
    ...f.runtime.state("s")!,
    preview: { status: "failed", attempt: "a" },
  });
  assert.equal((await f.runtime.waitForPreview("s")).preview?.status, "ready");
});

test("a project can keep its preview always running", async (t) => {
  const f = await fixture(t, { previewAlwaysOn: true });
  assert.equal((await f.prepare()).state.preview?.status, "starting");
  await f.runtime.waitForPreview("s");
  await f.runtime.stopUnusedPreview("s", yes);
  assert.equal(f.status(), "ready");
});

test("a worker that stops during a start leaves it to the next one", async (t) => {
  const f = await fixture(t, { refresh: "build" });
  await f.prepare();
  f.edit();
  f.events.length = 0;
  const release = f.hold();
  await f.runtime.openPreview("s");
  await until(() => f.events.includes("build"));
  // Shutdown doesn't wait for the build.
  await f.runtime.stopPreviewChecks();
  const left = f.runtime.state("s")!;
  assert.equal(left.preview?.status, "starting");
  assert.equal(left.previewLaunching, true);
  // Its build outlives it in the container, and is ended before the next.
  const next = f.make();
  next.resumePreviewCheck("s");
  assert.equal((await next.waitForPreview("s")).preview?.status, "ready");
  await f.runtime.lock("s", async () => {});
  release();
  assert.deepEqual(
    f.events.filter((e) => e.includes("build")),
    ["build", "end build", "build"],
  );
  assert.equal(next.state("s")!.preview?.status, "ready");
  assert.equal(f.events.filter((e) => e === "start").length, 1);
  assert.equal(next.state("s")!.previewLaunching, undefined);
});

test("preparing after a worker stopped during a build ends that build before setup and its own", async (t) => {
  const f = await fixture(t, { setup: "install", refresh: "build" });
  await f.prepare();
  f.edit();
  const release = f.hold();
  await f.runtime.openPreview("s");
  f.events.length = 0;
  await until(() => f.events.includes("build"));
  await f.runtime.stopPreviewChecks();
  // Changed dependency files: the running container isn't reused as it is.
  writeFileSync(resolve(f.runtime.directory("s"), "setup.stale"), "");
  const { state, error } = await f.make().prepareChecked(f.target);
  release();
  assert.equal(error, undefined);
  assert.equal(state.preview?.status, "stopped");
  assert.deepEqual(
    f.events.filter((e) => e.includes("build") || e === "setup"),
    ["build", "end build", "setup", "build"],
  );
});

test("a compiled preview builds the current files once, at its start or while it runs", async (t) => {
  const f = await fixture(t, { refresh: "build" });
  const builds = () => f.events.filter((e) => e === "build").length;
  await f.prepare();
  assert.equal(builds(), 1);
  // Unchanged files are not built again.
  await f.runtime.checkPreview("s");
  assert.equal(builds(), 1);
  await f.runtime.stopUnusedPreview("s", yes);
  f.edit();
  // While stopped, neither an edit nor the next turn's preparation builds.
  await f.runtime.refreshPreview("s");
  await f.prepare();
  assert.equal(builds(), 1);
  await f.runtime.checkPreview("s");
  assert.equal(builds(), 2);
  writeFileSync(resolve(f.runtime.repo("s"), "edit.txt"), "newer");
  await f.runtime.checkPreview("s");
  assert.equal(builds(), 3);
  assert.equal(f.status(), "ready");
  // A build that fails at a start is the preview's failure alone.
  await f.runtime.stopUnusedPreview("s", yes);
  writeFileSync(resolve(f.runtime.repo("s"), "edit.txt"), "broken");
  f.app.buildFails = true;
  await assert.rejects(
    f.runtime.checkPreview("s"),
    /Preview rebuild failed:[\s\S]*syntax error/,
  );
  assert.equal(f.runtime.state("s")!.status, "ready");
  assert.equal(f.status(), "failed");
});

test("during an unfinished merge a preview starts without building or staging", async (t) => {
  const f = await fixture(t, { refresh: "build" });
  await f.prepare();
  const tree = f.runtime.state("s")!.previewTree;
  f.edit();
  f.runtime.merging = async () => true;
  const { preview, previewTree } = await f.runtime.waitForPreview("s");
  assert.equal(preview?.status, "ready");
  assert.equal(previewTree, tree);
  assert.equal(f.events.filter((e) => e === "build").length, 1);
});

test("a definition proof still proves that the start command opens", async (t) => {
  const f = await fixture(t);
  // Prepared but never started: the reused environment proves nothing yet.
  await f.prepare();
  const proven = await f.prepare({
    deferPreview: false,
    fullPreviewWait: true,
  });
  assert.equal(proven.error, undefined);
  assert.equal(proven.state.preview?.status, "ready");
  await f.runtime.stopUnusedPreview("s", yes);
  f.app.broken = true;
  const failed = await f.prepare({
    deferPreview: false,
    fullPreviewWait: true,
  });
  assert.match(failed.error!, /exited before port 5173 opened/);
  // A plain start of the environment leaves the preview for when it's needed.
  f.app.broken = false;
  const started = await f.prepare({ deferPreview: false });
  assert.equal(started.error, undefined);
  assert.equal(started.state.preview?.status, "stopped");
});

test("changing whether a preview always runs applies at the next preparation", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  const configured = await f.runtime.configure("s", {
    ...f.runtime.state("s")!.definition,
    previewAlwaysOn: true,
  });
  assert.equal(configured.status, "sleeping");
  assert.equal((await f.prepare()).state.preview?.status, "starting");
  await f.runtime.waitForPreview("s");
});

test("a state stored before this version still opens", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  const { preview: _, ...old } = f.runtime.state("s")! as RuntimeState;
  f.runtime.save("s", old);
  f.app.running = true;
  assert.equal((await f.runtime.waitForPreview("s")).preview?.status, "ready");
});

test("a worker that ends while it stops a preview leaves it recorded as stopped", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  await f.runtime.waitForPreview("s");
  // The first worker never gets past ending the application.
  f.during.stop = () => new Promise(() => {});
  void f.runtime.stopUnusedPreview("s", yes);
  await until(() => f.events.at(-1) === "stop");
  await f.runtime.stopPreviewChecks();
  f.during.stop = undefined;
  const next = f.make();
  assert.equal(f.status(next), "stopped");
  // The next start ends what may be left.
  await next.openPreview("s");
  await until(() => f.status(next) === "ready");
});

test("work that begins once a stop was permitted never relies on the old preview", async (t) => {
  const f = await fixture(t, { refresh: "build" });
  const builds = () => f.events.filter((e) => e === "build").length;
  await f.prepare();
  await f.runtime.waitForPreview("s");
  const before = f.runtime.state("s")!.previewTree;
  // The turn is claimed right after the application answered.
  let turn: Promise<RuntimeState> | undefined;
  await f.runtime.stopUnusedPreview("s", async () => {
    turn = f.prepare().then(({ state }) => state);
    await new Promise((done) => setTimeout(done, 20));
    return true;
  });
  assert.equal((await turn!).preview?.status, "stopped");
  f.edit();
  await f.runtime.checkPreview("s");
  assert.equal(builds(), 2);
  assert.notEqual(f.runtime.state("s")!.previewTree, before);
  assert.equal(f.status(), "ready");
  // One who asks while it ends waits for that and gets a new start.
  let waited: Promise<RuntimeState> | undefined;
  f.during.stop = async () => {
    waited ??= f.runtime.waitForPreview("s");
    await new Promise((done) => setTimeout(done, 20));
  };
  await f.runtime.stopUnusedPreview("s", yes);
  assert.equal((await waited!).preview?.status, "ready");
  assert.equal(f.app.running, true);
});

test("a stop that failed or whose answer was lost stays recorded, and the next start ends what is left", async (t) => {
  const f = await fixture(t);
  await f.prepare();
  await f.runtime.waitForPreview("s");
  // Docker ended it, but its answer never arrived.
  f.during.stop = async () => {
    f.app.running = false;
    throw new Error("docker went away");
  };
  await assert.rejects(f.runtime.stopUnusedPreview("s", yes), /went away/);
  assert.equal(f.status(), "stopped");
  f.during.stop = undefined;
  assert.equal((await f.runtime.waitForPreview("s")).preview?.status, "ready");
  assert.equal(f.app.running, true);
  // It could not be ended: nothing starts beside it.
  f.app.wontEnd = true;
  await assert.rejects(
    f.runtime.stopUnusedPreview("s", yes),
    /did not end[\s\S]*docker failed/,
  );
  assert.equal(f.status(), "stopped");
  f.events.length = 0;
  await assert.rejects(f.runtime.waitForPreview("s"), /did not end/);
  assert.ok(!f.events.includes("start"));
  assert.equal(f.status(), "failed");
});

test("a changed turn builds for a watching server too, whether or not it runs", async (t) => {
  const f = await fixture(t, { refresh: "build", refreshOnPrepare: false });
  const builds = () => f.events.filter((e) => e === "build").length;
  await f.prepare();
  f.edit();
  // Someone opening it doesn't count as the check.
  await f.runtime.waitForPreview("s");
  assert.equal(builds(), 0);
  await f.runtime.checkPreview("s");
  assert.equal(builds(), 1);
  await f.runtime.checkPreview("s");
  assert.equal(builds(), 1);
  await f.runtime.stopUnusedPreview("s", yes);
  writeFileSync(resolve(f.runtime.repo("s"), "edit.txt"), "broken");
  f.app.buildFails = true;
  await assert.rejects(f.runtime.checkPreview("s"), /Preview rebuild failed/);
});
