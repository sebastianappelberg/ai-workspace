// Who may start a stopped preview, and how long one counts as used.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import {
  previewInUse,
  type Operation,
  type PreviewState,
} from "../shared/types.ts";
import type { Config } from "../server/auth.ts";
import { previewDoors, previewGateway } from "../server/preview.ts";
import { previewGrant, previewHost } from "../server/preview-grants.ts";
import { createPreviews } from "../server/preview-use.ts";
import { entity } from "../server/store.ts";
import { setup } from "./api-fixture.ts";
import { config, listen } from "./fixtures.ts";

const page = { "sec-fetch-mode": "navigate", accept: "text/html" };

/** A session whose preview the gateway and its own door serve. */
async function fixture(t: TestContext, preview: PreviewState) {
  const f = setup(t);
  const starts: { retry?: boolean }[] = [];
  let answer = async (): Promise<{ waiting: boolean }> => ({ waiting: false });
  const previews = createPreviews(f.store, {
    call: async (op, _s, _e, input) => {
      assert.equal(op, "start-preview");
      starts.push(input as { retry?: boolean });
      return answer();
    },
  });
  const application = createServer((_req, res) => res.end("application"));
  const sockets = new WebSocketServer({ server: application });
  const free = createServer();
  const doorPort = await listen(free);
  await new Promise((done) => free.close(done));
  const home = `s-${f.session.id.toLowerCase()}.localhost:${doorPort}`;
  const set = (preview: PreviewState | undefined) =>
    f.store.put("environments", {
      ...f.store.require("environments", f.session.id),
      status: "ready",
      preview,
      services: [
        {
          port: 5173,
          target: `http://127.0.0.1:${(application.address() as AddressInfo).port}`,
          url: `http://${home}`,
        },
      ],
    });
  await listen(application);
  set(preview);
  const settings: Config = config;
  const gateway = previewGateway(f.store, settings, previews);
  const doors = previewDoors(f.store, settings, "127.0.0.1", previews);
  doors.reconcile();
  const front = createServer((req, res) => void gateway.http(req, res));
  front.on("upgrade", (req, socket, head) =>
    gateway.upgrade(req, socket, head),
  );
  const frontPort = await listen(front);
  while (!doors.listening(doorPort))
    await new Promise((done) => setTimeout(done, 5));
  t.after(() => {
    gateway.close();
    doors.close();
    sockets.close();
    for (const server of [front, application]) {
      server.close();
      server.closeAllConnections();
    }
  });
  const host = previewHost(settings, f.session.id, 5173).host;
  const ways = {
    gateway: { port: frontPort, host, cookie: "workbench_preview" },
    door: { port: doorPort, host: home, cookie: `workbench_door_${doorPort}` },
  };
  return {
    ...f,
    ways,
    starts,
    previews,
    set,
    answers: (next: typeof answer) => (answer = next),
    grant: (role: "owner" | "visitor", lifetime = 60_000) =>
      previewGrant(f.store, f.session.id, 5173, role, lifetime),
    visit: (
      way: keyof typeof ways,
      token?: string,
      headers: Record<string, string> = page,
      path = "/",
    ) =>
      new Promise<{
        status: number;
        body: string;
        type: string;
        retry?: string;
        cookie?: string;
      }>((done, fail) =>
        request(
          {
            host: "127.0.0.1",
            port: ways[way].port,
            path,
            headers: {
              host: ways[way].host,
              ...headers,
              ...(token && { cookie: `${ways[way].cookie}=${token}` }),
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () =>
              done({
                status: res.statusCode!,
                body,
                type: String(res.headers["content-type"]),
                retry: res.headers["retry-after"],
                cookie: res.headers["set-cookie"]?.[0],
              }),
            );
          },
        )
          .on("error", fail)
          .end(),
      ),
    socket: (token: string) =>
      new WebSocket(`ws://127.0.0.1:${frontPort}/`, {
        headers: {
          host,
          origin: `http://${host}`,
          cookie: `workbench_preview=${token}`,
        },
      }),
  };
}
const stopped: PreviewState = { status: "stopped", attempt: "a" };

