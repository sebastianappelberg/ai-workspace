import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import {
  localOwnerCookie,
  localOwnerKey,
  readConfig,
  type Config,
} from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import { createActions } from "../server/actions.ts";
import type { Execution } from "../shared/types.ts";

const revision = "0123456789abcdef0123456789abcdef01234567";
const gateway: Gateway = { call: async () => ({ ok: true }) };

function setup(over: Partial<Config> = {}) {
  const dataDir = mkdtempSync(resolve(tmpdir(), "workbench-host-update-"));
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir,
    hostUpdates: "updater",
    hostRevision: revision,
    hostVersionFile: resolve(dataDir, "version"),
    ...over,
  };
  const store = new Domain(new Store()).store;
  const app = createApp(store, config, gateway);
  const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
  const request = (
    path: string,
    method = "GET",
    headers: Record<string, string> = {
      origin: config.origin,
      cookie,
    },
    body?: unknown,
  ) =>
    app.request(config.origin + path, {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const change = (body: unknown) =>
    request("/api/host", "PATCH", { origin: config.origin, cookie }, body);
  const host = async () => (await (await request("/api/state")).json()).host;
  return {
    app,
    config,
    store,
    request,
    host,
    change,
    cookie,
    file: (name: string) => resolve(dataDir, name),
    requestFile: resolve(dataDir, "update-requested"),
    pauseFile: resolve(dataDir, "updates-paused"),
    done: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

test("pressing Update now leaves an empty request and tells every open page", async (t) => {
  const { request, host, requestFile, store, done } = setup();
  t.after(done);
  // Without the settings files, as before them: main, by itself.
  assert.deepEqual(await host(), {
    revision,
    local: false,
    follow: "main",
    automatic: true,
    paused: false,
    requested: false,
  });
  const cursor = store.cursor();
  const pressed = await request("/api/host/update", "POST");
  assert.equal(pressed.status, 202);
  // Root only checks that it exists, and nothing a press sends ends up in it.
  assert.equal(readFileSync(requestFile, "utf8"), "");
  assert.equal(statSync(requestFile).mode & 0o777, 0o600);
  assert.equal((await host()).requested, true);
  assert.ok(store.cursor() > cursor, "a press emits an event");
  // Pressing again while it waits changes nothing.
  assert.equal((await request("/api/host/update", "POST")).status, 202);
  rmSync(requestFile);
  assert.equal((await host()).requested, false);
});

test("only the owner's browser can press Update now", async (t) => {
  const { request, requestFile, cookie, config, done } = setup();
  t.after(done);
  const denied = async (headers: Record<string, string>, status: number) => {
    const response = await request("/api/host/update", "POST", headers);
    assert.equal(response.status, status);
    assert.equal(existsSync(requestFile), false);
  };
  await denied({ origin: config.origin }, 401);
  await denied({ origin: "https://elsewhere.example", cookie }, 403);
  await denied({ origin: config.previewOrigin!, cookie }, 403);
});

test("the owner chooses what to follow and when to install, as empty files", async (t) => {
  const { host, change, file, store, done } = setup();
  t.after(done);
  const cursor = store.cursor();
  const response = await change({ follow: "releases", automatic: false });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).follow, "releases");
  assert.ok(store.cursor() > cursor, "open pages hear of it");
  for (const name of ["follow-releases", "manual-updates"]) {
    assert.equal(readFileSync(file(name), "utf8"), "");
    assert.equal(statSync(file(name)).mode & 0o777, 0o600);
  }
  // It installs nothing by itself.
  assert.equal((await host()).requested, false);
  // Each setting changes alone.
  assert.equal((await change({ automatic: true })).status, 200);
  assert.equal(existsSync(file("manual-updates")), false);
  assert.equal(existsSync(file("follow-releases")), true);
  assert.equal((await change({ follow: "main" })).status, 200);
  assert.deepEqual(
    [(await host()).follow, (await host()).automatic],
    ["main", true],
  );
  // Nothing but this repository's main or releases can be asked for.
  for (const body of [
    { follow: "https://example.com/other" },
    { follow: "v1.0.0" },
    { follow: "releases", revision },
  ])
    assert.equal((await change(body)).status, 400);
  assert.equal(existsSync(file("follow-releases")), false);
});

test("only the owner changes update settings: no turn may", async (t) => {
  const { app, request, file, cookie, config, done } = setup();
  t.after(done);
  for (const [headers, status] of [
    [{ origin: config.origin }, 401],
    [{ origin: "https://elsewhere.example", cookie }, 403],
  ] as const)
    assert.equal(
      (await request("/api/host", "PATCH", headers, { follow: "releases" }))
        .status,
      status,
    );
  const actions = createActions(
    app.domain.store,
    app.domain,
    gateway,
    undefined,
    undefined,
    config,
  );
  for (const acting of [
    // A turn the owner started carries no origin, and is refused all the same.
    { e: { editable: true } as Execution },
    { origin: { kind: "workspace", sessionId: "ws" } as const },
    { origin: { kind: "report", workspaceSessionId: "ws" } as const },
  ])
    assert.throws(
      () => actions.updateHost({ follow: "releases" }, acting),
      /Only the owner/,
    );
  assert.equal(existsSync(file("follow-releases")), false);
});

test("the running release is named only while following releases", async (t) => {
  const { host, change, file, done } = setup();
  t.after(done);
  writeFileSync(file("version"), "v1.3.0\n");
  assert.equal((await host()).version, undefined);
  await change({ follow: "releases" });
  assert.equal((await host()).version, "v1.3.0");
  writeFileSync(file("version"), "<script>\n");
  assert.equal((await host()).version, undefined);
});

test("a local installation has the same controls, from its launcher", async (t) => {
  const { config, host, change, request, file, requestFile, done } = setup({
    hostUpdates: "launcher",
    hostRevision: undefined,
  });
  t.after(done);
  writeFileSync(file("running-revision"), `${revision}\n`);
  writeFileSync(file("running-version"), "v1.3.0\n");
  await change({ follow: "releases" });
  assert.deepEqual(await host(), {
    revision,
    version: "v1.3.0",
    local: true,
    follow: "releases",
    automatic: true,
    paused: false,
    requested: false,
  });
  assert.equal((await request("/api/host/update", "POST")).status, 202);
  assert.equal(existsSync(requestFile), true);
  rmSync(requestFile);
  // AUTO_UPDATE=false freezes it, whatever Settings say.
  config.hostUpdatesPaused = true;
  assert.equal((await host()).paused, true);
  assert.equal((await request("/api/host/update", "POST")).status, 409);
});

test("paused updates refuse a press rather than being overridden", async (t) => {
  const { request, host, requestFile, pauseFile, done } = setup();
  t.after(done);
  writeFileSync(pauseFile, "");
  assert.equal((await host()).paused, true);
  const pressed = await request("/api/host/update", "POST");
  assert.equal(pressed.status, 409);
  assert.match((await pressed.json()).error, /paused/);
  assert.equal(existsSync(requestFile), false);
});

test("an installation the updater does not keep current has no button", async (t) => {
  const { request, host, change, requestFile, done } = setup({
    hostUpdates: undefined,
    hostRevision: undefined,
  });
  t.after(done);
  assert.equal(await host(), undefined);
  assert.equal((await change({ follow: "main" })).status, 404);
  assert.equal((await request("/api/host/update", "POST")).status, 404);
  assert.equal(existsSync(requestFile), false);
});

test("progress and up-to-date notices start no fix session and reach the page", async (t) => {
  const { app, request, store, done } = setup();
  t.after(done);
  for (const status of ["running", "current", "available", "waiting"]) {
    const notice = {
      status,
      revision,
      message: `${status} notice`,
      at: new Date().toISOString(),
    };
    assert.equal(app.hostNotice(notice), undefined);
    const shown = (await (await request("/api/state")).json()).hostUpdate;
    assert.deepEqual(shown, notice);
  }
  assert.equal(store.all("sessions").length, 0);
});

test("a hosted installation is recognised by its existing notice file", () => {
  const env = {
    DEV_AUTH: "true",
    NODE_ENV: "test",
    APP_ORIGIN: "http://localhost:3080",
    DATA_DIR: tmpdir(),
  } as NodeJS.ProcessEnv;
  assert.equal(readConfig(env).hostUpdates, undefined);
  // Existing installations keep their app.env, so no new variable reaches them.
  assert.equal(
    readConfig({ ...env, HOST_NOTICE_FILE: "/tmp/notice.json" }).hostUpdates,
    "updater",
  );
  for (const [value, paused] of [
    ["on", false],
    ["paused", true],
  ] as const) {
    const local = readConfig({ ...env, LAUNCHER_UPDATES: value });
    assert.equal(local.hostUpdates, "launcher");
    assert.equal(local.hostUpdatesPaused, paused);
  }
});

test("an open page hears when the host pauses or resumes updates", async (t) => {
  const { request, store, pauseFile, host, done } = setup();
  t.after(done);
  writeFileSync(pauseFile, "");
  assert.equal((await host()).paused, true);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = await request("/api/events", "GET");
  const reader = response.body!.getReader();
  const announced = () =>
    store.events(0, 1000).filter((e) => e.type === "host.updated").length;
  const pending = { read: reader.read() };
  // Lets the stream and the application's check run for one interval.
  const interval = async () => {
    t.mock.timers.tick(15_000);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  // The host's service pauses updates, then lifts the pause, without the
  // application.
  await interval();
  assert.equal(announced(), 1);
  await interval();
  assert.equal(announced(), 1);
  rmSync(pauseFile);
  await interval();
  assert.equal(announced(), 2);
  void pending.read.catch(() => {});
  await reader.cancel();
});
test("a pause a state read showed, lifted before the next check, is announced", async (t) => {
  const { request, store, pauseFile, host, done } = setup();
  t.after(done);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = await request("/api/events", "GET");
  const reader = response.body!.getReader();
  void reader.read().catch(() => {});
  const announced = () =>
    store.events(0, 1000).filter((e) => e.type === "host.updated").length;
  const interval = async () => {
    t.mock.timers.tick(15_000);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  // Between two checks, a page reads the state while updates are paused,
  // and the pause ends before the next check.
  writeFileSync(pauseFile, "");
  assert.equal((await host()).paused, true);
  assert.equal(announced(), 1);
  rmSync(pauseFile);
  await interval();
  // The page that saw the pause hears that it ended.
  assert.equal(announced(), 2);
  assert.equal((await host()).paused, false);
  await interval();
  assert.equal(announced(), 2);
  await reader.cancel();
});
test("a pause shown while its announcement failed is announced once the pause lifts", async (t) => {
  const { request, store, pauseFile, host, done } = setup();
  t.after(done);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = await request("/api/events", "GET");
  const reader = response.body!.getReader();
  void reader.read().catch(() => {});
  const announced = () =>
    store.events(0, 1000).filter((e) => e.type === "host.updated").length;
  const interval = async () => {
    t.mock.timers.tick(15_000);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  // The state read shows the pause, but writing its announcement fails.
  const write = store.event.bind(store);
  let failing = true;
  store.event = ((...args: Parameters<typeof write>) => {
    if (failing && args[0] === "host.updated") {
      failing = false;
      throw new Error("database is locked");
    }
    return write(...args);
  }) as typeof store.event;
  t.mock.method(console, "error", () => {});
  writeFileSync(pauseFile, "");
  assert.equal((await host()).paused, true);
  assert.equal(announced(), 0);
  // It lifts before the next check, back to what was last announced.
  rmSync(pauseFile);
  await interval();
  // The page that saw the pause still hears that it ended, once.
  assert.equal(announced(), 1);
  await interval();
  assert.equal(announced(), 1);
  await reader.cancel();
});
