import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { Runtime, projectVolume } from "../../server/runtime.ts";
import { engineDnsLauncher, engineDnsServer } from "../../server/engine-dns.ts";
import { saveProjectData } from "../../server/data-snapshots.ts";
import { command } from "../../server/execution.ts";
import { builtinCaches } from "../../server/validation.ts";
import { createApp, previewGrant } from "../../server/app.ts";
import { previewDoors } from "../../server/preview.ts";
import { Store, entity } from "../../server/store.ts";
import { defaultDefinition } from "../../shared/types.ts";
import type { EnvironmentDefinition, Project } from "../../shared/types.ts";
const image = process.env.AGENT_IMAGE || "workspace-agent:local";
const small = "alpine:3.24.1";
const layered = "workbench-template-layers:check";

function fixture(
  id: string,
  definition: EnvironmentDefinition,
  project: Project,
) {
  return {
    session: {
      ...entity(id),
      ownerId: "owner",
      projectId: project.id,
      title: "Environment",
      status: "idle" as const,
      model: {
        harness: "codex" as const,
        model: "fixture",
        effort: "high" as const,
      },
      readOnly: false,
      writer: null,
      lastInteractionAt: new Date().toISOString(),
      panelRevision: 0,
      contextDocumentIds: [],
    },
    environment: {
      ...entity(id),
      projectId: project.id,
      sessionId: id,
      status: "new" as const,
      definition,
      branch: `workbench/${id}`,
      services: [],
      lastUsedAt: new Date().toISOString(),
      generation: 0,
    },
    project,
  };
}
const projectFor = (
  id: string,
  definition: EnvironmentDefinition,
  extra: Partial<Project> = {},
): Project => ({
  ...entity(id),
  ownerId: "owner",
  name: "Environment",
  instructions: "",
  documents: [],
  sources: [],
  definition,
  lastInteractionAt: new Date().toISOString(),
  ...extra,
});
const cacheVolumes = (project: string, declared: string[] = []) =>
  [...builtinCaches.map((c) => c.name), ...declared].map(
    (name) => `workbench-cache-${project}-${name}`,
  );
async function cleanup(r: Runtime, ids: string[], volumes: string[] = []) {
  for (const id of ids) {
    for (const suffix of ["engine", "runtime"])
      await command("docker", ["rm", "-f", r.name(id, suffix)]);
    await command("docker", ["network", "rm", r.name(id, "network")]);
    for (const suffix of ["data-home", "engine-data", "engine-shared"])
      await command("docker", ["volume", "rm", r.name(id, suffix)]);
  }
  for (const volume of volumes)
    await command("docker", ["volume", "rm", volume]);
}
const exec = async (r: Runtime, id: string, script: string) => {
  const result = await r.exec(id, script);
  assert.equal(result.code, 0, result.output);
  return result.output.trim();
};

// A loopback-only parent resolver reproduces the nested Docker DNS failure
// without depending on public DNS, internet access, or subscription accounts.
async function parentDnsFixture(r: Runtime, id: string) {
  const server = String.raw`
import socketserver, struct, threading
def read_exact(connection, length):
    data = b''
    while len(data) < length:
        part = connection.recv(length - len(data))
        if not part: raise EOFError()
        data += part
    return data
def answer(query):
    end = 12
    while query[end]: end += query[end] + 1
    end += 1
    kind = struct.unpack('!H', query[end:end+2])[0]
    question = query[12:end+4]
    record = bytes.fromhex('c00c000100010000003c0004cb00710b') if kind == 1 else b''
    return query[:2] + struct.pack('!HHHHH', 0x8180, 1, int(bool(record)), 0, 0) + question + record
class UDP(socketserver.BaseRequestHandler):
    def handle(self):
        query, connection = self.request
        connection.sendto(answer(query), self.client_address)
class TCP(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(3)
        try:
            length = struct.unpack('!H', read_exact(self.request, 2))[0]
            response = answer(read_exact(self.request, length))
            self.request.sendall(struct.pack('!H', len(response)) + response)
        except (OSError, EOFError): pass
class TCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
with socketserver.ThreadingUDPServer(('127.0.0.2', 53), UDP) as udp, TCPServer(('127.0.0.2', 53), TCP) as tcp:
    threading.Thread(target=udp.serve_forever, daemon=True).start()
    tcp.serve_forever()
`;
  const launcher = String.raw`
import socket, subprocess, sys, time
with open('/session-logs/test-dns.log', 'a') as log:
    child = subprocess.Popen(['python3', '-u', '-c', sys.argv[1]], stdout=log, stderr=log, start_new_session=True)
    for _ in range(100):
        if child.poll() is not None: raise RuntimeError('DNS fixture exited')
        try:
            with socket.create_connection(('127.0.0.2', 53), timeout=0.1): break
        except OSError: time.sleep(0.1)
    else: raise RuntimeError('DNS fixture did not start')
with open('/session-logs/test-resolv.conf', 'w') as target:
    target.write('nameserver 127.0.0.2\noptions ndots:0\n')
`;
  await r.docker(["exec", r.name(id), "python3", "-c", launcher, server]);
  const address = await r.docker([
    "inspect",
    "--format",
    `{{(index .NetworkSettings.Networks "${r.name(id, "network")}").IPAddress}}`,
    r.name(id),
  ]);
  await r.docker([
    "exec",
    r.name(id),
    "python3",
    "-c",
    engineDnsLauncher,
    engineDnsServer,
    address,
    "/session-logs/test-resolv.conf",
  ]);
}

