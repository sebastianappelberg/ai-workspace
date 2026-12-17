// The hosted preview gateway: which browsers it admits, and which cookies the
// application behind it receives.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import type { Config } from "../server/auth.ts";
import { previewGateway } from "../server/preview.ts";
import { previewGrant, previewHost } from "../server/preview-grants.ts";
import { closeAfterTest, config } from "./fixtures.ts";

const hosted: Config = {
  ...config,
  origin: "https://work.example.com",
  previewOrigin: "https://preview.example.com",
  devAuth: false,
  allowedLogin: "local-owner",
};
const listen = (server: Server) =>
  new Promise<number>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done((server.address() as AddressInfo).port),
    ),
  );
/** A gateway in front of an application that records the cookies it receives. */
async function setup(t: TestContext, settings: Config) {
  const domain = new Domain(closeAfterTest(t, new Store())),
    store = domain.store;
  const session = domain.createSession("local-owner", {
    projectId: domain.createProject("local-owner", "Test").id,
    prompt: "Discuss",
    requestId: "initial",
  });
  const received: (string | undefined)[] = [];
  const application = createServer((req, res) => {
    received.push(req.headers.cookie);
    res.end("application");
  });
  new WebSocketServer({ server: application }).on("connection", (ws, req) => {
    received.push(req.headers.cookie);
    ws.close(1000);
  });
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "ready",
    services: [
      { port: 5173, target: `http://127.0.0.1:${await listen(application)}` },
    ],
  });
  const gateway = previewGateway(store, settings);
  const front = createServer((req, res) => void gateway.http(req, res));
  front.on("upgrade", (req, socket, head) =>
    gateway.upgrade(req, socket, head),
  );
  const port = await listen(front);
  t.after(() => {
    gateway.close();
    for (const server of [front, application]) {
      server.close();
      server.closeAllConnections();
    }
  });
  const home = previewHost(settings, session.id, 5173);
  return {
    received,
    grant: previewGrant(store, session.id, 5173, "owner", 60_000),
    visit: (cookie: string) =>
      new Promise<number>((done, fail) => {
        request(
          { host: "127.0.0.1", port, headers: { host: home.host, cookie } },
          (response) => {
            // Whatever proxy is in front, and also where access is refused.
            assert.deepEqual(
              [
                response.headers["x-content-type-options"],
                response.headers["referrer-policy"],
              ],
              ["nosniff", "no-referrer"],
            );
            response.resume();
            response.on("end", () => done(response.statusCode!));
          },
        )
          .on("error", fail)
          .end();
      }),
    /** Whether the application accepted a WebSocket. */
    socket: (cookie: string) =>
      new Promise<boolean>((done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
          headers: { host: home.host, origin: home.origin, cookie },
        });
        let opened = false;
        ws.on("open", () => (opened = true));
        ws.on("error", () => {});
        ws.on("close", () => done(opened));
      }),
  };
}

test("over HTTPS a preview admits only its own host's cookie, whatever a parent domain adds", async (t) => {
  const p = await setup(t, hosted);
  const real = `__Host-workbench_preview=${p.grant}`,
    injected = "workbench_preview=injected";
  for (const sent of [`${injected}; ${real}`, `${real}; ${injected}`]) {
    assert.equal(await p.visit(sent), 200);
    assert.equal(await p.socket(sent), true);
  }
  assert.deepEqual(p.received, [undefined, undefined, undefined, undefined]);
  const old = `workbench_preview=${p.grant}`;
  assert.equal(await p.visit(old), 403);
  assert.equal(await p.socket(old), false);
  assert.equal(p.received.length, 4);
});

test("plain HTTP previews keep the unprefixed cookie", async (t) => {
  const p = await setup(t, config);
  assert.equal(await p.visit(`workbench_preview=${p.grant}`), 200);
  assert.equal(await p.socket(`workbench_preview=${p.grant}`), true);
});

test("the gateway keeps every workbench cookie, old name or new, from the application", async (t) => {
  const p = await setup(t, hosted);
  const names = [
    "workbench_preview",
    "workbench_door_41000",
    "workbench_local_3080",
    "workspace_session",
    "workspace_oauth",
    "workspace_setup",
  ];
  const sent = [
    "first=1",
    ...names.map((name) => `${name}=secret`),
    ...names.slice(1).map((name) => `__Host-${name}=secret`),
    `__Host-workbench_preview=${p.grant}`,
    "__Host-app=2",
    "my_workspace_session=3",
  ].join("; ");
  assert.equal(await p.visit(sent), 200);
  assert.equal(await p.socket(sent), true);
  const own = "first=1; __Host-app=2; my_workspace_session=3";
  assert.deepEqual(p.received, [own, own]);
});
