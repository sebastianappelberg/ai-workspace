// The agent's /tmp is a folder of its session: it lasts across turns, belongs
// to no other session or review, and is cleaned only between turns.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import {
  measureAgentTmp,
  prepareAgentTmp,
  startAgentTmp,
} from "../server/agent-tmp.ts";
import {
  executionRetentionMs,
  releaseSessionFiles,
} from "../server/retention.ts";
import { projectTmpfs } from "../server/runtime.ts";
import { runHarness, type HarnessOptions } from "../server/turn-harness.ts";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { defaultDefinition } from "../shared/types.ts";
import { writeFakeDocker } from "./fake-docker.ts";
import { configured, model } from "./fixtures.ts";
import { turn as workerTurn } from "./turn-fixture.ts";

const posixOnly = { skip: process.platform === "win32" };

function sessionFolder(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), "agent-tmp-"));
  const directory = resolve(root, "sessions", "one");
  mkdirSync(directory, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name: string) => resolve(directory, name);
  return {
    root,
    directory,
    path,
    file(name: string, content = "x") {
      mkdirSync(dirname(path(name)), { recursive: true });
      writeFileSync(path(name), content);
    },
    exists: (name: string) => existsSync(path(name)),
    pass: (o: Partial<Parameters<typeof releaseSessionFiles>[0]> = {}) =>
      releaseSessionFiles({
        directory,
        archived: false,
        facts: { executions: [], conversations: [] },
        busy: () => false,
        pendingCredentials: () => false,
        ...o,
      }),
  };
}

const bytes = (...parts: (string | Buffer | number[])[]) =>
  Buffer.concat(parts.map((p) => Buffer.from(p as string)));