test("agent containers cannot act as the owner with a localhost Host header", async () => {
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: tmpdir(),
    workerToken: "container-test-token",
  };
  const app = createApp(new Store(), config, { call: async () => ({}) });
  const server: Server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  try {
    const probe = await command("docker", [
      "run",
      "--rm",
      "--add-host",
      "host.docker.internal:host-gateway",
      "--entrypoint",
      "sh",
      image,
      "-c",
      `curl -s -o /dev/null -w '%{http_code}' -m 5 -H 'Host: localhost:${port}' http://host.docker.internal:${port}/api/state; true`,
    ]);
    // Unreachable (000) on Linux; refused (401) where Docker forwards to loopback.
    assert.match(probe.stdout.trim(), /^(?:000|401)$/, probe.stderr);
  } finally {
    server.close();
  }
});

test("caches and data volumes belong to the runtime user, and project data starts new sessions and resets them", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-data-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    stamp = Date.now().toString(36),
    ids = [`data-a-${stamp}`, `data-b-${stamp}`];
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [],
    volumes: [{ name: "home", mount: "/data" }],
    caches: ["extra"],
    seed: "echo seeded > /data/seed.txt",
  };
  let project = projectFor(`data-project-${stamp}`, definition);
  const volumes = cacheVolumes(project.id, ["extra"]);
  try {
    const a = fixture(ids[0], definition, project);
    await r.prepare(a.session, a.environment, project);
    assert.equal(
      await exec(
        r,
        ids[0],
        `touch ${[...builtinCaches.map((c) => c.path), "/var/cache/workbench/extra"].map((path) => `${path}/ok`).join(" ")} /data/ok && id -u`,
      ),
      String(process.getuid?.() || 1000),
    );
    assert.equal(
      await exec(r, ids[0], "printenv GOCACHE GOMODCACHE PIP_CACHE_DIR"),
      "/var/cache/workbench/go-build\n/var/cache/workbench/go-mod\n/var/cache/workbench/pip",
    );
    assert.equal(await exec(r, ids[0], "cat /data/seed.txt"), "seeded");
    await exec(r, ids[0], "echo signed-in > /data/session.txt");
    const saved = await saveProjectData(r, ids[0], project);
    volumes.push(projectVolume(project.id, saved.snapshot, "home"));
    assert.deepEqual(saved.volumes, ["home"]);
    // The saving session keeps running afterwards.
    assert.equal(await exec(r, ids[0], "cat /data/session.txt"), "signed-in");
    project = { ...project, data: saved };
    const b = fixture(ids[1], definition, project);
    await r.prepare(b.session, b.environment, project);
    assert.equal(await exec(r, ids[1], "cat /data/session.txt"), "signed-in");
    assert.ok(!existsSync(resolve(r.directory(ids[1]), "logs", "seed.log")));
    // Later changes stay in their session until reset.
    await exec(r, ids[1], "echo changed > /data/session.txt");
    await exec(r, ids[0], "echo other > /data/session.txt");
    await r.sleep(ids[1]);
    await r.resetData(ids[1]);
    await r.prepare(b.session, b.environment, project);
    assert.equal(await exec(r, ids[1], "cat /data/session.txt"), "signed-in");
  } finally {
    await cleanup(r, ids, volumes);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stable preview door protects the runtime and survives replacing it", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-port-")),
    r = new Runtime({
      root,
      repositoryRoot: root,
      image,
      previewPorts: [43100, 43199],
    }),
    id = `port-${Date.now().toString(36)}`;
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [4173],
    start: "python3 -m http.server 4173 --bind 0.0.0.0",
    previewAlwaysOn: true,
  };
  const project = projectFor(`port-project-${id}`, definition);
  const store = new Store();
  const doors = previewDoors(store, {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: root,
  });
  try {
    const f = fixture(id, definition, project);
    const state = await r.prepare(f.session, f.environment, project);
    const port = state.publicPorts![4173];
    assert.ok(port >= 43100 && port <= 43199);
    const service = state.services[0];
    assert.equal(service.port, 4173);
    assert.equal(service.url, `http://s-${id}.localhost:${port}`);
    assert.notEqual(new URL(service.target).port, String(port));
    assert.equal((await fetch(service.target)).status, 200);
    store.put("environments", { ...f.environment, ...state });
    doors.reconcile();
    for (let attempt = 0; !doors.listening(port) && attempt < 100; attempt++)
      await new Promise((done) => setTimeout(done, 10));
    assert.ok(doors.listening(port));
    const visit = (path: string, cookie?: string) =>
      new Promise<{ status: number; cookie?: string }>((done, fail) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            path,
            headers: {
              host: new URL(service.url!).host,
              ...(cookie ? { cookie } : {}),
            },
          },
          (response) => {
            response.resume();
            response.on("end", () =>
              done({
                status: response.statusCode!,
                cookie: response.headers["set-cookie"]?.[0].split(";")[0],
              }),
            );
          },
        );
        req.on("error", fail);
        req.end();
      });
    assert.equal((await visit("/")).status, 401);
    const grant = previewGrant(store, id, 4173, "owner", 60_000, true);
    const entered = await visit(`/__auth?token=${grant}`);
    assert.equal(entered.status, 302);
    const cookie = entered.cookie!;
    assert.equal((await visit("/", cookie)).status, 200);
    assert.equal(
      await exec(r, id, "printenv WORKBENCH_PUBLIC_URL_4173"),
      `http://s-${id}.localhost:${port}`,
    );
    await r.configure(id, { ...definition, variables: { CHANGED: "1" } });
    const replaced = await r.prepare(
      f.session,
      {
        ...f.environment,
        definition: { ...definition, variables: { CHANGED: "1" } },
      },
      project,
    );
    assert.equal(replaced.publicPorts![4173], port);
    assert.equal(replaced.services[0].url, service.url);
    assert.notEqual(new URL(replaced.services[0].target).port, String(port));
    store.put("environments", { ...f.environment, ...replaced });
    doors.reconcile();
    assert.equal((await visit("/", cookie)).status, 200);
    assert.equal((await visit("/")).status, 401);
  } finally {
    doors.close();
    store.close();
    await cleanup(r, [id], cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});

