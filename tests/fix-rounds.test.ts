// The real worker runs a turn against fake Docker: post-turn validation
// failures go back to the same agent conversation before the turn ends.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { killChild, waitExit } from "../server/child-process.ts";
import { defaultDefinition } from "../shared/types.ts";

async function until(check: () => boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Fix round test deadline");
    await delay(20);
  }
}

/**
 * Runs one Build turn whose agent fixes the test after `fixesOn` resumes. With
 * `tools`, its first run calls the environment tool with these bodies first.
 */
async function turn(
  fixesOn: number,
  tools: object[] = [],
  tuned = true,
  overrides: object = {},
) {
  // The fixture executable lives in the ignored checkout-local directory,
  // since /tmp may be noexec where tests run.
  const local = resolve(".local");
  mkdirSync(local, { recursive: true });
  const root = mkdtempSync(resolve(local, "fix-rounds-test-"));
  const repo = resolve(root, "runtime", "sessions", "fix-session", "repo");
  // Each agent run records its arguments; a resumed run is a fix round. The
  // test command passes, and a preview rebuild after the first run's edit
  // succeeds, once the agent has written fixed.txt.
  const script = `#!${process.execPath}
import fs from 'node:fs'; import path from 'node:path';
const root=process.env.FIX_FIXTURE_ROOT, repo=${JSON.stringify(repo)}, args=process.argv.slice(2);
if(args[0]==='image') process.exit(1);
if(args.includes('workbench.role=agent')) {
 const runs=path.join(root,'runs.json'); const all=fs.existsSync(runs)?JSON.parse(fs.readFileSync(runs,'utf8')):[];
 all.push(args); fs.writeFileSync(runs,JSON.stringify(all));
 const round=all.length-1;
 const env=(name)=>args.find(a=>a.startsWith(name+'='))?.slice(name.length+1);
 if(!round) { const replies=[]; for(const body of ${JSON.stringify(tools)}) {
  const r=await fetch(env('WORKBENCH_TOOLS_URL'),{method:'POST',headers:{authorization:'Bearer '+env('WORKBENCH_CAPABILITY'),'content-type':'application/json'},body:JSON.stringify(body)});
  replies.push({status:r.status,body:await r.json()}); }
  fs.writeFileSync(path.join(root,'tools.json'),JSON.stringify(replies)); }
 fs.writeFileSync(path.join(repo,'round-'+round+'.txt'),'edit\\n');
 if(round>0 && round>=${fixesOn}) fs.writeFileSync(path.join(repo,'fixed.txt'),'fixed\\n');
 console.log(JSON.stringify({type:'thread.started',thread_id:'native-fixture'}));
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:round?'Fix attempt '+round+'.':'Saved edit.'}}));
 process.exit(0);
}
if(args[0]==='exec' && args.includes('build-preview')) {
 if(fs.existsSync(path.join(repo,'round-0.txt')) && !fs.existsSync(path.join(repo,'fixed.txt'))) { console.log('compile error in main.go'); process.exit(2); }
 process.exit(0);
}
if(args[0]==='exec' && args.includes('validate')) {
 if(fs.existsSync(path.join(repo,'fixed.txt'))) { console.log('ok'); process.exit(0); }
 console.log('fork/exec /tmp/go-build1/a.test: permission denied'); process.exit(1);
}
if(args[0]==='inspect') console.log('true');
`;
  writeFileSync(resolve(root, "docker"), script);
  chmodSync(resolve(root, "docker"), 0o755);
  writeFileSync(
    resolve(root, "fixture-auth.json"),
    JSON.stringify({
      tokens: { access_token: "fixture-only", account_id: "fixture" },
    }),
  );
  const definition = {
    ...defaultDefinition(),
    setup: "",
    start: "",
    test: "go test ./...",
    testOnTurn: true,
    ports: [],
    ...overrides,
  };
  const job = {
    execution: {
      id: "fix-execution",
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
      id: "fix-session",
      title: "Fixture",
      readOnly: false,
      writer: "agent",
      contextDocumentIds: [],
    },
    environment: { definition, branch: "workbench/fix-session" },
    project: {
      id: "fixture-project",
      name: "Fixture",
      documents: [],
      instructions: "",
      repositories: [],
      definition,
      ...(tuned && { tuned: { by: "agent", at: new Date().toISOString() } }),
    },
    artifacts: [],
    messages: [],
  };
  const requests: { path: string; body: any }[] = [];
  let claimed = false;
  const api = createServer(async (req, res) => {
    let data = "";
    for await (const b of req) data += b;
    const path = req.url!.replace("/api/worker", ""),
      body = JSON.parse(data || "{}");
    requests.push({ path, body });
    let value: unknown = {};
    if (path === "/claim")
      value = claimed ? null : ((claimed = true), { kind: "turn", job });
    else if (["/environments", "/deliveries", "/titles"].includes(path))
      value = [];
    else if (path.endsWith("/context"))
      value = {
        diagnostics: {},
        session: job.session,
        environment: job.environment,
        project: job.project,
      };
    else if (path === "/session/fix-session")
      value = {
        session: job.session,
        environment: job.environment,
        project: job.project,
      };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(value));
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  const port = (api.address() as { port: number }).port;
  // The agent reaches the worker's tool endpoint on a known port.
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const workerPort = (probe.address() as { port: number }).port;
  await new Promise<void>((done) => probe.close(() => done()));
  const c = spawn(process.execPath, ["--import", "tsx", "server/worker.ts"], {
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: root + ":" + process.env.PATH,
      HOME: root,
      WORKER_TOKEN: "fixture",
      WORKSPACE_URL: `http://127.0.0.1:${port}`,
      WORKER_PORT: String(workerPort),
      WORKER_HOST: "127.0.0.1",
      WORKER_PUBLIC_URL: `http://127.0.0.1:${workerPort}`,
      EXECUTION_DIR: resolve(root, "runtime"),
      CODEX_AUTH_FILE: resolve(root, "fixture-auth.json"),
      FIX_FIXTURE_ROOT: root,
    },
  });
  let output = "";
  c.stdout!.on("data", (b) => (output += b));
  c.stderr!.on("data", (b) => (output += b));
  try {
    await until(() =>
      requests.some((r) => r.path === "/executions/fix-execution/complete"),
    ).catch(() => {
      throw new Error(output);
    });
    const runs: string[][] = JSON.parse(
      readFileSync(resolve(root, "runs.json"), "utf8"),
    );
    return {
      tools: tools.length
        ? (JSON.parse(readFileSync(resolve(root, "tools.json"), "utf8")) as {
            status: number;
            body: any;
          }[])
        : [],
      saved: requests
        .filter(
          (r) => r.path === "/executions/fix-execution/project-definition",
        )
        .map((r) => r.body),
      completed: requests.find(
        (r) => r.path === "/executions/fix-execution/complete",
      )!.body,
      runs,
      artifactCalls: requests.filter(
        (r) =>
          r.path === "/executions/fix-execution/artifacts" || r.body.artifact,
      ),
      tests: requests
        .map((r) => r.body.systemArtifact)
        .filter((a) => a?.kind === "test"),
      activity: requests.flatMap((r) => r.body.activity ?? []),
      checkpoints: requests.map((r) => r.body.checkpoint).filter(Boolean) as {
        revision: string;
        label: string;
      }[],
    };
  } finally {
    killChild(c, "SIGKILL");
    await waitExit(c);
    api.closeAllConnections();
    await new Promise<void>((done) => api.close(() => done()));
    rmSync(root, { recursive: true, force: true });
  }
}

