import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { connect as tcp, type AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { digest, localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import {
  terminalSockets,
  workerTerminalUpgrade,
} from "../server/terminal-socket.ts";
import { Terminals } from "../server/terminal.ts";
import {
  closeReason,
  terminalClose,
  terminalRetries,
} from "../shared/terminal.ts";
import { config } from "./fixtures.ts";

const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
const listen = (server: Server) =>
  new Promise<number>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done((server.address() as AddressInfo).port),
    ),
  );
/** Connects like a browser and collects what arrives until the socket closes. */
function open(url: string, headers: Record<string, string>, send?: string) {
  return new Promise<{ code: number; reason: string; received: string }>(
    (done, fail) => {
      const ws = new WebSocket(url, { headers });
      let received = "";
      ws.on("open", () => send && ws.send(send));
      ws.on("message", (data) => {
        received += data.toString();
        if (received.includes("echo:")) ws.close(1000);
      });
      ws.on("close", (code, reason) =>
        done({ code, reason: reason.toString(), received }),
      );
      ws.on("error", fail);
    },
  );
}
/**
 * Sends an upgrade followed at once by an unmasked frame, which clients must
 * never send, and resolves when the server ends the connection.
 */
function malformed(
  port: number,
  path: string,
  headers: Record<string, string>,
) {
  return new Promise<string>((done, fail) => {
    const socket = tcp(port, "127.0.0.1");
    let response = "";
    socket.on("connect", () =>
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          "",
          "",
        ].join("\r\n") + "\x81\x05hello",
        "latin1",
      ),
    );
    socket.on("data", (data) => (response += data.toString("latin1")));
    socket.on("close", () => done(response));
    socket.on("error", fail);
  });
}
async function setup(
  worker?: (ws: WebSocket) => void,
  settings: typeof config = config,
) {
  const domain = new Domain(new Store()),
    store = domain.store,
    project = domain.createProject("local-owner", "Test"),
    created = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Discuss",
      requestId: "initial",
    });
  const session = store.put("sessions", {
    ...created,
    writer: "owner",
    status: "paused",
  });
  let workerUrl = "http://127.0.0.1:9",
    workerServer: Server | undefined;
  const contacted: string[] = [];
  if (worker) {
    workerServer = createServer();
    const sockets = new WebSocketServer({ server: workerServer });
    sockets.on("connection", (ws, req) => {
      contacted.push(req.headers.authorization || "");
      worker(ws);
    });
    workerUrl = `http://127.0.0.1:${await listen(workerServer)}`;
  }
  const terminals = terminalSockets(store, settings, domain, workerUrl);
  const app = createServer();
  app.on("upgrade", (req, socket, head) => {
    if (!terminals.upgrade(req, socket, head)) socket.destroy();
  });
  const port = await listen(app);
  return {
    store,
    session,
    contacted,
    port,
    connect: (
      headers: Record<string, string> = { origin: config.origin, cookie },
      send?: string,
    ) =>
      open(
        `ws://127.0.0.1:${port}/api/sessions/${session.id}/terminal`,
        headers,
        send,
      ),
    close() {
      for (const ws of terminals.sockets.clients) ws.terminate();
      app.close();
      app.closeAllConnections();
      workerServer?.close();
      workerServer?.closeAllConnections();
      store.close();
    },
  };
}

test(
  "the owner's terminal reaches the worker under local cookie sign-in",
  { timeout: 10_000 },
  async () => {
    const t = await setup((ws) => {
      ws.send("$ ");
      ws.on("message", (data) => ws.send(`echo:${data}`));
    });
    try {
      const result = await t.connect(undefined, '{"input":"ls\\n"}');
      assert.equal(result.code, 1000);
      assert.equal(result.received, '$ echo:{"input":"ls\\n"}');
      assert.deepEqual(t.contacted, [`Bearer ${config.workerToken}`]);
    } finally {
      t.close();
    }
  },
);