test("only a page visit with access starts a stopped preview", async (t) => {
  const f = await fixture(t, stopped);
  for (const way of ["gateway", "door"] as const) {
    f.starts.length = 0;
    const share = f.grant("visitor");
    for (const token of [undefined, "forged", f.grant("visitor", -1)])
      assert.ok([302, 403].includes((await f.visit(way, token)).status));
    // An open tab's scripts and polls start nothing either.
    for (const headers of [
      { accept: "*/*" },
      { "sec-fetch-mode": "cors", accept: "text/html" },
    ] as Record<string, string>[]) {
      const refused = await f.visit(way, share, headers);
      assert.equal(refused.status, 503);
      assert.equal(refused.type, "text/plain");
      assert.equal(refused.retry, "2");
    }
    assert.deepEqual(f.starts, []);
    const visit = await f.visit(way, share);
    assert.equal(visit.status, 503);
    assert.match(visit.type, /text\/html/);
    assert.match(visit.body, /http-equiv="refresh"/);
    assert.match(visit.body, /This preview is starting/);
    assert.deepEqual(f.starts, [{ retry: false }]);
  }
  f.set({ status: "ready", attempt: "a" });
  assert.equal(
    (await f.visit("gateway", f.grant("visitor"))).body,
    "application",
  );
});

test("a share link opens a stopped preview's own address; a bad one doesn't", async (t) => {
  const f = await fixture(t, stopped);
  const bad = await f.visit("door", undefined, page, "/__auth?token=forged");
  assert.equal(bad.status, 403);
  const token = f.grant("visitor");
  const entry = await f.visit(
    "door",
    undefined,
    page,
    `/__auth?token=${token}`,
  );
  assert.equal(entry.status, 302);
  assert.deepEqual(f.starts, []);
  const cookie = /=([a-f0-9]{64});/.exec(entry.cookie!)![1];
  assert.match((await f.visit("door", cookie)).body, /starting/);
  assert.equal(f.starts.length, 1);
});

test("simultaneous visits share one call, and a waiting start says so", async (t) => {
  const f = await fixture(t, stopped);
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  f.answers(async () => {
    await held;
    return { waiting: true };
  });
  const token = f.grant("owner");
  const visits = [
    f.visit("gateway", token),
    f.visit("gateway", token),
    f.visit("door", token),
  ];
  while (!f.starts.length) await new Promise((done) => setTimeout(done, 5));
  await new Promise((done) => setTimeout(done, 50));
  release();
  for (const visit of await Promise.all(visits))
    assert.match(visit.body, /once the tests or other work/);
  assert.equal(f.starts.length, 1);
});

test("a failed preview shows its error to the owner alone and never starts by reloading", async (t) => {
  const f = await fixture(t, {
    status: "failed",
    attempt: "a",
    error: "SECRET=<b>1</b>",
  });
  for (const way of ["gateway", "door"] as const) {
    const owner = await f.visit(way, f.grant("owner"));
    assert.match(owner.body, /did not start/);
    assert.match(owner.body, /SECRET=&#60;b&#62;1/);
    assert.doesNotMatch(owner.body, /http-equiv="refresh"/);
    const visitor = await f.visit(way, f.grant("visitor"));
    assert.match(visitor.body, /did not start/);
    assert.doesNotMatch(visitor.body, /SECRET/);
  }
  assert.deepEqual(f.starts, []);
  // Start preview asks too, but only Start again asks for a retry.
  await f.previews.start(f.session.id);
  assert.deepEqual(f.starts, []);
  await f.previews.start(f.session.id, true);
  assert.deepEqual(f.starts, [{ retry: true }]);
});

test("each request and WebSocket with access is recorded as use, for both the preview and its environment", async (t) => {
  const f = await fixture(t, { status: "ready", attempt: "a" });
  const environment = () => f.store.require("environments", f.session.id);
  const forget = () =>
    f.store.put("environments", {
      ...environment(),
      lastUsedAt: new Date(0).toISOString(),
      previewUsedAt: undefined,
    });
  // Nobody opened it: also right after an application restart.
  assert.equal(previewInUse(environment()), false);
  // Refused requests are no use.
  await f.visit("gateway", "forged");
  assert.equal(previewInUse(environment()), false);
  const ws = f.socket(f.grant("owner"));
  await new Promise((done) => ws.once("open", done));
  ws.terminate();
  assert.equal(previewInUse(environment()), true);
  for (const way of ["gateway", "door"] as const) {
    forget();
    assert.equal((await f.visit(way, f.grant("visitor"))).body, "application");
    assert.equal(previewInUse(environment()), true);
    assert.equal(environment().lastUsedAt, environment().previewUsedAt);
  }
});

test("a visible panel keeps the shortest-lived environment awake, not only its preview", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = setup(t);
  const { definition, ...rest } = f.store.require("environments", f.session.id);
  f.store.put("environments", {
    ...rest,
    definition: { ...definition, idleMinutes: 1 },
    status: "ready" as const,
    preview: { status: "ready" as const, attempt: "a" },
  });
  // The panel reports every 30 seconds.
  for (const wait of [15_000, 30_000, 30_000, 30_000]) {
    t.mock.timers.tick(wait);
    await f.request(`/api/sessions/${f.session.id}/preview/use`, "POST", {});
    const e = f.store.require("environments", f.session.id);
    assert.equal(e.lastUsedAt, new Date().toISOString());
    assert.equal(previewInUse(e), true);
  }
});

