import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { previewDoors } from "../server/preview.ts";
import { previewGrant } from "../server/app.ts";
import { previewOwnerToken } from "../server/auth.ts";
import { config } from "./fixtures.ts";

async function freePort() {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((done) => probe.close(done));
  return port;
}
function get(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{
    status: number;
    headers: IncomingHttpHeaders;
    body: string;
  }>((done, fail) => {
    const r = request(
      { host: "127.0.0.1", port, path, headers },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          done({
            status: response.statusCode!,
            headers: response.headers,
            body,
          }),
        );
      },
    );
    r.on("error", fail);
    r.end();
  });
}
test("a session's own address lets in its owner and share-link visitors only", async () => {
  const domain = new Domain(new Store()),
    store = domain.store,
    project = domain.createProject("local-owner", "Door"),
    session = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Open my app",
      requestId: "door",
    });
  // The application echoes what reached it.
  const app = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const doorPort = await freePort();
  const home = `s-${session.id.toLowerCase()}.localhost`;
  const ready = {
    ...store.require("environments", session.id),
    status: "ready" as const,
    services: [
      {
        port: 5173,
        target: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
        url: `http://${home}:${doorPort}`,
      },
    ],
  };
  store.put("environments", ready);
  const doors = previewDoors(store, config);
  try {
    doors.reconcile();
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(doors.ports(), [doorPort]);
    const host = `${home}:${doorPort}`;
    const page = { host, "sec-fetch-mode": "navigate" };
    // An owner's page visit is sent through the workbench, which knows them.
    const visit = await get(doorPort, "/settings?tab=1", page);
    assert.equal(visit.status, 302);
    const bounce = new URL(visit.headers.location!);
    assert.equal(bounce.origin, config.origin);
    assert.equal(bounce.pathname, `/api/sessions/${session.id}/preview/open`);
    assert.equal(
      bounce.searchParams.get("to"),
      `http://${host}/settings?tab=1`,
    );
    // Other requests, and foreign hostnames, are simply refused.
    assert.equal((await get(doorPort, "/api", { host })).status, 401);
    assert.equal((await get(doorPort, "http://[", { host })).status, 400);
    assert.equal(
      (await get(doorPort, "/", { ...page, host: `evil.example:${doorPort}` }))
        .status,
      401,
    );
    assert.equal(
      (await get(doorPort, "/", { ...page, host: "bad host" })).status,
      401,
    );
    // The workbench's one-time grant becomes a cookie for the session's names.
    const once = previewGrant(store, session.id, 5173, "owner", 60_000, true);
    const entry = await get(
      doorPort,
      `/__auth?token=${once}&to=${encodeURIComponent("/settings?tab=1")}`,
      { host },
    );
    assert.equal(entry.status, 302);
    assert.equal(entry.headers.location, "/settings?tab=1");
    const cookie = entry.headers["set-cookie"]![0];
    assert.match(cookie, new RegExp(`Domain=${home};`));
    assert.match(cookie, /HttpOnly; SameSite=Lax/);
    assert.equal(
      (await get(doorPort, `/__auth?token=${once}`, { host })).status,
      403,
    );
    const owner = cookie.split(";")[0];
    const seen = async (headers: Record<string, string>) =>
      JSON.parse((await get(doorPort, "/x", headers)).body).headers;
    // The owner header is the workbench's alone; the door cookie stays here.
    const ownerView = await seen({
      host: `preview.${host}`,
      cookie: `${owner}; app=1`,
      "x-workbench-owner": "forged",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
    });
    assert.equal(
      ownerView["x-workbench-owner"],
      previewOwnerToken(config.workerToken!, session.id),
    );
    assert.equal(ownerView.cookie, "app=1");
    assert.equal(ownerView.host, `preview.${host}`);
    assert.equal(ownerView["x-forwarded-host"], `preview.${host}`);
    assert.equal(ownerView["x-forwarded-proto"], "http");
    // An unsafe return address falls back to the application's root.
    const elsewhere = previewGrant(
      store,
      session.id,
      5173,
      "owner",
      60_000,
      true,
    );
    assert.equal(
      (
        await get(
          doorPort,
          `/__auth?token=${elsewhere}&to=${encodeURIComponent("//evil.example/")}`,
          { host },
        )
      ).headers.location,
      "/",
    );
    // A share link is reusable and never carries the owner's identity.
    const share = previewGrant(store, session.id, 5173, "visitor", 60_000);
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await get(doorPort, `/__auth?token=${share}`, { host })).status,
        302,
      );
    const visitor = await seen({
      host,
      cookie: `workbench_door_${doorPort}=${share}`,
      "x-workbench-owner": previewOwnerToken(config.workerToken!, session.id),
    });
    assert.equal(visitor["x-workbench-owner"], undefined);
    // Another session's grant opens nothing here.
    const other = previewGrant(store, "other", 5173, "owner", 60_000);
    assert.equal(
      (
        await get(doorPort, "/x", {
          host,
          cookie: `workbench_door_${doorPort}=${other}`,
        })
      ).status,
      401,
    );
    // A second port on the same session hostname gets a separate cookie.
    // Both cookies are sent by browsers, and neither reaches the application.
    const secondPort = await freePort();
    store.put("environments", {
      ...ready,
      services: [
        ...ready.services,
        {
          ...ready.services[0],
          port: 8080,
          url: `http://${home}:${secondPort}`,
        },
      ],
    });
    doors.reconcile();
    await new Promise((done) => setTimeout(done, 100));
    const secondGrant = previewGrant(
      store,
      session.id,
      8080,
      "owner",
      60_000,
      true,
    );
    const secondEntry = await get(secondPort, `/__auth?token=${secondGrant}`, {
      host: `${home}:${secondPort}`,
      cookie: owner,
    });
    assert.equal(secondEntry.status, 302);
    const secondCookie = secondEntry.headers["set-cookie"]![0].split(";")[0];
    assert.notEqual(secondCookie.split("=")[0], owner.split("=")[0]);
    for (const port of [doorPort, secondPort]) {
      const response = await get(port, "/x", {
        host: `${home}:${port}`,
        cookie: `${owner}; ${secondCookie}; app=1`,
      });
      assert.equal(response.status, 200);
      const headers = JSON.parse(response.body).headers;
      assert.equal(headers.cookie, "app=1");
      assert.equal(
        headers["x-workbench-owner"],
        previewOwnerToken(config.workerToken!, session.id),
      );
    }
    // A sleeping session has no door.
    store.put("environments", { ...ready, status: "sleeping" });
    assert.equal(
      (await get(doorPort, "/x", { host, cookie: owner })).status,
      503,
    );
    store.put("environments", { ...ready, status: "sleeping", services: [] });
    doors.reconcile();
    assert.deepEqual(doors.ports(), []);
  } finally {
    doors.close();
    app.close();
  }
});