/** Leaves a socket file behind, as a killed process does. */
const staleSocket = (path: string) =>
  assert.throws(() =>
    execFileSync(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`,
    ]),
  );

test(
  "each run mounts its own session's /tmp, and a review an empty tmpfs",
  posixOnly,
  async (t) => {
    // The fixture executable lives in the checkout, since /tmp may be noexec.
    mkdirSync(resolve(".local"), { recursive: true });
    const root = mkdtempSync(resolve(".local", "agent-tmp-test-"));
    const path = process.env.PATH;
    process.env.PATH = `${root}:${path}`;
    t.after(() => {
      process.env.PATH = path;
      rmSync(root, { recursive: true, force: true });
    });
    // Each run records its arguments and what it found in /tmp, then adds a file.
    writeFakeDocker(
      root,
      `import fs from 'node:fs';
const args=process.argv.slice(2), log=${JSON.stringify(resolve(root, "runs.json"))};
const has=name=>fs.existsSync(${JSON.stringify(root)}+'/'+name);
if(args[0]==='stop') { fs.appendFileSync(${JSON.stringify(resolve(root, "stops"))},args.at(-1)+'\\n'); process.exit(has('unstoppable')?1:0); }
if(has('refuses-mounts')&&args.includes('dependencies')) { fs.appendFileSync(${JSON.stringify(resolve(root, "refused"))},'x'); console.error('docker: Error response from daemon: cannot access path'); process.exit(127); }
if(has('client-dies')) process.kill(process.pid,'SIGKILL');
const all=fs.existsSync(log)?JSON.parse(fs.readFileSync(log,'utf8')):[];
const tmp=args.find(a=>a.endsWith(',dst=/tmp'))?.match(/src=([^,]+)/)[1];
all.push({args,found:tmp&&fs.readdirSync(tmp).sort()}); fs.writeFileSync(log,JSON.stringify(all));
if(tmp) fs.writeFileSync(tmp+'/run-'+all.length,'x');
console.log(JSON.stringify({type:'thread.started',thread_id:'native'}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Done.'}}));`,
      ["workbench.role=agent", "stop"],
    );
    const auth = resolve(root, "auth.json");
    writeFileSync(
      auth,
      JSON.stringify({ tokens: { access_token: "x", account_id: "x" } }),
    );
    let executions = 0;
    let stopped = false;
    const run = async (
      session: string,
      kind: string,
      editable = true,
      during: { authorize?: () => void; launch?: () => void } = {},
    ) => {
      const directory = resolve(root, "sessions", session);
      const id = `execution-${++executions}`;
      const folder = (name: string) => {
        const made = resolve(directory, name);
        mkdirSync(made, { recursive: true });
        return made;
      };
      await runHarness(
        {
          config: {
            root,
            repositoryRoot: root,
            image: "a",
            codexAuthFile: auth,
          },
          runtime: {
            directory: (s: string) => resolve(root, "sessions", s),
            name: (s: string, part: string) => `${s}-${part}`,
            cacheArgs: async () => {
              during.launch?.();
              return [];
            },
          },
          job: {
            execution: {
              id,
              kind,
              editable,
              harness: "codex",
              model: "m",
              effort: "low",
              attempt: 1,
            },
            session: { id: session },
            project: { id: "project" },
          },
          home: folder(`agent-homes/${kind === "review" ? id : "codex"}`),
          context: folder(`executions/${id}/context`),
          checkout: {
            repo: folder("repo"),
            git: folder("git"),
            ...(kind === "review" && { mounts: ["dependencies"] }),
          },
          definition: defaultDefinition(),
          capability: "c",
          toolsUrl: "http://tools",
          scope: "s",
          agentPath: [],
          turnStarted: Date.now(),
          record: () => {},
          onReply: () => {},
          onProgress: () => {},
          onNative: () => {},
          beforeAttempt: async () => during.authorize?.(),
          interrupted: () => stopped,
          log: resolve(folder(`executions/${id}`), "provider.log"),
        } as unknown as HarnessOptions,
        "Go",
        undefined,
      );
      const all = JSON.parse(readFileSync(resolve(root, "runs.json"), "utf8"));
      return all.at(-1) as { args: string[]; found?: string[] };
    };
    const mounts = (args: string[]) =>
      args.filter((a) => /dst=\/tmp|^\/tmp:/.test(a));

    const first = await run("one", "turn");
    assert.deepEqual(first.found, []);
    assert.deepEqual(mounts(first.args), [
      `type=bind,src=${resolve(root, "sessions/one/agent-tmp")},dst=/tmp`,
    ]);
    assert.ok(!first.args.includes("--tmpfs"));
    // What replaces the tmpfs's nosuid and nodev.
    assert.ok(first.args.includes("--security-opt=no-new-privileges"));
    assert.ok(first.args.includes("--cap-drop=ALL"));
    // A Plan turn: /repo is read-only, /tmp is not.
    const plan = await run("one", "turn", false);
    assert.deepEqual(plan.found, ["run-1"]);
    assert.ok(plan.args.some((a) => a.endsWith("dst=/repo,readonly")));
    // A review sees none of it and leaves nothing behind.
    const review = await run("one", "review", false);
    assert.equal(review.found, undefined);
    assert.deepEqual(mounts(review.args), [projectTmpfs]);
    // It gets its snapshot's dependencies; other runs have the checkout's own.
    assert.equal(
      review.args[review.args.indexOf("dependencies") - 1],
      "--mount",
    );
    assert.ok(!plan.args.includes("dependencies"));
    // Dependencies that go away as it starts don't stop a review: it starts
    // once more, authorized again, without them.
    writeFileSync(resolve(root, "refuses-mounts"), "");
    let authorized = 0;
    const without = await run("one", "review", false, {
      authorize: () => authorized++,
    });
    assert.ok(!without.args.includes("dependencies"));
    assert.ok(without.args.some((a) => a.endsWith("dst=/repo,readonly")));
    assert.equal(readFileSync(resolve(root, "refused"), "utf8"), "x");
    assert.equal(authorized, 2);
    rmSync(resolve(root, "refuses-mounts"));
    rmSync(resolve(root, "stops"));
    // Another session, as any sub-session is, starts empty.
    assert.deepEqual((await run("two", "turn")).found, []);
    assert.deepEqual((await run("one", "turn")).found, ["run-1", "run-2"]);
    // A Docker client that dies says nothing about the container, which the
    // worker then ends itself; a run whose container may go on has no result.
    const stops = () =>
      existsSync(resolve(root, "stops"))
        ? readFileSync(resolve(root, "stops"), "utf8").trim().split("\n")
        : [];
    assert.deepEqual(stops(), []);
    writeFileSync(resolve(root, "client-dies"), "");
    await run("one", "turn");
    assert.deepEqual(stops(), [`workbench-exec-execution-${executions}`]);
    writeFileSync(resolve(root, "unstoppable"), "");
    await assert.rejects(run("one", "turn"), /Cannot confirm/);
    rmSync(resolve(root, "client-dies"));
    // /tmp is ready before the run is authorized, and a stop after that, when
    // there is no container yet to end, keeps one from starting.
    const runs = () => readFileSync(resolve(root, "runs.json"), "utf8");
    const before = runs();
    let ready = false;
    await assert.rejects(
      run("three", "turn", true, {
        authorize: () =>
          (ready = existsSync(resolve(root, "sessions/three/agent-tmp"))),
        launch: () => (stopped = true),
      }),
      /interrupted/,
    );
    assert.equal(ready, true);
    assert.equal(runs(), before);
  },
);

test(
  "stale sockets are removed before a run, and files are kept",
  posixOnly,
  async (t) => {
    const f = sessionFolder(t);
    f.file("agent-tmp/check.sh");
    f.file("agent-tmp/claude-1000/tasks/a.output");
    mkdirSync(f.path("agent-tmp/cc-socks"));
    staleSocket(f.path("agent-tmp/cc-socks/7.sock"));
    // A socket behind a link is not the session's to remove.
    mkdirSync(resolve(f.root, "o"));
    staleSocket(resolve(f.root, "o", "s"));
    symlinkSync(resolve(f.root, "o"), f.path("agent-tmp/link"));
    // A name that isn't UTF-8 must not lead to the link its text names.
    mkdirSync(bytes(f.path("agent-tmp"), "/", [0xff]));
    symlinkSync(resolve(f.root, "o"), f.path("agent-tmp/\ufffd"));
    // Nor does a folder closed to reading and writing hide a socket.
    mkdirSync(f.path("agent-tmp/closed"));
    staleSocket(f.path("agent-tmp/closed/s"));
    chmodSync(f.path("agent-tmp/closed"), 0o100);
    // An agent may have closed its own /tmp.
    chmodSync(f.path("agent-tmp"), 0o500);
    const folder = await prepareAgentTmp(f.directory);
    assert.equal(folder, f.path("agent-tmp"));
    assert.equal(lstatSync(folder).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(f.path("agent-tmp/cc-socks")), []);
    assert.deepEqual(readdirSync(f.path("agent-tmp/closed")), []);
    assert.ok(f.exists("agent-tmp/check.sh"));
    assert.ok(f.exists("agent-tmp/claude-1000/tasks/a.output"));
    assert.ok(existsSync(resolve(f.root, "o", "s")));
  },
);

test("a session restored before retention ran still starts with an empty /tmp", async (t) => {
  const f = sessionFolder(t);
  const prepare = (session?: string, project?: string) =>
    startAgentTmp(
      f.directory,
      { restoredAt: session },
      { restoredAt: project },
    );
  await prepare();
  f.file("agent-tmp/a");
  await prepare("2026-01-01");
  assert.ok(!f.exists("agent-tmp/a"));
  // Only once per restore.
  f.file("agent-tmp/b");
  await prepare("2026-01-01");
  assert.ok(f.exists("agent-tmp/b"));
  // A marker that can't be read says nothing: the files stay.
  renameSync(f.path("agent-tmp.restored"), f.path("saved"));
  mkdirSync(f.path("agent-tmp.restored"));
  await assert.rejects(prepare("2026-01-01"), /EISDIR/);
  assert.ok(f.exists("agent-tmp/b"));
  rmSync(f.path("agent-tmp.restored"), { recursive: true });
  renameSync(f.path("saved"), f.path("agent-tmp.restored"));
  await prepare("2026-01-01", "2026-01-02");
  assert.ok(!f.exists("agent-tmp/b"));

  const domain = new Domain(new Store());
  configured(domain.store);
  const project = domain.createProject("owner", "Project");
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Start",
    requestId: "start",
    model: model("codex"),
    mode: "build",
  });
  const job = domain.claim()!;
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(
    domain.archive(session.id, "owner", false).restoredAt,
    undefined,
  );
  const archived = () => domain.retention(session.id, []).archived;
  assert.equal(archived(), false);
  domain.archive(session.id, "owner", true);
  assert.equal(archived(), true);
  assert.ok(domain.archive(session.id, "owner", false).restoredAt);
  assert.equal(archived(), false);
  domain.archiveProject(project.id, "owner", true);
  assert.equal(archived(), true);
  assert.ok(domain.archiveProject(project.id, "owner", false).restoredAt);
});

