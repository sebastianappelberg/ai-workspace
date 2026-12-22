import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { WebSocket } from "ws";
import type { Config } from "../server/auth.ts";
import { Domain } from "../server/domain.ts";
import { frontDoor } from "../server/front-door.ts";
import { previewHost } from "../server/preview-grants.ts";
import { Store } from "../server/store.ts";
import { listenTlsAsk, servesHostname, tlsAsk } from "../server/tls-ask.ts";
import { closeAfterTest, config } from "./fixtures.ts";

const hosted: Config = {
  ...config,
  origin: "https://work.example.com",
  previewOrigin: "https://preview.example.com",
  devAuth: false,
};
const listen = async (t: TestContext, server: Server) => {
  if (!server.listening) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return (server.address() as AddressInfo).port;
};
/** One answer, whole: status, headers but the date, and body. */
const get = (port: number, path: string, options = {}) =>
  new Promise<{ status: number; headers: object; body: string }>(
    (done, fail) => {
      request({ host: "127.0.0.1", port, path, ...options }, (response) => {
        let body = "";
        response.on("data", (chunk) => (body += String(chunk)));
        response.on("end", () => {
          const { date: _, ...headers } = response.headers;
          done({ status: response.statusCode!, headers, body });
        });
      })
        .on("error", fail)
        .end();
    },
  );

/** A project with two sessions, of which one declares port 5173. */
function workbench(t: TestContext) {
  const domain = new Domain(closeAfterTest(t, new Store())),
    { store } = domain;
  const project = domain.createProject("local-owner", "Test");
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Discuss",
    requestId: "initial",
  });
  const environment = store.require("environments", session.id);
  store.put("environments", {
    ...environment,
    definition: { ...environment.definition, ports: [5173, 8080] },
  });
  return {
    domain,
    store,
    project,
    session,
    name: (port: number | string, id = session.id) =>
      `s-${id}-p-${port}.preview.example.com`,
  };
}