test("a session engine runs containers with shared bind mounts, preloaded images and ports on the runtime's localhost", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    id = `engine-${Date.now().toString(36)}`;
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [],
    engine: { preload: [small, layered] },
  };
  const project = projectFor(`engine-project-${id}`, definition, {
    allowContainerEngine: true,
  });
  try {
    assert.equal((await command("docker", ["pull", "-q", small])).code, 0);
    // A later layer deletes a file and replaces a directory: the template
    // copy must keep overlay whiteouts and opaque-directory attributes.
    const built = await command("docker", ["build", "-q", "-t", layered, "-"], {
      input: `FROM ${small}\nRUN mkdir /replaced && echo old > /replaced/old && echo gone > /gone\nRUN rm /gone && rm -r /replaced && mkdir /replaced && echo new > /replaced/new\n`,
    });
    assert.equal(built.code, 0, built.stderr);
    const f = fixture(id, definition, project);
    await r.prepare(f.session, f.environment, project);
    // The image came from the host engine; the session engine has no network pull.
    await exec(r, id, `docker image inspect ${small} > /dev/null`);
    assert.equal(r.templates().length, 1);
    assert.equal(
      await exec(
        r,
        id,
        `docker run --rm ${layered} sh -c 'test ! -e /gone && ls /replaced'`,
      ),
      "new",
    );
    const dnsPid = await exec(r, id, "cat /session-logs/engine-dns.pid");
    const parentResolver = await exec(r, id, "cat /etc/resolv.conf");
    await r.startEngine(id, definition, false);
    assert.equal(await exec(r, id, "cat /session-logs/engine-dns.pid"), dnsPid);
    assert.equal(await exec(r, id, "cat /etc/resolv.conf"), parentResolver);
    const runtimeAddress = await r.docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${r.name(id, "network")}").IPAddress}}`,
      r.name(id),
    ]);
    // The real outer Docker loopback resolver remains usable through the relay.
    assert.ok(
      (await exec(r, id, `docker run --rm ${small} nslookup app`)).includes(
        runtimeAddress,
      ),
    );
    await parentDnsFixture(r, id);
    const lookup = (network = "bridge") =>
      exec(
        r,
        id,
        `docker run --rm --network ${network} ${small} nslookup fixture.workbench.test`,
      );
    assert.match(await lookup(), /203\.0\.113\.11/);
    await exec(r, id, "docker network create dns-check");
    assert.match(await lookup("dns-check"), /203\.0\.113\.11/);
    const dnsAddress = await r.docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${r.name(id, "network")}").IPAddress}}`,
      r.name(id),
    ]);
    const query = Buffer.from(
      "123401000001000000000000076669787475726509776f726b62656e636804746573740000010001",
      "hex",
    );
    const prefix = Buffer.alloc(2);
    prefix.writeUInt16BE(query.length);
    const wire = Array.from(
      Buffer.concat([prefix, query]),
      (byte) => `\\${byte.toString(8).padStart(3, "0")}`,
    ).join("");
    const tcp = await exec(
      r,
      id,
      `docker run --rm ${small} sh -c 'printf "${wire}" | nc -w 2 ${dnsAddress} 53 | od -An -tx1'`,
    );
    assert.match(tcp.replace(/\s+/g, " "), /cb 00 71 0b/);
    assert.equal(
      await exec(
        r,
        id,
        `mkdir -p /engine/shared && echo from-runtime > /engine/shared/file && docker run --rm -v /engine/shared:/shared ${small} cat /shared/file`,
      ),
      "from-runtime",
    );
    // Bind mounts of the session checkout resolve to the same files.
    await exec(r, id, "echo from-repo > /repo/engine-check.txt");
    assert.equal(
      await exec(
        r,
        id,
        `docker run --rm -v /repo:/app ${small} cat /app/engine-check.txt`,
      ),
      "from-repo",
    );
    await exec(
      r,
      id,
      `docker run -d --name web -p 127.0.0.1:18080:8080 ${small} sh -c "while true; do printf 'HTTP/1.0 200 OK\\r\\n\\r\\npublished' | nc -l -p 8080; done"`,
    );
    let body = "";
    for (let i = 0; i < 20 && body !== "published"; i++) {
      body = (
        await r.exec(id, "curl -s -m 2 http://127.0.0.1:18080/")
      ).output.trim();
      if (body !== "published")
        await new Promise((done) => setTimeout(done, 500));
    }
    assert.equal(body, "published");
    // Sleep gives the engine's storage back; waking starts from the template
    // with the preloaded images, and earlier engine contents are gone.
    await r.sleep(id);
    assert.equal(
      (
        await command("docker", [
          "volume",
          "inspect",
          r.name(id, "engine-data"),
        ])
      ).code,
      1,
    );
    await r.prepare(f.session, f.environment, project);
    await exec(r, id, `docker image inspect ${small} > /dev/null`);
    assert.notEqual(
      (await r.exec(id, "docker network inspect dns-check")).code,
      0,
    );
    await parentDnsFixture(r, id);
    assert.match(await lookup(), /203\.0\.113\.11/);
  } finally {
    await cleanup(
      r,
      [id],
      [...cacheVolumes(project.id), ...r.templates().map((t) => t.volume)],
    );
    await command("docker", ["rmi", layered]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-merge tests cut short end with their container, whatever they started, and the environment comes back", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-pre-merge-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    id = `pre-merge-${Date.now().toString(36)}`;
  // A service of its own: another session, no inherited environment. The
  // container's process list shows whether it is there.
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    setup: "echo x >> /repo/.cache/setups",
    start: "exec python3 -m http.server 5173 --bind 0.0.0.0",
    previewAlwaysOn: true,
    test: "",
    testBeforeMerge: "env -i setsid sleep 7777 & sleep 8888",
    volumes: [{ name: "home", mount: "/data" }],
  };
  const project = projectFor(`pre-merge-project-${id}`, definition);
  const sleepers = async () =>
    (
      await r.docker(["top", r.name(id), "-eo", "pid,args"]).catch(() => "")
    ).match(/^\s*\d+\s+sleep (7777|8888)$/gm)?.length ?? 0;
  try {
    await r.initialize(id);
    mkdirSync(resolve(r.repo(id), ".cache"));
    const f = fixture(id, definition, project);
    const first = await r.prepare(f.session, f.environment, project);
    await exec(r, id, "echo kept > /data/file");
    const begin = (signal?: AbortSignal) =>
      r.validate(id, { run: "testBeforeMerge", signal }).then(
        (run) => run.status,
        (error) => String(error),
      );
    const back = async (runtime: Runtime) => {
      const woken = await runtime.prepare(f.session, f.environment, project);
      assert.equal(await sleepers(), 0);
      assert.equal((await fetch(woken.services[0].target)).status, 200);
      assert.deepEqual(woken.publicPorts, first.publicPorts);
      assert.equal(await exec(runtime, id, "cat /data/file"), "kept");
      assert.equal(await exec(runtime, id, "cat /repo/.cache/setups"), "x");
    };

    const stop = new AbortController();
    const stopped = begin(stop.signal);
    while ((await sleepers()) < 2) await delay(100);
    stop.abort();
    assert.match(await stopped, /were stopped/);
    assert.equal(r.state(id)?.status, "sleeping");
    assert.equal(await r.alive(id), false);
    await back(r);

    // A worker that is gone: another one finds the tests still running.
    const orphaned = begin();
    while ((await sleepers()) < 2) await delay(100);
    const next = new Runtime(r.config, r.run);
    await assert.rejects(next.exec(id, "true"), /may still run/);
    await back(next);
    assert.match(await orphaned, /without a result/);
    assert.equal(next.state(id)?.status, "ready");

    // One that ends by itself while its container lives leaves the same child:
    // killed as when out of memory, or failed. Only a pass keeps it.
    for (const [then, status] of [
      ["kill -9 $$", "killed"],
      ["exit 3", "failed"],
      ["exit 0", "passed"],
    ]) {
      const testBeforeMerge = `env -i setsid sleep 7777 >/dev/null 2>&1 & ${then}`;
      f.environment.definition = { ...definition, testBeforeMerge };
      await next.configure(id, f.environment.definition);
      await next.prepare(f.session, f.environment, project);
      const run = await next.validate(id, { run: "testBeforeMerge" });
      assert.equal(run.status, status);
      assert.equal(next.testsMayRun(id), false);
      const passed = status === "passed";
      assert.equal(await next.alive(id), passed);
      assert.equal(await sleepers(), passed ? 1 : 0);
      if (!passed) await back(next);
    }
  } finally {
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("agents can use a prepared runtime before its delayed preview opens, and new sessions reuse setup", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-startup-container-"));
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [5173],
    setup: "mkdir -p node_modules && printf installed > node_modules/installed",
    setupCache: { inputs: ["lock.txt"], directories: ["node_modules"] },
    refresh: "false",
    refreshOnPrepare: false,
    previewAlwaysOn: true,
    start: `python3 -u -c 'import time; from http.server import HTTPServer,SimpleHTTPRequestHandler; time.sleep(2); HTTPServer(("0.0.0.0",5173),SimpleHTTPRequestHandler).serve_forever()'`,
  };
  const project = projectFor(`startup-project-${Date.now()}`, definition);
  const r = new Runtime({ root, repositoryRoot: root, image });
  const ids = [`startup-one-${Date.now()}`, `startup-two-${Date.now()}`];
  try {
    for (const id of ids) {
      await r.initialize(id);
      writeFileSync(resolve(r.repo(id), "lock.txt"), "same-input");
    }
    const one = fixture(ids[0], definition, project);
    const prepared = await r.prepareChecked(one, undefined, undefined, {
      deferPreview: true,
    });
    assert.equal(prepared.error, undefined);
    assert.equal(prepared.state.status, "ready");
    assert.equal(prepared.state.preview?.status, "starting");
    assert.equal(
      await exec(r, ids[0], "cat node_modules/installed"),
      "installed",
    );
    const opened = await r.waitForPreview(ids[0]);
    assert.equal(opened.preview?.status, "ready");
    assert.ok(opened.startup!.previewMs! >= opened.startup!.workspaceMs!);
    const second = await r.prepareChecked(
      fixture(ids[1], definition, project),
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(second.error, undefined);
    assert.equal(
      await exec(r, ids[1], "cat node_modules/installed"),
      "installed",
    );
    assert.match(
      (await r.logs(ids[1])).find((entry) => entry.name === "setup.log")!
        .content,
      /Restored installed dependencies/,
    );
    assert.equal((await r.waitForPreview(ids[1])).preview?.status, "ready");
  } finally {
    await r.stopPreviewChecks();
    await cleanup(r, ids, cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});

test("a preview starts on request, ends with everything it started, and starts again on the same address", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-on-demand-"));
  // Like a launcher, the command puts its server in a group of its own, and
  // the server ignores a polite stop.
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [4173],
    volumes: [{ name: "home", mount: "/data" }],
    start: `echo started >> /data/starts; setsid python3 -u -c 'import signal; from http.server import HTTPServer,SimpleHTTPRequestHandler; signal.signal(signal.SIGTERM,signal.SIG_IGN); HTTPServer(("0.0.0.0",4173),SimpleHTTPRequestHandler).serve_forever()' & sleep infinity`,
  };
  const id = `on-demand-${Date.now().toString(36)}`;
  const project = projectFor(`on-demand-project-${id}`, definition);
  const r = new Runtime({
    root,
    repositoryRoot: root,
    image,
    previewPorts: [43200, 43299],
  });
  const running = async (command: string) =>
    Number(
      await exec(
        r,
        id,
        `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline; echo; done 2>/dev/null | grep -c '^${command}' || true`,
      ),
    );
  const servers = () => running("python3 -u -c import signal");
  const container = () =>
    r.docker([
      "inspect",
      "--format",
      "{{.Id}} {{.State.StartedAt}}",
      r.name(id),
    ]);
  try {
    const f = fixture(id, definition, project);
    const { state, error } = await r.prepareChecked(f);
    assert.equal(error, undefined);
    assert.equal(state.preview?.status, "stopped");
    const before = await container();
    const { target } = state.services[0];
    const refused = () => assert.rejects(fetch(target));
    await refused();
    // A process beside the preview is none of its business.
    await r.docker(["exec", "-d", r.name(id), "sleep", "987654"]);
    for (let round = 0; round < 2; round++) {
      await Promise.all([r.openPreview(id), r.waitForPreview(id)]);
      assert.equal((await fetch(target)).status, 200);
      assert.equal(await servers(), 1);
      await r.stopUnusedPreview(id, async () => true);
      assert.equal(r.state(id)?.preview?.status, "stopped");
      assert.equal(await servers(), 0);
      await refused();
    }
    // A turn's check leaves it stopped, a delivery's opens it, and either
    // starts one again that ended by itself.
    await r.checkPreview(id, { start: false });
    await refused();
    assert.equal(await r.provePreview(id), undefined);
    assert.equal((await fetch(target)).status, 200);
    // One that already runs is started anew.
    assert.equal(await r.provePreview(id), undefined);
    assert.equal(await servers(), 1);
    await exec(
      r,
      id,
      `python3 -c 'import os,signal
for n in filter(str.isdigit,os.listdir("/proc")):
 try: marked=b"WORKBENCH_PREVIEW=1" in open("/proc/"+n+"/environ","rb").read().split(bytes(1))
 except OSError: continue
 if marked: os.kill(int(n),signal.SIGKILL)'`,
    );
    await refused();
    await r.checkPreview(id, { start: false });
    assert.equal((await fetch(target)).status, 200);
    await r.stopUnusedPreview(id, async () => true);
    assert.equal(await container(), before);
    assert.deepEqual(r.state(id)?.services, state.services);
    assert.deepEqual(r.state(id)?.publicPorts, state.publicPorts);
    assert.equal(
      await exec(r, id, "cat /data/starts"),
      Array(5).fill("started").join("\n"),
    );
    assert.equal(await running("sleep 987654"), 1);
  } finally {
    await r.stopPreviewChecks();
    await cleanup(r, [id], cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});

test("a preview whose port the start command's own processes don't hold runs on whole, and still restarts", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-foreign-port-"));
  // Like `docker compose up -d`: what serves has no tie to the command left.
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [4173],
    volumes: [{ name: "home", mount: "/data" }],
    start: `echo started >> /data/starts; sh -c 'env -i PATH="$PATH" setsid python3 -m http.server 4173 --bind 0.0.0.0 &'; sleep 765432`,
  };
  const id = `foreign-port-${Date.now().toString(36)}`;
  const project = projectFor(`foreign-port-project-${id}`, definition);
  const r = new Runtime({
    root,
    repositoryRoot: root,
    image,
    previewPorts: [43400, 43499],
  });
  try {
    await r.prepareChecked(fixture(id, definition, project));
    const { services } = await r.waitForPreview(id);
    await r.stopUnusedPreview(id, () => assert.fail("asked to stop"));
    assert.equal(r.state(id)?.preview?.status, "ready");
    assert.equal((await fetch(services[0].target)).status, 200);
    // The command itself was not ended either.
    await exec(
      r,
      id,
      `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline; echo; done 2>/dev/null | grep -q '^sleep 765432'`,
    );
    r.save(id, {
      ...r.state(id)!,
      preview: { ...r.state(id)!.preview!, status: "failed" },
    });
    assert.equal((await r.waitForPreview(id)).preview?.status, "ready");
    assert.equal(await exec(r, id, "cat /data/starts"), "started\nstarted");
  } finally {
    await r.stopPreviewChecks();
    await cleanup(r, [id], cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});

test("a build left by a stopped worker ends before the next one starts", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-left-build-"));
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [4173],
    volumes: [{ name: "home", mount: "/data" }],
    setup: "true",
    // The build told to hang puts its work in a group of its own.
    refresh:
      "echo built >> /data/builds; if rm /data/hang 2>/dev/null; then setsid sleep 876543 & wait; fi",
    start: "exec python3 -m http.server 4173 --bind 0.0.0.0",
  };
  const id = `left-build-${Date.now().toString(36)}`;
  const project = projectFor(`left-build-project-${id}`, definition);
  const make = () =>
    new Runtime({
      root,
      repositoryRoot: root,
      image,
      previewPorts: [43300, 43399],
    });
  const r = make(),
    next = make();
  const hanging = async () =>
    Number(
      await exec(
        next,
        id,
        `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline; echo; done 2>/dev/null | grep -c '^sleep 876543' || true`,
      ),
    );
  try {
    assert.equal(
      (await r.prepareChecked(fixture(id, definition, project))).error,
      undefined,
    );
    await exec(r, id, "touch /data/hang");
    writeFileSync(resolve(r.repo(id), "edit.txt"), "new");
    await r.openPreview(id);
    for (let i = 0; i < 100 && !(await hanging()); i++) await delay(100);
    assert.equal(await hanging(), 1);
    await r.stopPreviewChecks();
    assert.equal((await next.waitForPreview(id)).preview?.status, "ready");
    assert.equal(await hanging(), 0);
    assert.equal(await exec(next, id, "wc -l < /data/builds"), "3");
    // So does one left behind when the next worker prepares again first,
    // because dependency files changed.
    await exec(r, id, "touch /data/hang");
    await next.stopUnusedPreview(id, async () => true);
    writeFileSync(resolve(r.repo(id), "edit.txt"), "newer");
    await r.openPreview(id);
    for (let i = 0; i < 100 && !(await hanging()); i++) await delay(100);
    assert.equal(await hanging(), 1);
    await r.stopPreviewChecks();
    writeFileSync(resolve(r.directory(id), "setup.stale"), "");
    const again = await next.prepareChecked(fixture(id, definition, project));
    assert.equal(again.error, undefined);
    assert.equal(await hanging(), 0);
    assert.equal(await exec(next, id, "wc -l < /data/builds"), "5");
  } finally {
    await next.stopPreviewChecks();
    await cleanup(next, [id], cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed preview port stops sibling probes in the installed runtime", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-preview-cancel-"));
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [5173, 5174],
    start: `python3 -u -c 'from http.server import HTTPServer,SimpleHTTPRequestHandler; HTTPServer(("127.0.0.1",5173),SimpleHTTPRequestHandler).serve_forever()'`,
  };
  const id = `preview-cancel-${Date.now()}`;
  const project = projectFor(`cancel-project-${id}`, definition);
  let siblingProbes = 0;
  const r = new Runtime(
    { root, repositoryRoot: root, image },
    async (cmd, args, options) => {
      if (cmd === "docker" && args[0] === "exec" && args.at(-1) === "5174")
        siblingProbes++;
      return command(cmd, args, options);
    },
  );
  try {
    const prepared = await r.prepareChecked(
      fixture(id, definition, project),
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(prepared.error, undefined);
    await assert.rejects(
      r.waitForPreview(id),
      /Preview port 5173 listens only on loopback/,
    );
    assert.equal(r.state(id)?.status, "ready");
    assert.equal(r.state(id)?.preview?.status, "failed");
    await r.stopPreviewChecks();
    const stopped = siblingProbes;
    await new Promise((done) => setTimeout(done, 1100));
    assert.equal(siblingProbes, stopped);
  } finally {
    await r.stopPreviewChecks();
    await cleanup(r, [id], cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});

test("a delivery's preview check tells the application's failure from a stopped container, and a stop ends its build", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-prove-preview-"));
  // The build and the application do what the session's files say.
  const definition: EnvironmentDefinition = {
    ...defaultDefinition(),
    image,
    ports: [4173],
    refresh: "sh ./build",
    start: "sh ./serve",
  };
  const id = `prove-${Date.now().toString(36)}`;
  const project = projectFor(`prove-project-${id}`, definition);
  const r = new Runtime({
    root,
    repositoryRoot: root,
    image,
    previewPorts: [43500, 43599],
  });
  const put = (name: string, content: string) =>
    exec(r, id, `printf '%s\\n' '${content}' > ${name}`);
  const f = fixture(id, definition, project);
  const serve = "exec python3 -m http.server 4173 --bind 0.0.0.0";
  try {
    // Without its files the first build fails; the container stays.
    await r.prepareChecked(f);
    await put("build", "true");
    await put("serve", serve);
    assert.equal((await r.prepareChecked(f)).error, undefined);
    assert.equal(await r.provePreview(id), undefined);
    const { target } = r.state(id)!.services[0];
    assert.equal((await fetch(target)).status, 200);
    // The server that still answers was started before this change.
    await put("serve", "echo broken entry; exit 1");
    assert.match((await r.provePreview(id))!, /exited before[\s\S]*broken/);
    await put("serve", serve);
    await put("build", "echo syntax error; exit 2");
    assert.match((await r.provePreview(id))!, /rebuild failed[\s\S]*syntax/);
    // A container that goes away during the build says nothing of the code.
    await put("build", "touch /tmp/building; sleep 300");
    const building = async () => {
      while ((await exec(r, id, "ls /tmp")).includes("building") === false)
        await new Promise((done) => setTimeout(done, 100));
    };
    const lost = assert.rejects(r.provePreview(id), /rebuild failed/);
    await building();
    await r.docker(["kill", r.name(id)]);
    await lost;
    assert.equal(r.state(id)?.status, "sleeping");
    // Waking builds too, so it first needs a build that ends.
    writeFileSync(resolve(r.repo(id), "build"), "true\n");
    assert.equal((await r.prepareChecked(f)).error, undefined);
    await exec(r, id, "rm -f /tmp/building");
    await put("build", "touch /tmp/building; sleep 300");
    const stop = new AbortController();
    const stopped = assert.rejects(r.provePreview(id, stop.signal));
    await building();
    const since = Date.now();
    stop.abort();
    await stopped;
    assert.ok(Date.now() - since < 60_000);
    assert.equal(r.state(id)?.status, "ready");
    assert.equal(r.state(id)?.preview?.status, "stopped");
    assert.equal(
      await exec(
        r,
        id,
        "cat /proc/[0-9]*/cmdline | tr -d '\\0' | grep -c 'sleep30[0]' || true",
      ),
      "0",
    );
    // A visitor's build that never ends doesn't keep a delivery either.
    await exec(r, id, "rm -f /tmp/building");
    await r.openPreview(id);
    await building();
    const again = new AbortController();
    const waiting = r.validate(id, {
      run: "testBeforeMerge",
      signal: again.signal,
    });
    again.abort();
    assert.equal((await waiting).status, "skipped");
    assert.equal(r.state(id)?.status, "ready");
    assert.equal(r.state(id)?.preview?.status, "stopped");
  } finally {
    await r.stopPreviewChecks();
    await cleanup(r, [id], cacheVolumes(project.id));
    rmSync(root, { recursive: true, force: true });
  }
});