test("entries go once nothing in them changed for the retention period", async (t) => {
  const f = sessionFolder(t);
  f.file("agent-tmp/old/deep/file");
  f.file("agent-tmp/old.txt");
  f.file("agent-tmp/used/deep/file");
  await delay(100);
  // Leaves the times of `used` and `deep` as they were.
  f.file("agent-tmp/used/deep/file", "changed");
  const changed = lstatSync(f.path("agent-tmp/used/deep/file")).ctimeMs;
  const now = changed + executionRetentionMs - 20;
  // Nothing happens while the session works, archived or not.
  assert.deepEqual(await f.pass({ now, busy: () => true }), []);
  assert.deepEqual(
    await f.pass({ archived: true, tmpLimit: 0, busy: () => true }),
    [],
  );
  assert.deepEqual((await f.pass({ now })).sort(), [
    "agent-tmp/old",
    "agent-tmp/old.txt",
  ]);
  assert.ok(f.exists("agent-tmp/used/deep/file"));
  assert.deepEqual(await f.pass({ archived: true }), ["agent-tmp"]);
  assert.ok(!f.exists("agent-tmp"));
});

test("work that starts while /tmp is measured keeps everything", async (t) => {
  const f = sessionFolder(t);
  for (const n of [1, 2, 3]) f.file(`agent-tmp/${n}/file`);
  let checks = 0;
  assert.deepEqual(await f.pass({ tmpLimit: 0, busy: () => ++checks > 3 }), []);
  assert.ok(checks > 3);
  assert.equal(readdirSync(f.path("agent-tmp")).length, 3);
});