test("certificates are for the application and declared ports of sessions that are not archived", (t) => {
  const { domain, store, project, session, name } = workbench(t);
  const serves = (host: string) => servesHostname(store, hosted, host);
  assert.equal(serves("work.example.com"), true);
  assert.equal(serves(name(5173)), true);
  assert.equal(serves(name(8080)), true);
  assert.equal(
    name(5173),
    previewHost(hosted, session.id, 5173).hostname,
    "the name previews and share links use",
  );
  for (const host of [
    name(3000),
    name(5173, "00000000-0000-4000-8000-000000000000"),
    name("05173"),
    name("5173.evil"),
    `x.${name(5173)}`,
    `${name(5173)}.evil.example`,
    `${name(5173)}:443`,
    "preview.example.com",
    "check.preview.example.com",
    "example.com",
    "x.work.example.com",
    "127.0.0.1",
    "",
  ])
    assert.equal(serves(host), false, host);

  // A sleeping session wakes when its preview is opened; an archived one is over.
  assert.equal(store.require("environments", session.id).status, "new");
  domain.archive(session.id, "local-owner", true);
  assert.equal(serves(name(5173)), false, "archived session");
  domain.archive(session.id, "local-owner", false);
  assert.equal(serves(name(5173)), true, "restored session");
  store.put("projects", {
    ...store.require("projects", project.id),
    archivedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(serves(name(5173)), false, "archived project");
  assert.equal(serves("work.example.com"), true);
});

test("the certificate check answers yes or no, and the same no to everything else", async (t) => {
  const { store, name } = workbench(t);
  const port = await listen(t, tlsAsk(store, hosted));
  const ask = (domain: string) =>
    get(port, `/tls/ask?domain=${encodeURIComponent(domain)}`);
  for (const domain of ["work.example.com", name(5173), "WORK.Example.com"]) {
    const { status, body } = await ask(domain);
    assert.deepEqual([status, body], [200, ""], domain);
  }
  const no = await ask("unknown.example.com");
  assert.deepEqual([no.status, no.body], [404, ""]);
  for (const path of [
    `/tls/ask?domain=${name(3000)}`,
    "/tls/ask",
    "/tls/ask?domain=",
    "/tls/ask?domain=work.example.com&domain=evil.example.com",
    "/",
    "/api/health",
    "/api/sessions",
    "//",
  ])
    assert.deepEqual(await get(port, path), no, path);
  assert.deepEqual(
    await get(port, "/tls/ask?domain=work.example.com", { method: "POST" }),
    no,
  );
  // It is on this computer only, whatever HOST the application listens on.
  const listening = listenTlsAsk(store, hosted, 0);
  await once(listening, "listening");
  await listen(t, listening);
  assert.equal((listening.address() as AddressInfo).address, "127.0.0.1");
});

test("a certificate check whose port is taken leaves the application running", async (t) => {
  const { store } = workbench(t);
  const port = await listen(t, createServer());
  const said = t.mock.method(console, "error", () => {});
  const server = listenTlsAsk(store, hosted, port);
  await once(server, "error");
  assert.match(String(said.mock.calls[0].arguments[0]), /EADDRINUSE/);
});

test("the proxy check shows the Host that arrived, over HTTP and WebSocket, and leaves previews their path", async (t) => {
  const door = frontDoor(hosted);
  const server = createServer((req, res) => {
    if (!door.http(req, res)) res.writeHead(418).end();
  });
  server.on("upgrade", (req, socket, head) => {
    if (!door.upgrade(req, socket, head)) socket.destroy();
  });
  const port = await listen(t, server);
  const ask = (host: string, path = "/api/front-door") =>
    get(port, path, { headers: { host } });
  const first = JSON.parse((await ask("work.example.com")).body);
  assert.deepEqual(Object.keys(first), ["product", "instance", "host"]);
  assert.equal(first.host, "work.example.com");
  const second = JSON.parse((await ask("check.preview.example.com")).body);
  assert.deepEqual(second, { ...first, host: "check.preview.example.com" });
  const preview = "s-one-p-5173.preview.example.com";
  assert.equal((await ask(preview)).status, 418);
  assert.equal(
    (await ask("work.example.com", "/api/front-door/x")).status,
    418,
  );

  const socket = (host: string) =>
    new Promise<string>((done) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/front-door`, {
        headers: { host },
      });
      let received = "refused";
      ws.on("message", (data) => (received = String(data)));
      ws.on("error", () => {});
      ws.on("close", () => done(received));
    });
  assert.deepEqual(JSON.parse(await socket("work.example.com")), first);
  assert.equal(await socket(preview), "refused");
});

test("the installed application listens for the certificate check on loopback, and its public listener has none", async (t) => {
  const unit = readFileSync("deploy/ai-workspace.service", "utf8");
  assert.match(unit, /^Environment=TLS_ASK_PORT=3002$/m);
  assert.match(
    readFileSync("deploy/Caddyfile.on-demand", "utf8"),
    /ask http:\/\/127\.0\.0\.1:3002\/tls\/ask$/m,
  );
  const data = mkdtempDisposableSync(`${tmpdir()}/workbench-ask-`);
  const free = async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, "close");
    return port;
  };
  const [main, ask] = [await free(), await free()];
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "server/index.ts"],
    {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        // As a proxy in a container would need it; the check stays on loopback.
        HOST: "0.0.0.0",
        PORT: String(main),
        TLS_ASK_PORT: String(ask),
        APP_ORIGIN: "https://work.example.com",
        PREVIEW_ORIGIN: "https://preview.example.com",
        DATA_DIR: data.path,
        WORKER_TOKEN: "a".repeat(64),
      },
    },
  );
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    // Windows keeps the database locked until the application exits.
    data.remove();
  });
  for await (const line of child.stdout)
    if (String(line).includes("Workbench listening")) break;
  const path = "/tls/ask?domain=work.example.com";
  assert.equal((await get(ask, path)).status, 200);
  for (const host of [
    "work.example.com",
    "check.preview.example.com",
    "s-one-p-5173.preview.example.com",
    `127.0.0.1:${ask}`,
  ]) {
    // Like any path the application does not know, whoever the proxy says asks.
    const headers = { host };
    const asked = await get(main, path, { headers });
    const unknown = await get(main, "/tls/other?domain=work.example.com", {
      headers,
    });
    assert.deepEqual(asked, unknown, host);
  }
  const outside = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && !entry.internal && entry.family === "IPv4");
  if (outside) {
    assert.ok(await get(main, "/api/health", { host: outside.address }));
    await assert.rejects(get(ask, path, { host: outside.address }), {
      code: "ECONNREFUSED",
    });
  }
});