test("the application records a stop only for the current, unused preview of an idle session", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const environment = f.store.put("environments", {
    ...f.store.require("environments", f.session.id),
    status: "ready" as const,
    services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
    preview: { status: "ready" as const, attempt: "a" },
  });
  const stop = async (attempt = "a") =>
    (
      await (
        await f.request(
          `/api/worker/environments/${f.session.id}/preview-stop`,
          "POST",
          { generation: environment.generation, attempt },
          worker,
        )
      ).json()
    ).stop;
  const use = (body: object = {}) =>
    f.request(`/api/sessions/${f.session.id}/preview/use`, "POST", body);
  const idle = environment.definition.idleMinutes * 60_000;
  t.mock.timers.tick(idle);
  assert.equal((await use()).status, 200);
  t.mock.timers.tick(idle - 1);
  assert.equal(await stop(), false);
  t.mock.timers.tick(1);
  assert.equal(await stop("earlier"), false);
  // Work on the session may rely on it, whoever started it.
  for (const work of [
    { writer: "agent" as const },
    { activeExecutionId: "running" },
  ]) {
    const session = f.store.require("sessions", f.session.id);
    f.store.put("sessions", { ...session, ...work });
    assert.equal(await stop(), false);
    f.store.put("sessions", session);
  }
  const operation = f.store.put("operations", {
    ...entity("op"),
    sessionId: f.session.id,
    projectId: f.session.projectId,
    kind: "refresh",
    status: "queued",
  } as Operation);
  assert.equal(await stop(), false);
  f.store.put("operations", { ...operation, status: "succeeded" });
  assert.equal(await stop(), true);
  const after = f.store.require("environments", f.session.id);
  assert.deepEqual(after.preview, { status: "stopped", attempt: "a" });
  assert.equal(after.status, "ready");
  assert.equal(after.services.length, 1);
  // A panel merely showing it starts nothing and is no use of it.
  f.calls.length = 0;
  t.mock.timers.tick(1000);
  assert.deepEqual(await (await use()).json(), { waiting: false });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.require("environments", f.session.id), after);
  // Start preview starts it and is use; the owner alone may ask.
  assert.equal((await use({ start: true })).status, 200);
  assert.equal(
    previewInUse(f.store.require("environments", f.session.id)),
    true,
  );
  assert.deepEqual(
    f.calls.map((c) => c.op),
    ["start-preview"],
  );
  assert.equal(
    (
      await f.request(
        `/api/sessions/${f.session.id}/preview/use`,
        "POST",
        { start: true },
        { cookie: "" },
      )
    ).status,
    401,
  );
  assert.equal(f.calls.length, 1);
});

test("a delivery's pre-merge step stops the unused preview through the same decision, which records it first", async (t) => {
  const f = setup(t);
  const job = f.domain.claim()!;
  const ready = {
    ...f.store.require("environments", f.session.id),
    status: "ready" as const,
    preview: { status: "ready" as const, attempt: "a" },
    previewUsedAt: undefined,
  };
  f.store.put("environments", ready);
  const kind = (kind: "turn" | "test") =>
    f.store.put("executions", {
      ...f.store.require("executions", job.execution.id),
      kind,
    });
  const work = { id: job.execution.id, leaseToken: job.execution.leaseToken! };
  const ask = async (body: object) => {
    const response = await f.request(
      `/api/worker/environments/${f.session.id}/preview-stop`,
      "POST",
      { generation: ready.generation, attempt: "a", ...body },
      { Authorization: "Bearer worker-test-secret" },
    );
    return { status: response.status, ...(await response.json()) };
  };
  const preview = () =>
    f.store.require("environments", f.session.id).preview?.status;
  kind("turn");
  assert.equal((await ask({ work })).status, 403);
  kind("test");
  assert.equal(
    (await ask({ work: { ...work, leaseToken: "old" } })).status,
    409,
  );
  // Maintenance still leaves a session at work alone.
  assert.equal((await ask({})).stop, false);
  // Someone who came meanwhile keeps it.
  f.store.put("environments", {
    ...ready,
    previewUsedAt: new Date().toISOString(),
  });
  assert.equal((await ask({ work })).stop, false);
  assert.equal(preview(), "ready");
  f.store.put("environments", ready);
  assert.equal((await ask({ work })).stop, true);
  // From here a visitor asks for a start instead of meeting a closed port.
  assert.equal(preview(), "stopped");
});
