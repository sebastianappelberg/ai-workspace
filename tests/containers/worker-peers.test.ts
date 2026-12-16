import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { command } from "../../server/execution.ts";

const image = process.env.AGENT_IMAGE || "workspace-agent:local";

async function freePort() {
  const server = createServer().listen(0, "0.0.0.0");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

test("with the peers of its unit, the worker serves session containers and hangs up on a network outside the range", async () => {
  const unit = readFileSync("deploy/ai-workspace-worker.service", "utf8");
  const peers = /^Environment=WORKER_PEERS=(\S+)$/m.exec(unit)?.[1];
  assert.equal(peers, "172.16.0.0/12");
  const root = mkdtempSync(resolve(tmpdir(), "workbench-peers-"));
  const port = await freePort();
  const stamp = Date.now().toString(36);
  const worker = spawn(
    process.execPath,
    ["--import", "tsx", "server/worker.ts"],
    {
      env: {
        ...process.env,
        WORKER_TOKEN: "fixture",
        WORKER_PORT: String(port),
        WORKER_PEERS: peers,
        WORKSPACE_URL: "http://127.0.0.1:9",
        AGENT_IMAGE_UPDATE_HOURS: "0",
        EXECUTION_DIR: resolve(root, "executions"),
        REPOSITORY_ROOT: root,
      },
      stdio: "ignore",
    },
  );
  const networks: string[] = [];
  // As a session's agent calls its tools, without a capability.
  const call = async (name: string, subnet: string) => {
    const network = `workbench-peers-${name}-${stamp}`;
    const created = await command("docker", [
      "network",
      "create",
      "--subnet",
      subnet,
      network,
    ]);
    assert.equal(created.code, 0, created.stderr);
    networks.push(network);
    return command("docker", [
      "run",
      "--rm",
      "--network",
      network,
      "--add-host",
      "host.docker.internal:host-gateway",
      image,
      "curl",
      "-sSv",
      "-m",
      "10",
      "-X",
      "POST",
      `http://host.docker.internal:${port}/tools`,
    ]);
  };
  try {
    const deadline = Date.now() + 30_000;
    while (
      !(await fetch(`http://127.0.0.1:${port}/tools`).catch(() => undefined))
    ) {
      assert.equal(worker.exitCode, null, "the worker stopped");
      assert.ok(Date.now() < deadline, "the worker does not listen");
      await new Promise((done) => setTimeout(done, 200));
    }
    const session = await call("session", "172.29.213.0/24");
    assert.equal(session.code, 0, session.stderr);
    assert.match(session.stderr, /HTTP\/1\.1 401/);
    assert.match(session.stdout, /capability expired/);
    const outside = await call("outside", "10.213.213.0/24");
    assert.match(outside.stderr, /Connected to host\.docker\.internal/);
    assert.notEqual(outside.code, 0);
    assert.doesNotMatch(outside.stderr, /< HTTP/);
    assert.equal(outside.stdout, "");
  } finally {
    worker.kill("SIGKILL");
    for (const network of networks)
      await command("docker", ["network", "rm", network]);
    rmSync(root, { recursive: true, force: true });
  }
});