test(
  "a failing post-turn test resumes the agent's conversation, which fixes it within the turn",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(1);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.completed.question, false);
    assert.equal(r.runs.length, 2);
    // The fix round continues the same native conversation with the failure.
    const fix = r.runs[1].join(" ");
    assert.match(fix, /exec resume native-fixture/);
    assert.match(fix, /fix round 1 of 2/);
    assert.match(fix, /permission denied/);
    assert.ok(!r.runs[0].includes("resume"));
    // Both replies reach the owner; each validation leaves its evidence.
    assert.match(r.completed.output, /Saved edit\.[\s\S]*Fix attempt 1\./);
    assert.deepEqual(
      r.tests.map((t) => t.content.split("\n")[0]),
      ["Exit code: 1", "Exit code: 0"],
    );
    assert.ok(
      r.activity.some((a) =>
        /Validation failed \(Test command\); fixing, round 1 of 2/.test(
          a.title,
        ),
      ),
    );
    // The fix is checkpointed before it is validated, and is the turn's result.
    assert.equal(r.checkpoints.at(-1)!.revision, r.completed.revision);
    assert.notEqual(r.checkpoints.at(-2)!.revision, r.completed.revision);
  },
);

test(
  "a test the agent cannot fix in two rounds ends the turn asking the owner",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(Infinity);
    assert.equal(r.runs.length, 3);
    assert.equal(r.completed.status, "failed");
    assert.equal(r.completed.question, true);
    assert.match(
      r.completed.error,
      /Validation still fails after 2 fix rounds: Test command\./,
    );
    assert.match(r.completed.output, /Fix attempt 2\./);
    assert.equal(r.tests.length, 3);
  },
);

