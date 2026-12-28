import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  drainChild,
  killChild,
  serviceStopGraceMs,
  stopChild,
  waitExit,
  workerShutdownDeadlineMs,
} from "../server/child-process.ts";
import { Runtime } from "../server/runtime.ts";
import { writeFakeDocker } from "./fake-docker.ts";
import { until as poll } from "./fixtures.ts";
import { freeLauncherPort } from "./launcher-fixture.ts";
import { defaultDefinition } from "../shared/types.ts";

async function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Shutdown test deadline exceeded")),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}
/** Stopping is quick, so these waits are short and check often. */
const until = (check: () => boolean, ms = 5000) =>
  poll("a shutdown step", check, ms, 20);
/**
 * Waits for what a new worker does first. Several start side by side, which
 * takes a slow CI machine many seconds and says nothing about how they stop.
 */
const started = (check: () => boolean) => until(check, 60_000);
function child(source: string) {
  return spawn(process.execPath, ["-e", source], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
}
async function ready(c: ChildProcess) {
  await within(new Promise<void>((done) => c.once("message", () => done())));
}
async function reap(c: ChildProcess) {
  killChild(c, "SIGKILL");
  await within(waitExit(c));
}

type Handler = (path: string, body: any) => unknown | Promise<unknown>;
async function worker(
  handler: Handler,
  stallDocker = false,
  env: NodeJS.ProcessEnv = {},
) {
  // /tmp may be noexec where tests run. Only this fixture executable uses the
  // ignored checkout-local directory; all worker state is disposable here.
  const local = resolve(".local");
  mkdirSync(local, { recursive: true });
  const root = mkdtempSync(resolve(local, "shutdown-test-"));
  const script = `import fs from 'node:fs'; import path from 'node:path';
const root=process.env.SHUTDOWN_FIXTURE_ROOT, args=process.argv.slice(2);
if(args[0]==='ps') { console.log('left-agent'); process.exit(0); }
if(args.some(arg=>arg.includes('account/rateLimits/read'))) {
 console.log(JSON.stringify({rateLimits:{primary:{usedPercent:0,windowDurationMins:300}}}));
} else if(args[0]==='system' && ${stallDocker}) {
 fs.writeFileSync(path.join(root,'stalled'),String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);
} else if(args.includes('workbench.role=agent')) {
 const mount=args.find(a=>a.startsWith('type=bind,src=') && a.endsWith('dst=/repo'));
 fs.writeFileSync(path.join(mount.slice(14,-10),'saved.txt'),'saved edit\\n');
 fs.writeFileSync(path.join(root,'agent'),String(process.pid));
 console.log(JSON.stringify({type:'thread.started',thread_id:'native-fixture'}));
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Saved edit.'}}));
 process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),100)); setInterval(()=>{},1000);
} else if(args[0]==='stop') {
 fs.writeFileSync(path.join(root,'interrupted'),'yes');
 if(fs.existsSync(path.join(root,'agent'))) {try{process.kill(Number(fs.readFileSync(path.join(root,'agent'))),'SIGTERM')}catch{}}
}
`;
  writeFakeDocker(root, script, [
    "*account/rateLimits/read*",
    "system",
    "workbench.role=agent",
    "stop",
    // An earlier turn's agent still runs in the session of this name.
    "label=workbench.session=running",
  ]);
  writeFileSync(
    resolve(root, "fixture-auth.json"),
    JSON.stringify({
      tokens: { access_token: "fixture-only", account_id: "fixture" },
    }),
  );
  const requests: { path: string; body: any }[] = [];
  const api = createServer(async (req, res) => {
    let data = "";
    for await (const b of req) data += b;
    const path = req.url!.replace("/api/worker", ""),
      body = JSON.parse(data || "{}");
    requests.push({ path, body });
    try {
      const value = await handler(path, body);
      res.setHeader("Content-Type", "application/json");
      if (!api.listening) res.setHeader("Connection", "close");
      res.end(
        JSON.stringify(
          value === undefined
            ? ["/environments", "/deliveries", "/titles"].includes(path)
              ? []
              : path === "/claim"
                ? null
                : {}
            : value,
        ),
      );
    } catch {
      res.statusCode = 500;
      res.end('{"error":"fixture failure"}');
    }
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  const port = (api.address() as { port: number }).port;
  const c = spawn(process.execPath, ["server/worker.ts"], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: root + ":" + process.env.PATH,
      WORKER_TOKEN: "fixture",
      WORKSPACE_URL: `http://127.0.0.1:${port}`,
      WORKER_PORT: "0",
      EXECUTION_DIR: resolve(root, "runtime"),
      CODEX_AUTH_FILE: resolve(root, "fixture-auth.json"),
      SHUTDOWN_FIXTURE_ROOT: root,
      ...env,
    },
  });
  let output = "";
  c.stdout!.on("data", (b) => (output += b));
  c.stderr!.on("data", (b) => (output += b));
  return {
    c,
    root,
    requests,
    output: () => output,
    /** The application ends: requests under way are answered, later ones refused. */
    endApplication: () => void api.close(),
    startApplication: () =>
      new Promise<void>((done) => api.listen(port, "127.0.0.1", done)),
    close: async () => {
      await reap(c);
      api.closeAllConnections();
      await new Promise<void>((done) => api.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// Every case runs its own processes, fixture files and ports, and mostly waits
// on them, so the cases run side by side.
describe("stopping services", { concurrency: true }, () => {
  test("stop waits for saved work; repeated signals cannot bypass it", async () => {
    const c = child(
      `process.on('SIGTERM',()=>{}); process.on('message',()=>setTimeout(()=>process.exit(0),100)); process.send('ready');`,
    );
    try {
      await ready(c);
      const stopped = stopChild(c, { graceMs: 2000 });
      if (process.platform !== "win32") c.kill("SIGTERM");
      assert.equal(await within(stopped), false);
      assert.equal(c.exitCode, 0);
      assert.equal(await stopChild(c), false);
    } finally {
      await reap(c);
    }
  });

  test(
    "stop forcibly bounds a child that ignores IPC and SIGTERM and reaps its descendants",
    { skip: process.platform === "win32" },
    async () => {
      const c = child(
        `const {spawn}=require('node:child_process'); const d=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"]); process.on('message',()=>{}); process.on('SIGTERM',()=>{}); process.send(d.pid);`,
      );
      let descendant = 0,
        forced = 0;
      c.once("message", (pid) => (descendant = Number(pid)));
      try {
        await ready(c);
        assert.equal(
          await within(stopChild(c, { graceMs: 100, onForce: () => forced++ })),
          true,
        );
        assert.equal(forced, 1);
        assert.equal(c.signalCode, "SIGKILL");
        // close requires the inherited stdout/stderr pipes to be released too.
        await until(() => c.stdout!.destroyed && c.stderr!.destroyed);
        assert.ok(descendant > 0);
      } finally {
        await reap(c);
      }
    },
  );

  test("exit listeners precede synchronous exit/error requests, and drain remains graceful", async () => {
    // EventEmitter fixtures exercise events delivered during send(), without timing luck.
    const { EventEmitter } = await import("node:events");
    for (const event of ["exit", "error"] as const) {
      const events = new EventEmitter();
      const c = Object.assign(events, {
        exitCode: null as number | null,
        signalCode: null,
        connected: true,
        send() {
          if (event === "exit") this.exitCode = 0;
          events.emit(event, event === "error" ? new Error("spawn failed") : 0);
        },
        kill() {
          return false;
        },
      }) as unknown as ChildProcess;
      assert.equal(await within(stopChild(c, { graceMs: 100 })), false);
      assert.equal(c.listenerCount("exit"), 0);
      assert.equal(c.listenerCount("error"), 0);
    }
    const c = child(
      `process.on('message',m=>{if(m==='drain') setTimeout(()=>process.exit(0),80)}); process.send('ready');`,
    );
    try {
      await ready(c);
      await within(drainChild(c));
      assert.equal(c.exitCode, 0);
    } finally {
      await reap(c);
    }
  });

  test(
    "an environment never sleeps on what was listed before a preview took time to stop",
    { skip: process.platform === "win32" },
    async () => {
      const definition = { ...defaultDefinition(), idleMinutes: 1 };
      const preview = { status: "ready", attempt: "a" };
      const ids = ["first", "second"];
      let listed = false,
        idle = 0,
        asked = 0;
      const w = await worker(async (path) => {
        if (path === "/environments") {
          if (listed) return [];
          listed = true;
          // Both reach their idle time while the first preview stops.
          idle = Date.now() + 2000;
          return ids.map((id) => {
            const directory = resolve(w.root, "runtime", "sessions", id);
            mkdirSync(directory, { recursive: true });
            const environment = {
              status: "ready",
              definition,
              generation: 0,
              services: [],
              preview,
            };
            writeFileSync(
              resolve(directory, "runtime.json"),
              JSON.stringify(environment),
            );
            return {
              session: { id, writer: null, status: "idle" },
              project: {},
              environment: {
                ...environment,
                lastUsedAt: new Date(idle - 60_000).toISOString(),
              },
            };
          });
        }
        if (path.endsWith("/preview-stop")) {
          // Meanwhile a turn is claimed for the second, so it may not stop.
          await delay(Math.max(0, idle + 200 - Date.now()));
          return { stop: ++asked === 1 };
        }
        return undefined;
      });
      try {
        await started(() => asked === 2);
        await delay(500);
        assert.deepEqual(
          w.requests.map((r) => r.path).filter((p) => p.endsWith("/sleep")),
          [],
          w.output(),
        );
        assert.equal(existsSync(resolve(w.root, "interrupted")), false);
        const status = (id: string) =>
          JSON.parse(
            readFileSync(
              resolve(w.root, "runtime", "sessions", id, "runtime.json"),
              "utf8",
            ),
          ).preview.status;
        assert.deepEqual(ids.map(status), ["stopped", "ready"]);
      } finally {
        await w.close();
      }
    },
  );

  test(
    "idle worker and a blocked session need no active turn to stop cleanly",
    { skip: process.platform === "win32" },
    async () => {
      const w = await worker((path) =>
        path === "/environments"
          ? [
              {
                session: { id: "blocked", writer: null, status: "blocked" },
                project: {},
                environment: {
                  status: "new",
                  definition: defaultDefinition(),
                  lastUsedAt: new Date().toISOString(),
                },
              },
            ]
          : undefined,
      );
      try {
        await started(() => w.requests.some((r) => r.path === "/claim"));
        assert.equal(await within(stopChild(w.c, { graceMs: 3000 })), false);
        assert.equal(w.c.exitCode, 0, w.output());
        assert.equal(
          w.requests.filter(
            (r) => r.path === "/status" && r.body.status === "stopping",
          ).length,
          1,
        );
      } finally {
        await w.close();
      }
    },
  );

  test(
    "file retention goes by the session's state now, and waits for an agent that still runs",
    { skip: process.platform === "win32" },
    async () => {
      const ids = ["running", "archived", "restored"];
      const w = await worker((path) => {
        if (path === "/environments")
          return ids.map((id) => {
            const tmp = resolve(w.root, "runtime", "sessions", id, "agent-tmp");
            if (!existsSync(resolve(tmp, "../listed"))) {
              mkdirSync(tmp, { recursive: true });
              writeFileSync(resolve(tmp, "file"), "x");
              writeFileSync(resolve(tmp, "../listed"), "");
            }
            return {
              session: { id, writer: null, status: "idle", archivedAt: "then" },
              project: {},
              environment: {
                status: "sleeping",
                definition: defaultDefinition(),
                lastUsedAt: new Date().toISOString(),
              },
            };
          });
        if (path.endsWith("/retention"))
          return {
            archived: !path.includes("/restored/"),
            executions: [],
            conversations: [],
          };
        return undefined;
      });
      try {
        const file = (id: string) =>
          existsSync(
            resolve(w.root, "runtime", "sessions", id, "agent-tmp/file"),
          );
        await started(() =>
          w.requests.some((r) => r.path.endsWith("/restored/retention")),
        );
        await started(() => !file("archived"));
        await delay(300);
        assert.equal(file("restored"), true, w.output());
        assert.equal(file("running"), true, w.output());
      } finally {
        await w.close();
      }
    },
  );

  test(
    "a claim returned during shutdown is paused without preparing or launching it",
    { skip: process.platform === "win32" },
    async () => {
      let release!: (value: unknown) => void;
      const claim = new Promise((done) => (release = done));
      const w = await worker((path) => (path === "/claim" ? claim : undefined));
      try {
        await started(() => w.requests.some((r) => r.path === "/claim"));
        const stopped = stopChild(w.c, { graceMs: 3000 });
        await until(() => w.requests.some((r) => r.body.status === "stopping"));
        release({
          kind: "turn",
          job: { execution: { id: "late-claim", leaseToken: "fixture-lease" } },
        });
        assert.equal(await within(stopped), false);
        assert.equal(w.c.exitCode, 0, w.output());
        const completed = w.requests.find(
          (r) => r.path === "/executions/late-claim/complete",
        )!;
        assert.equal(completed.body.status, "paused");
        assert.equal(completed.body.leaseToken, "fixture-lease");
        assert.equal(
          existsSync(resolve(w.root, "runtime/sessions/late-claim")),
          false,
        );
      } finally {
        release(null);
        await w.close();
      }
    },
  );

  test(
    "stalled idle maintenance is forcibly bounded without deleting durable session state",
    { skip: process.platform === "win32" },
    async () => {
      const w = await worker(() => undefined, true);
      try {
        mkdirSync(resolve(w.root, "runtime"), { recursive: true });
        const saved = resolve(w.root, "runtime/saved-state.json");
        writeFileSync(saved, '{"checkpoint":"retained"}');
        await started(() => existsSync(resolve(w.root, "stalled")));
        assert.equal(await within(stopChild(w.c, { graceMs: 300 })), true);
        assert.equal(readFileSync(saved, "utf8"), '{"checkpoint":"retained"}');
        await until(() => w.c.stdout!.destroyed && w.c.stderr!.destroyed);
      } finally {
        await w.close();
      }
    },
  );

  test(
    "active turn saves its edit and native continuation before recording paused completion",
    { skip: process.platform === "win32" },
    async () => {
      const definition = {
        ...defaultDefinition(),
        setup: "",
        start: "",
        test: "",
        ports: [],
      };
      const job = {
        execution: {
          id: "active-execution",
          kind: "turn",
          harness: "codex",
          model: "fixture",
          effort: "low",
          editable: true,
          leaseToken: "fixture-lease",
          createdAt: new Date().toISOString(),
          attempt: 1,
        },
        session: {
          id: "active-session",
          title: "Fixture",
          readOnly: false,
          writer: "agent",
          contextDocumentIds: [],
        },
        environment: { definition, branch: "workbench/active-session" },
        project: {
          id: "fixture-project",
          name: "Fixture",
          documents: [],
          instructions: "",
          sources: [],
          definition,
        },
        artifacts: [],
        messages: [],
      };
      let claimed = false;
      const w = await worker((path, body) => {
        if (path === "/claim" && !claimed) {
          claimed = true;
          return { kind: "turn", job };
        }
        if (path.endsWith("/context"))
          return {
            diagnostics: {},
            session: job.session,
            environment: job.environment,
            project: job.project,
          };
        // The status endpoint cannot delay interruption of the active harness.
        if (path === "/status" && body.status === "stopping")
          return until(() => existsSync(resolve(w.root, "interrupted"))).then(
            () => ({}),
          );
      });
      try {
        await started(() => existsSync(resolve(w.root, "agent"))).catch(() => {
          throw new Error(
            w.output() +
              "\n" +
              w.requests
                .filter((r) => r.body.error)
                .map((r) => r.body.error)
                .join("\n"),
          );
        });
        const stopped = stopChild(w.c, { graceMs: 4000 });
        assert.equal(await within(stopped), false);
        assert.equal(w.c.exitCode, 0, w.output());
        const completed = w.requests.find(
          (r) => r.path === "/executions/active-execution/complete",
        )!;
        assert.equal(completed.body.status, "paused", w.output());
        const saved = w.requests.findIndex(
          (r) => r.body.turn?.native?.id === "native-fixture",
        );
        assert.ok(
          saved >= 0 && saved < w.requests.indexOf(completed),
          "the conversation is saved before the turn completes",
        );
        const runtime = new Runtime({
          root: resolve(w.root, "runtime"),
          repositoryRoot: w.root,
          image: "fixture",
        });
        assert.equal(
          readFileSync(
            resolve(runtime.repo(job.session.id), "saved.txt"),
            "utf8",
          ),
          "saved edit\n",
        );
        assert.equal(
          await runtime.git(job.session.id, [
            "show",
            `${completed.body.revision}:saved.txt`,
          ]),
          "saved edit",
        );
        assert.ok(
          w.requests.some(
            (r) => r.body.checkpoint?.revision === completed.body.revision,
          ),
        );
      } finally {
        await w.close();
      }
    },
  );

  test("the worker's shutdown deadline ends before the launcher forces it", () => {
    assert.ok(workerShutdownDeadlineMs < serviceStopGraceMs);
  });

  test(
    "the worker's own deadline reports the stalled phase and exits before the launcher deadline",
    { skip: process.platform === "win32" },
    async () => {
      // A shortened deadline; the defaults keep the same order (tested above).
      const w = await worker(() => undefined, true, {
        WORKER_SHUTDOWN_DEADLINE_MS: "1000",
      });
      try {
        await started(() => existsSync(resolve(w.root, "stalled")));
        assert.equal(
          await within(stopChild(w.c, { graceMs: 10_000 }), 15_000),
          false,
        );
        assert.equal(w.c.exitCode, 1);
        assert.match(
          w.output(),
          /shutdown timed out while finishing background work/,
        );
        await until(() => w.c.stdout!.destroyed && w.c.stderr!.destroyed);
      } finally {
        await w.close();
      }
    },
  );

  test(
    "Ctrl+C closes a disposable launcher and its application while retaining its database",
    { skip: process.platform === "win32" },
    async () => {
      const { loadLocal } = await import("../server/local.ts");
      mkdirSync(resolve(".local"), { recursive: true });
      const home = mkdtempSync(resolve(".local/shutdown-launcher-"));
      const port = await freeLauncherPort();
      const config = loadLocal(process.cwd(), {
        WORKBENCH_HOME: home,
        OPEN_BROWSER: "false",
      });
      // This test exercises launcher/process shutdown and retained SQLite state.
      // Real Docker/image readiness is covered by tests/containers/local.test.ts.
      const bin = resolve(home, "fixture-bin");
      mkdirSync(bin);
      const docker = resolve(bin, "docker");
      writeFileSync(
        docker,
        `#!${process.execPath}
const args=process.argv.slice(2);
if(args[0]==='info') console.log('fixture');
else if(args[0]==='image' && args.includes('{{json .Config.Labels}}')) console.log('{}');
`,
      );
      chmodSync(docker, 0o755);
      // The launcher runs `npm run build` when dist is missing or stale. A real
      // build would compete with the other tests, and shutdown needs no UI.
      const npm = resolve(bin, "npm");
      writeFileSync(npm, "#!/bin/sh\n");
      chmodSync(npm, 0o755);
      // Never print the generated profile or owner key.
      writeFileSync(
        config.envFile,
        readFileSync(config.envFile, "utf8").replace(
          "PORT=3080",
          `PORT=${port}`,
        ),
      );
      const c = spawn(process.execPath, ["scripts/local.ts", "start"], {
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: bin + ":" + process.env.PATH,
          HOME: home,
          WORKBENCH_HOME: home,
          OPEN_BROWSER: "false",
          AUTO_UPDATE: "false",
          HOST: "127.0.0.1",
        },
      });
      let output = "";
      c.stdout!.on("data", (b) => (output += b));
      c.stderr!.on("data", (b) => (output += b));
      try {
        // Wait for readiness rather than assuming a five-second boot, and stop
        // waiting as soon as the launcher exits with its reason.
        await until(
          () => output.includes("Press Ctrl+C to stop.") || c.exitCode !== null,
          60_000,
        ).catch(() => {
          throw new Error(output);
        });
        assert.ok(output.includes("Press Ctrl+C to stop."), output);
        c.kill("SIGINT");
        // Its worker may still be starting. Far below the worker's own deadline.
        await within(waitExit(c), 20_000);
        assert.equal(c.exitCode, 0, output);
        assert.match(
          output,
          /Stopping the worker before closing the workspace/,
        );
        assert.equal(
          existsSync(resolve(config.dataDir, "workbench.sqlite")),
          true,
        );
        await assert.rejects(
          fetch(`http://127.0.0.1:${port}/api/health`, {
            signal: AbortSignal.timeout(1000),
          }),
        );
      } finally {
        await reap(c);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});

// After the cases above, whose workers already start side by side, and one at
// a time: more at once would slow every start.
describe("stopping a worker whose application is gone", () => {
  for (const request of ["drain", "stop"] as const)
    test(
      `an idle worker whose application has ended exits promptly on ${request}`,
      { skip: process.platform === "win32" },
      async () => {
        const w = await worker(() => undefined);
        try {
          await started(() => w.requests.some((r) => r.path === "/claim"));
          w.endApplication();
          // Long enough that it is retrying a refused claim.
          await delay(1000);
          assert.equal(w.c.exitCode, null, w.output());
          w.c.send(request);
          // Its retries alone would last 15 seconds.
          await within(waitExit(w.c));
          assert.equal(w.c.exitCode, 0, w.output());
        } finally {
          await w.close();
        }
      },
    );

  test(
    "a stopping worker still reports a paused turn to an application that restarts",
    { skip: process.platform === "win32" },
    async () => {
      let release!: (value: unknown) => void;
      const claim = new Promise((done) => (release = done));
      const w = await worker((path) => (path === "/claim" ? claim : undefined));
      try {
        await started(() => w.requests.some((r) => r.path === "/claim"));
        const stopped = stopChild(w.c, { graceMs: 20_000 });
        await until(() => w.requests.some((r) => r.body.status === "stopping"));
        w.endApplication();
        release({
          kind: "turn",
          job: { execution: { id: "late-claim", leaseToken: "fixture-lease" } },
        });
        await delay(1200);
        assert.equal(w.c.exitCode, null, w.output());
        const complete = (r: { path: string }) =>
          r.path === "/executions/late-claim/complete";
        assert.equal(w.requests.some(complete), false);
        await w.startApplication();
        assert.equal(await within(stopped), false);
        assert.equal(w.c.exitCode, 0, w.output());
        assert.equal(w.requests.find(complete)!.body.status, "paused");
      } finally {
        release(null);
        await w.close();
      }
    },
  );
});