test("/tmp is cleared once it exceeds its limit", async (t) => {
  const f = sessionFolder(t);
  f.file("agent-tmp/deep/er/big", "x".repeat(300_000));
  linkSync(f.path("agent-tmp/deep/er/big"), f.path("agent-tmp/again"));
  const held = await measureAgentTmp(f.path("agent-tmp"), () => false);
  // A file with two names counts once.
  assert.ok(held!.bytes >= 300_000 && held!.bytes < 600_000, `${held!.bytes}`);
  assert.deepEqual(await f.pass({ tmpLimit: held!.bytes }), []);
  assert.deepEqual(await f.pass({ tmpLimit: held!.bytes - 1 }), ["agent-tmp"]);
  assert.deepEqual(readdirSync(f.path(".released")), []);
  // A session never idle when retention runs is bounded as its turns start.
  f.file("agent-tmp/deep/er/big", "x".repeat(300_000));
  assert.equal(await startAgentTmp(f.directory, {}, {}, 500_000), undefined);
  assert.ok(f.exists("agent-tmp/deep/er/big"));
  assert.equal(await startAgentTmp(f.directory, {}, {}, 200_000), "full");
  assert.ok(!f.exists("agent-tmp"));
});

test(
  "a folder closed to reading is measured, not taken for old or empty",
  posixOnly,
  async (t) => {
    const f = sessionFolder(t);
    f.file("agent-tmp/a/closed/big", "x".repeat(300_000));
    chmodSync(f.path("agent-tmp/a/closed"), 0o300);
    await delay(50);
    f.file("agent-tmp/a/closed/big", "y".repeat(300_000));
    const { ctimeMs } = lstatSync(f.path("agent-tmp/a/closed/big"));
    const held = await measureAgentTmp(f.path("agent-tmp"), () => false);
    assert.ok(held!.bytes >= 300_000);
    assert.ok(held!.entries[0].changed >= ctimeMs);
    // Readable but not searchable: its files can be listed, not looked at.
    chmodSync(f.path("agent-tmp/a/closed"), 0o600);
    const again = await measureAgentTmp(f.path("agent-tmp"), () => false);
    assert.equal(again!.bytes, held!.bytes);
    assert.ok(Number.isFinite(again!.entries[0].changed));
  },
);