test(
  "the agent's environment tool proves a definition, refuses an untried flag and saves a flag after a failed attempt",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const definition = {
      ...defaultDefinition(),
      setup: "",
      start: "",
      test: "go test ./...",
      testOnTurn: true,
      ports: [],
      idleMinutes: 15,
    };
    const flag = { reason: "Upstream tests are red" };
    const r = await turn(Infinity, [
      { operation: "environment", definition, flag },
      { operation: "environment", definition },
      { operation: "environment", definition, flag },
    ]);
    const [untried, failed, flagged] = r.tools;
    assert.equal(untried.status, 409);
    assert.match(untried.body.error, /Try to fix the failure first/);
    assert.equal(failed.status, 422);
    assert.equal(failed.body.step, "test");
    assert.equal(failed.body.exitCode, 1);
    assert.equal(failed.body.savedToProject, false);
    assert.match(failed.body.error, /permission denied/);
    assert.equal(flagged.status, 200, JSON.stringify(flagged.body));
    assert.equal(flagged.body.savedToProject, true);
    assert.equal(flagged.body.validation.status, "flagged");
    // Only the flagged definition reached the project, with its record.
    assert.equal(r.saved.length, 1);
    assert.equal(r.saved[0].definition.idleMinutes, 15);
    assert.equal(r.saved[0].validation.reason, flag.reason);
    assert.equal(r.saved[0].validation.step, "test");
    // Its failing test is the known failure the flag records: no fix rounds.
    assert.equal(r.runs.length, 1);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.ok(r.activity.some((a) => /still fails as flagged/.test(a.title)));
  },
);

test(
  "a failing definition the agent leaves unsaved goes back to it, and is flagged at the end only when the project has none that passed",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const definition = {
      ...defaultDefinition(),
      setup: "",
      start: "",
      test: "go test ./...",
      testOnTurn: true,
      ports: [],
      idleMinutes: 15,
    };
    for (const tuned of [true, false]) {
      const r = await turn(
        Infinity,
        [{ operation: "environment", definition }],
        tuned,
      );
      assert.equal(r.tools[0].status, 422);
      assert.equal(r.runs.length, 3);
      assert.match(r.runs[1].join(" "), /Environment definition not saved/);
      assert.equal(r.completed.status, "failed");
      assert.equal(r.completed.question, true);
      if (tuned) {
        // The project's settled definition is kept.
        assert.equal(r.saved.length, 0);
        assert.match(r.completed.error, /Environment definition not saved/);
      } else {
        assert.equal(r.saved.length, 1);
        assert.equal(r.saved[0].validation.status, "flagged");
        assert.match(
          r.saved[0].validation.reason,
          /without fixing or flagging/,
        );
        assert.match(r.completed.error, /saved flagged for a later turn/);
      }
    }
  },
);

test(
  "a preview rebuild that fails after the turn goes back to the agent, and its fix is rebuilt and checked",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(1, [], true, { refresh: "build-preview" });
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.runs.length, 2);
    const fix = r.runs[1].join(" ");
    assert.match(fix, /## Preview/);
    assert.match(fix, /compile error in main\.go/);
    assert.ok(
      r.activity.some((a) =>
        /Validation failed \(Preview\); fixing, round 1 of 2/.test(a.title),
      ),
    );
    // The test ran only once the rebuild worked.
    assert.deepEqual(
      r.tests.map((t) => t.content.split("\n")[0]),
      ["Exit code: 0"],
    );
  },
);

test(
  "the session artifact endpoint rejects obsolete payloads and attempts to publish trusted evidence",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const content = {
      kind: "plan",
      name: "Plan",
      content: "Decisions",
      mime: "text/markdown",
    };
    const r = await turn(1, [
      { operation: "artifact", artifact: content },
      {
        operation: "artifact",
        artifact: {
          ...content,
          action: "create",
          requestId: "review",
          kind: "review",
        },
      },
      {
        operation: "artifact",
        artifact: {
          ...content,
          action: "create",
          requestId: "stream",
          stream: "summary",
        },
      },
      {
        operation: "artifact",
        artifact: { ...content, action: "create", requestId: "plan" },
      },
      { operation: "artifact", artifact: { action: "list", kind: "plan" } },
      { operation: "artifact", artifact: { action: "read", id: "version-id" } },
    ]);
    for (const result of r.tools.slice(0, 3)) assert.equal(result.status, 400);
    assert.match(r.tools[0].body.error, /explicit action.*create.*update/);
    assert.match(r.tools[1].body.error, /without a Git revision/);
    assert.match(r.tools[2].body.error, /[Uu]nrecognized key.*stream/);
    for (const result of r.tools.slice(3)) assert.equal(result.status, 200);
    assert.deepEqual(
      r.artifactCalls.map((r) => [r.path, r.body.artifact.action]),
      [
        ["/executions/fix-execution/evidence", "create"],
        ["/executions/fix-execution/artifacts", "list"],
        ["/executions/fix-execution/artifacts", "read"],
      ],
    );
    assert.equal(r.completed.status, "succeeded");
  },
);
