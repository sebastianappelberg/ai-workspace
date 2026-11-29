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
    hostUpdates: true,
    hostRevision: revision,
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
  ) => app.request(config.origin + path, { method, headers });
  const host = async () => (await (await request("/api/state")).json()).host;
  return {
    app,
    config,
    store,
    request,
    host,
    cookie,
    requestFile: resolve(dataDir, "update-requested"),
    pauseFile: resolve(dataDir, "updates-paused"),
    done: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

test("pressing Update now leaves an empty request and tells every open page", async (t) => {
  const { request, host, requestFile, store, done } = setup();
  t.after(done);
  assert.deepEqual(await host(), { revision, paused: false, requested: false });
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
  const { request, host, requestFile, done } = setup({
    hostUpdates: false,
    hostRevision: undefined,
  });
  t.after(done);
  assert.equal(await host(), undefined);
  assert.equal((await request("/api/host/update", "POST")).status, 404);
  assert.equal(existsSync(requestFile), false);
});

test("progress and up-to-date notices start no fix session and reach the page", async (t) => {
  const { app, request, store, done } = setup();
  t.after(done);
  for (const status of ["running", "current"]) {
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
    true,
  );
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