test("preview doors route sessions beyond the first 100 environments", async () => {
  const domain = new Domain(new Store()),
    store = domain.store,
    project = domain.createProject("local-owner", "Many sessions");
  for (let n = 0; n < 100; n++)
    domain.createSession("local-owner", {
      projectId: project.id,
      prompt: `Earlier session ${n}`,
      requestId: `earlier-${n}`,
    });
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Open the latest session",
    requestId: "latest",
  });
  const app = createServer((_req, res) => res.end("Latest session"));
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  const port = await freePort();
  const host = `s-${session.id.toLowerCase()}.localhost:${port}`;
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "ready",
    services: [
      {
        port: 5173,
        target: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
        url: `http://${host}`,
      },
    ],
  });
  const doors = previewDoors(store, config);
  try {
    doors.reconcile();
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(
      (await get(port, "/", { host, "sec-fetch-mode": "navigate" })).status,
      302,
    );
    const grant = previewGrant(store, session.id, 5173, "owner", 60_000);
    const response = await get(port, "/", {
      host,
      cookie: `workbench_door_${port}=${grant}`,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body, "Latest session");
    const other = previewGrant(store, "other-session", 5173, "owner", 60_000);
    assert.equal(
      (
        await get(port, "/", {
          host,
          cookie: `workbench_door_${port}=${other}`,
        })
      ).status,
      401,
    );
  } finally {
    doors.close();
    app.close();
    store.db.close();
  }
});