test("names that aren't UTF-8 are told apart", posixOnly, async (t) => {
  const f = sessionFolder(t);
  const outside = resolve(f.root, "outside");
  mkdirSync(outside);
  writeFileSync(resolve(outside, "big"), "x".repeat(1_000_000));
  chmodSync(outside, 0o555);
  const odd = bytes(f.path("agent-tmp"), "/", [0xff]);
  mkdirSync(f.path("agent-tmp"));
  mkdirSync(odd);
  writeFileSync(bytes(odd, "/file"), "x".repeat(50_000));
  // The text of the odd name names this link.
  symlinkSync(outside, f.path("agent-tmp/\ufffd"));
  const held = await measureAgentTmp(f.path("agent-tmp"), () => false);
  assert.ok(held!.bytes >= 50_000 && held!.bytes < 1_000_000);
  // Deleting it needs the folder opened first: the folder, not the link.
  chmodSync(odd, 0o555);
  await f.pass({ now: Date.now() + 2 * executionRetentionMs });
  assert.deepEqual(readdirSync(f.path("agent-tmp")), []);
  assert.deepEqual(readdirSync(f.path(".released")), []);
  assert.equal(lstatSync(outside).mode & 0o777, 0o555);
  chmodSync(outside, 0o755);
  assert.equal(lstatSync(resolve(outside, "big")).size, 1_000_000);
});

test(
  "measuring and cleaning /tmp never follow a link out of it",
  posixOnly,
  async (t) => {
    const f = sessionFolder(t);
    const outside = resolve(f.root, "outside", "work");
    mkdirSync(dirname(outside));
    writeFileSync(outside, "x".repeat(1_000_000));
    mkdirSync(f.path("agent-tmp/dir"), { recursive: true });
    symlinkSync(dirname(outside), f.path("agent-tmp/link"));
    symlinkSync(dirname(outside), f.path("agent-tmp/dir/link"));
    symlinkSync(outside, f.path("agent-tmp/file"));
    const held = await measureAgentTmp(f.path("agent-tmp"), () => false);
    assert.ok(held!.bytes < 100_000, `${held!.bytes}`);
    const now = Date.now() + 2 * executionRetentionMs;
    assert.deepEqual((await f.pass({ now })).sort(), [
      "agent-tmp/dir",
      "agent-tmp/file",
      "agent-tmp/link",
    ]);
    assert.equal(lstatSync(outside).size, 1_000_000);
    symlinkSync(dirname(outside), f.path("agent-tmp/link"));
    await f.pass({ archived: true });
    assert.equal(lstatSync(outside).size, 1_000_000);
  },
);

test(
  "folders left without write permission are still removed",
  posixOnly,
  async (t) => {
    const f = sessionFolder(t);
    const outside = resolve(f.root, "outside");
    mkdirSync(outside, { mode: 0o755 });
    // As Go's module cache is, here with a link out of it.
    f.file("agent-tmp/go/mod/a/file");
    symlinkSync(outside, f.path("agent-tmp/go/mod/a/link"));
    for (const d of ["go/mod/a", "go/mod", "go"])
      chmodSync(f.path(`agent-tmp/${d}`), 0o555);
    const now = Date.now() + 2 * executionRetentionMs;
    assert.deepEqual(await f.pass({ now }), ["agent-tmp/go"]);
    assert.deepEqual(readdirSync(f.path(".released")), []);
    assert.equal(lstatSync(outside).mode & 0o777, 0o755);
  },
);