test(
  "terminal refusals reach the browser as reasons instead of dropped sockets",
  { timeout: 10_000 },
  async () => {
    const t = await setup(() => assert.fail("The worker must not be reached"));
    try {
      const locked = await (() => {
        t.store.put("sessions", { ...t.session, readOnly: true });
        return t.connect();
      })();
      assert.deepEqual(
        [locked.code, locked.reason],
        [
          terminalClose.denied,
          "Disable the read-only lock to use the terminal",
        ],
      );
      t.store.put("sessions", { ...t.session, writer: null });
      const released = await t.connect();
      assert.deepEqual(
        [released.code, released.reason],
        [terminalClose.denied, "Take manual control to use the terminal"],
      );
      t.store.put("sessions", t.session);
      // No shell runs beside a proof of the session's definition.
      const domain = new Domain(t.store);
      const proof = domain.operations.request(t.session, "prove", {
        definition: t.store.require("environments", t.session.id).definition,
        base: "",
      });
      const validating = await t.connect();
      assert.deepEqual(
        [validating.code, validating.reason],
        [
          terminalClose.denied,
          "The environment definition is being validated; reconnect when it finishes",
        ],
      );
      t.store.put("operations", { ...proof, status: "failed" });
      const signedOut = await t.connect({ origin: config.origin });
      assert.deepEqual(
        [signedOut.code, signedOut.reason],
        [terminalClose.denied, "Sign in again to use the terminal"],
      );
      const foreign = await t.connect({
        origin: "http://evil.example",
        cookie,
      });
      assert.equal(foreign.code, terminalClose.denied);
      assert.match(foreign.reason, /workbench's own address/);
      assert.equal(t.contacted.length, 0);
      for (const r of [locked, released, validating, signedOut, foreign])
        assert.equal(terminalRetries(r.code), false);
    } finally {
      t.close();
    }
  },
);

test(
  "worker failures and shell exits are reported and retried",
  { timeout: 10_000 },
  async () => {
    const unreachable = await setup();
    try {
      const r = await unreachable.connect();
      assert.equal(r.code, terminalClose.unavailable);
      assert.match(r.reason, /^Terminal service unreachable: .*ECONNREFUSED/);
      assert.equal(terminalRetries(r.code), true);
    } finally {
      unreachable.close();
    }
    const exiting = await setup((ws) => {
      ws.send("Error response from daemon: container is not running\n");
      ws.close(terminalClose.exited, "The shell exited (code 1)");
    });
    try {
      const r = await exiting.connect();
      assert.equal(
        r.received,
        "Error response from daemon: container is not running\n",
      );
      assert.deepEqual(
        [r.code, r.reason],
        [terminalClose.exited, "The shell exited (code 1)"],
      );
      assert.equal(terminalRetries(r.code), true);
    } finally {
      exiting.close();
    }
    // An abnormal worker close cannot be forwarded as-is.
    const dropped = await setup((ws) => ws.terminate());
    try {
      const r = await dropped.connect();
      assert.deepEqual(
        [r.code, r.reason],
        [
          terminalClose.unavailable,
          "The terminal service closed the connection",
        ],
      );
    } finally {
      dropped.close();
    }
  },
);

test(
  "a shell that cannot start closes its clients with the failure, and release says so",
  { timeout: 10_000 },
  async () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-terminal-"));
    const runtime = { name: (id: string) => id, directory: () => root };
    const server = createServer(),
      sockets = new WebSocketServer({ server });
    const port = await listen(server);
    const attach = (terminals: Terminals) => {
      sockets.removeAllListeners("connection");
      sockets.on("connection", (ws) => terminals.attach("session", ws));
      return open(`ws://127.0.0.1:${port}`, {});
    };
    try {
      const failing = new Terminals(runtime, () => [
        process.execPath,
        [
          "-e",
          "process.stderr.write('Error response from daemon: container is not running\\n'); process.exit(1)",
        ],
      ]);
      const failed = await attach(failing);
      assert.match(failed.received, /container is not running/);
      assert.deepEqual(
        [failed.code, failed.reason],
        [terminalClose.exited, "The shell exited (code 1)"],
      );
      assert.equal(failing.active("session"), false);
      assert.match(
        readFileSync(resolve(root, "logs", "terminal.log"), "utf8"),
        /container is not running/,
      );

      const lasting = new Terminals(runtime, () => [
        process.execPath,
        ["-e", "process.stdout.write('$ '); process.stdin.resume()"],
      ]);
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      sockets.removeAllListeners("connection");
      sockets.on("connection", (socket) => lasting.attach("session", socket));
      const closed = new Promise<[number, string]>((done) =>
        ws.on("close", (code, reason) => done([code, reason.toString()])),
      );
      await new Promise<void>((done) =>
        ws.on("message", (data) => data.toString() === "$ " && done()),
      );
      await lasting.close("session");
      assert.deepEqual(await closed, [
        terminalClose.denied,
        "Manual control was released",
      ]);
    } finally {
      for (const ws of sockets.clients) ws.terminate();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "malformed frames on refused or accepted terminal sockets end only that connection",
  { timeout: 10_000 },
  async () => {
    const t = await setup((ws) => {
      ws.send("$ ");
      ws.on("message", (data) => ws.send(`echo:${data}`));
    });
    const path = `/api/sessions/${t.session.id}/terminal`;
    try {
      const foreign = await malformed(t.port, path, {
        Origin: "http://evil.example",
      });
      assert.match(foreign, /^HTTP\/1\.1 101/);
      t.store.put("sessions", { ...t.session, writer: null });
      await malformed(t.port, path, { Origin: config.origin, Cookie: cookie });
      t.store.put("sessions", t.session);
      await malformed(t.port, path, { Origin: config.origin, Cookie: cookie });
      // The application still serves its owner.
      const result = await t.connect(undefined, '{"input":"ls\\n"}');
      assert.equal(result.received, '$ echo:{"input":"ls\\n"}');
    } finally {
      t.close();
    }
  },
);

test(
  "the worker refuses with reasons and survives malformed frames",
  { timeout: 10_000 },
  async () => {
    let session = {
      id: "session",
      writer: "owner",
      readOnly: false,
    } as any;
    const attached: string[] = [];
    const server = createServer();
    server.on(
      "upgrade",
      workerTerminalUpgrade({
        token: "worker-test-secret",
        sockets: new WebSocketServer({ noServer: true }),
        session: async (id) => {
          if (id !== session.id) throw new Error("Session not found");
          return session;
        },
        attach: (id, ws) => {
          attached.push(id);
          ws.send("$ ");
        },
        close: async () => {},
      }),
    );
    const port = await listen(server);
    const url = (id = "session") => `ws://127.0.0.1:${port}/terminal/${id}`;
    const authorized = { Authorization: "Bearer worker-test-secret" };
    try {
      const wrong = await open(url(), { Authorization: "Bearer wrong" });
      assert.deepEqual(
        [wrong.code, wrong.reason],
        [
          terminalClose.denied,
          "The worker rejected the application's credentials",
        ],
      );
      const missing = await open(url("other"), authorized);
      assert.deepEqual(
        [missing.code, missing.reason],
        [
          terminalClose.unavailable,
          "The worker could not read the session: Session not found",
        ],
      );
      session = { ...session, readOnly: true };
      const locked = await open(url(), authorized);
      assert.deepEqual(
        [locked.code, locked.reason],
        [
          terminalClose.denied,
          "Disable the read-only lock to use the terminal",
        ],
      );
      await malformed(port, "/terminal/session", {});
      await malformed(port, "/terminal/session", authorized);
      session = { ...session, readOnly: false };
      await malformed(port, "/terminal/session", authorized);
      assert.deepEqual(attached, ["session"]);
      const ws = new WebSocket(url(), { headers: authorized });
      const first = await new Promise<string>((done) =>
        ws.once("message", (data) => done(data.toString())),
      );
      assert.equal(first, "$ ");
      ws.close();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },
);

test("close reasons fit the WebSocket limit", () => {
  assert.equal(closeReason("short"), "short");
  const long = closeReason("é".repeat(200));
  assert.ok(new TextEncoder().encode(long).length <= 123);
  assert.ok(long.endsWith("…"));
});

test("over HTTPS the terminal takes the owner's login beside an injected cookie, never the old name", async () => {
  const hosted = {
    ...config,
    origin: "https://work.example.com",
    previewOrigin: "https://preview.example.com",
    devAuth: false,
    allowedLogin: "local-owner",
  };
  const t = await setup(
    (ws) => ws.on("message", (data) => ws.send(`echo:${data}`)),
    hosted,
  );
  try {
    t.store.put("meta", {
      ...entity(`session:${digest("terminal-login")}`),
      value: JSON.stringify({
        login: "local-owner",
        expires: Date.now() + 60_000,
      }),
    });
    const real = "__Host-workspace_session=terminal-login",
      injected = "workspace_session=injected";
    for (const sent of [`${injected}; ${real}`, `${real}; ${injected}`])
      assert.equal(
        (await t.connect({ origin: hosted.origin, cookie: sent }, "hi"))
          .received,
        "echo:hi",
      );
    const old = await t.connect({
      origin: hosted.origin,
      cookie: "workspace_session=terminal-login",
    });
    assert.equal(old.code, terminalClose.denied);
    assert.equal(t.contacted.length, 2);
  } finally {
    t.close();
  }
});

test(
  "an open terminal closes, passing nothing either way, once its login expires or signs out",
  { timeout: 10_000 },
  async () => {
    const hosted = { ...config, devAuth: false, allowedLogin: "local-owner" };
    for (const end of ["expired", "signed out"] as const) {
      let output: (text: string) => void = () => {};
      const reached: string[] = [];
      const t = await setup((ws) => {
        output = (text) => ws.send(text);
        ws.on("message", (data) => reached.push(data.toString()));
      }, hosted);
      const login = (expires: number) =>
        t.store.put("meta", {
          ...entity(`session:${digest("terminal-login")}`),
          value: JSON.stringify({ login: "local-owner", expires }),
        });
      try {
        login(Date.now() + 60_000);
        const ws = new WebSocket(
          `ws://127.0.0.1:${t.port}/api/sessions/${t.session.id}/terminal`,
          {
            headers: {
              origin: config.origin,
              cookie: "workspace_session=terminal-login",
            },
          },
        );
        let received = "";
        ws.on("message", (data) => (received += data.toString()));
        const closed = new Promise<{ code: number; reason: string }>((done) =>
          ws.on("close", (code, reason) =>
            done({ code, reason: reason.toString() }),
          ),
        );
        await new Promise((done) => ws.on("open", done));
        ws.send("before");
        while (!reached.length) await new Promise((r) => setTimeout(r, 10));
        output("shown");
        while (!received) await new Promise((r) => setTimeout(r, 10));
        if (end === "expired") login(Date.now() - 1);
        else t.store.remove("meta", `session:${digest("terminal-login")}`);
        output("hidden");
        ws.send("after");
        const result = await closed;
        assert.deepEqual(
          [result.code, result.reason],
          [terminalClose.denied, "Sign in again to use the terminal"],
          end,
        );
        assert.equal(received, "shown", end);
        assert.deepEqual(reached, ["before"], end);
      } finally {
        t.close();
      }
    }
  },
);
