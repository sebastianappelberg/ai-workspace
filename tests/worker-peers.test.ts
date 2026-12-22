import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { resolve } from "node:path";
import { restrictPeers, workerPeers } from "../server/worker-peers.ts";

test("the worker accepts this computer and the configured ranges only", () => {
  const allowed = workerPeers("172.16.0.0/12, 2001:db8::/32");
  for (const address of [
    "127.0.0.1",
    "127.8.8.8",
    "::1",
    "::ffff:127.0.0.1",
    "172.16.0.0",
    "172.20.3.4",
    "172.31.255.255",
    "::ffff:172.17.0.2",
    "::FFFF:172.17.0.2",
    "2001:db8::7",
  ])
    assert.equal(allowed(address), true, address);
  for (const address of [
    "172.15.255.255",
    "172.32.0.0",
    "10.0.0.1",
    "192.168.1.2",
    "203.0.113.5",
    "::ffff:203.0.113.5",
    "::ffff:172.32.0.1",
    "::",
    "fe80::1",
    "2001:db9::7",
    "",
    "172.20.3.4, 203.0.113.5",
    undefined, // the peer is gone already
  ])
    assert.equal(allowed(address), false, String(address));
  assert.equal(workerPeers("0.0.0.0/0")("203.0.113.5"), true);
  assert.equal(workerPeers(undefined)("203.0.113.5"), true);
});

// No firewall rule is judged for opening port 3081, because of this: rules such
// as "allow from 0.0.0.0/1" and "allow from 128.0.0.0/1" let nobody in.
test("the installed service refuses the internet, whatever the firewall lets through", () => {
  const unit = readFileSync("deploy/ai-workspace-worker.service", "utf8");
  const peers = /^Environment=WORKER_PEERS=(\S+)$/m.exec(unit)?.[1];
  assert.ok(peers, "the unit sets no WORKER_PEERS, which accepts everyone");
  const allowed = workerPeers(peers);
  for (const address of ["1.1.1.1", "126.0.0.1", "128.0.0.1", "203.0.113.5"]) {
    assert.equal(allowed(address), false, address);
    assert.equal(allowed(`::ffff:${address}`), false, address);
  }
  assert.equal(allowed("2606:4700::1111"), false);
  // Session networks (default-address-pools) and Docker's default bridge.
  for (const address of ["172.20.0.2", "172.23.255.2", "172.17.0.2"])
    assert.equal(allowed(address), true, address);
});

test("a range that cannot be read is an error, never an open gateway", () => {
  for (const value of [
    "",
    " ",
    "172.16.0.0",
    "172.16.0.0/",
    "172.16.0.0/33",
    "172.16.0.0/-1",
    "172.16.0/12",
    "172.16.0.0/12/8",
    "172.16.0.0/12,",
    "::/129",
    "docker0",
    "any",
  ])
    assert.throws(() => workerPeers(value), /WORKER_PEERS/, value);
});

/** An address of this computer that a connection to it comes from, besides loopback. */
function ownAddress(t: TestContext) {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && !entry.internal && entry.family === "IPv4");
  if (!address) t.skip("This computer has only loopback addresses");
  return address?.address;
}
/** What a raw client gets back before the connection ends. */
async function answer(
  host: string,
  port: number,
  request: string,
  allowReset = false,
) {
  const socket = connect(port, host);
  let received = "";
  socket.setEncoding("utf8").on("data", (data) => (received += data));
  socket.write(request);
  try {
    await once(socket, "close");
  } catch (error) {
    if (!allowReset || (error as NodeJS.ErrnoException).code !== "ECONNRESET")
      throw error;
  }
  return received;
}

test("a refused peer is disconnected before its request or upgrade is handled", async (t) => {
  const own = ownAddress(t);
  if (!own) return;
  const requests = {
    http: `GET / HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    upgrade: `GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
  };
  for (const [listen, peers, expected] of [
    ["0.0.0.0", "192.0.2.0/24", false],
    ["::", "192.0.2.0/24", false],
    ["0.0.0.0", `192.0.2.0/24,${own}/32`, true],
    ["::", `${own}/32`, true],
    ["0.0.0.0", undefined, true],
  ] as const) {
    const handled: string[] = [];
    const server = createServer((_, response) => {
      handled.push("http");
      response.end("hello");
    });
    server.on("upgrade", (_, socket) => {
      handled.push("upgrade");
      socket.end("HTTP/1.1 400 hello\r\n\r\n");
    });
    restrictPeers(server, peers);
    server.listen(0, listen);
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      for (const [kind, request] of Object.entries(requests)) {
        const label = `${kind} on ${listen} with ${peers}`;
        assert.equal(
          (await answer(own, port, request, !expected)).includes("hello"),
          expected,
          label,
        );
        assert.equal(handled.splice(0).includes(kind), expected, label);
        assert.match(await answer("127.0.0.1", port, request), /hello/, label);
        handled.length = 0;
      }
    } finally {
      server.close();
    }
  }
});

test("the worker does not start with peers it cannot read", async () => {
  using root = mkdtempDisposableSync(resolve(tmpdir(), "workbench-peers-"));
  const worker = spawn(
    process.execPath,
    ["--import", "tsx", "server/worker.ts"],
    {
      env: {
        ...process.env,
        WORKER_TOKEN: "fixture",
        WORKER_PORT: "0",
        WORKER_PEERS: "172.16.0.0",
        WORKSPACE_URL: "http://127.0.0.1:9",
        EXECUTION_DIR: resolve(root.path, "executions"),
        REPOSITORY_ROOT: root.path,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let errors = "";
  worker.stderr.setEncoding("utf8").on("data", (data) => (errors += data));
  const [code] = await once(worker, "close");
  assert.equal(code, 1);
  assert.match(errors, /WORKER_PEERS: "172\.16\.0\.0" is not an address range/);
});