test(
  "a turn drops what its session's /tmp held before a restore",
  { ...posixOnly, timeout: 60_000 },
  async () => {
    const session = {
      id: "fix-session",
      title: "Fixture",
      readOnly: false,
      writer: "agent",
      contextDocumentIds: [],
    };
    const kept = await workerTurn(1, [], true, {}, { tmp: ["old"] });
    // A fix round finds what the turn's first run left.
    assert.deepEqual(kept.tmp, [["old"], ["old", "run-0"]]);
    const restored = await workerTurn(
      1,
      [],
      true,
      {},
      {
        tmp: ["old"],
        leftAgent: true,
        job: { session: { ...session, restoredAt: "2026-01-01" } },
      },
    );
    assert.deepEqual(restored.tmp, [[], ["run-0"]]);
    // An earlier agent that still runs is stopped before /tmp is touched.
    assert.deepEqual(restored.leftAgent, ["old"]);
    assert.equal(kept.leftAgent, null);
    // So does an attempt whose model had finished, before a fix round runs.
    const resumed = async (restoredAt?: string) => {
      const r = await workerTurn(
        1,
        [],
        true,
        {},
        {
          tmp: ["old"],
          job: {
            session: { ...session, restoredAt },
            execution: {
              id: "fix-execution",
              kind: "turn",
              harness: "codex",
              model: "fixture",
              effort: "low",
              editable: true,
              leaseToken: "fixture-lease",
              createdAt: new Date().toISOString(),
              attempt: 2,
              turn: {
                provider: {
                  harness: "codex",
                  revision: "a".repeat(40),
                  output: "Done.",
                },
                attempts: [
                  {
                    definition: defaultDefinition(),
                    proof: { passed: false, step: "setup", error: "broken" },
                  },
                ],
              },
            },
          },
        },
      );
      return r.tmp[0];
    };
    assert.deepEqual(await resumed("2026-01-01"), []);
    assert.deepEqual(await resumed(), ["old"]);
  },
);

test(
  "a tree nested deeper than any path is bounded and deleted",
  posixOnly,
  async (t) => {
    const f = sessionFolder(t);
    // As an agent can, with relative paths; every folder closed to writing.
    const nest = () =>
      execFileSync(
        "python3",
        [
          "-c",
          `import os
os.makedirs("agent-tmp", exist_ok=True)
os.chdir("agent-tmp")
open("check.sh", "w").close()
for _ in range(25):
    os.mkdir("d" * 235)
    os.chdir("d" * 235)
with open("big", "w") as f:
    f.write("x" * 1000000)
for _ in range(25):
    os.chmod(".", 0o555)
    os.chdir("..")`,
        ],
        { cwd: f.directory },
      );
    nest();
    const held = await measureAgentTmp(f.path("agent-tmp"), () => false);
    assert.equal(held!.bytes, Infinity);
    // A resumed run keeps its files; it doesn't fail either.
    assert.equal(await startAgentTmp(f.directory, {}, {}, Infinity), undefined);
    await prepareAgentTmp(f.directory);
    assert.ok(f.exists("agent-tmp/check.sh"));
    assert.equal(await startAgentTmp(f.directory, {}, {}), "full");
    assert.ok(!f.exists("agent-tmp"));
    nest();
    const restoredAt = "2026-01-01";
    assert.equal(
      await startAgentTmp(f.directory, { restoredAt }, {}),
      "restored",
    );
    assert.ok(!f.exists("agent-tmp"));
    nest();
    assert.deepEqual(await f.pass(), ["agent-tmp"]);
    assert.deepEqual(readdirSync(f.path(".released")), []);
  },
);

test("a turn never leaves a partly cleared /tmp, even if it ends while clearing", async (t) => {
  const f = sessionFolder(t);
  const files = 2000;
  for (let n = 0; n < files; n++) f.file(`agent-tmp/${n % 20}/${n}`);
  const count = () =>
    f.exists("agent-tmp")
      ? readdirSync(f.path("agent-tmp"), { recursive: true }).length
      : 0;
  const whole = count();
  let done = false;
  const clearing = startAgentTmp(f.directory, {}, {}, 0).finally(
    () => (done = true),
  );
  // What a worker stopped at any moment would leave: all of it or nothing.
  const seen = new Set<number>();
  while (!done) {
    seen.add(count());
    await setImmediate();
  }
  assert.equal(await clearing, "full");
  assert.deepEqual([...seen], [whole, 0]);
  // What it left in the trash goes with the next retention pass.
  f.file(".released/left/file");
  await f.pass();
  assert.deepEqual(readdirSync(f.path(".released")), []);
});
