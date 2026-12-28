// The real worker runs one turn against fake Docker, so tests can follow
// post-turn validation and the agent's tool calls end to end.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { killChild, waitExit } from "../server/child-process.ts";
import { writeFakeDocker } from "./fake-docker.ts";
import { defaultDefinition } from "../shared/types.ts";
import { until } from "./fixtures.ts";

/**
 * Runs one Build turn whose agent fixes the test after `fixesOn` resumes. With
 * `tools`, its first run calls the environment tool with these bodies first.
 */
export async function turn(
  fixesOn: number,
  tools: object[] = [],
  tuned = true,
  overrides: object = {},
  /** What the claimed job adds, and rollout lines its agent's run writes. */
  scenario: {
    job?: object;
    rollout?: object[];
    /** Raw binary bytes served by `/artifact-content`, keyed by artifact id. */
    attachments?: Record<string, Buffer>;
    /** The owner stops the turn while its final tree lookup runs. */
    stopDuringLookup?: boolean;
    /** What the agent's first run replies. */
    reply?: string;
    /** The agent's first run ends with an unresolved conflict in the index. */
    conflict?: boolean;
    /** Files the session's /tmp holds before the turn. */
    tmp?: string[];
    /** An earlier turn's agent, whose Docker client died, still runs. */
    leftAgent?: boolean;
  } = {},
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
  const script = `import fs from 'node:fs'; import path from 'node:path';
const root=process.env.FIX_FIXTURE_ROOT, repo=${JSON.stringify(repo)}, args=process.argv.slice(2);
if(args.includes('workbench.role=agent')) {
 const runs=path.join(root,'runs.json'); const all=fs.existsSync(runs)?JSON.parse(fs.readFileSync(runs,'utf8')):[];
 all.push(args); fs.writeFileSync(runs,JSON.stringify(all));
 const round=all.length-1;
 const env=(name)=>args.find(a=>a.startsWith(name+'='))?.slice(name.length+1);
 const mount=(dst)=>args.find(a=>a.includes(',dst='+dst))?.match(/src=([^,]+)/)?.[1];
 const tmp=mount('/tmp');
 if(tmp) { fs.appendFileSync(path.join(root,'tmp.jsonl'),JSON.stringify(fs.readdirSync(tmp).sort())+'\\n'); fs.writeFileSync(path.join(tmp,'run-'+round),''); }
 if(!round) {
  fs.copyFileSync(path.join(mount('/context'),'context.json'),path.join(root,'context.json'));
  const attachDir=path.join(mount('/context'),'attachments');
  if(fs.existsSync(attachDir)) {
   const files={};
   for(const name of fs.readdirSync(attachDir)) files[name]=fs.readFileSync(path.join(attachDir,name)).toString('base64');
   fs.writeFileSync(path.join(root,'attachments.json'),JSON.stringify(files));
  }
 }
 const rollout=${JSON.stringify(scenario.rollout ?? null)};
 if(rollout && !round) { const dir=path.join(mount('/home/agent'),'.codex','sessions'); fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'rollout-native-fixture.jsonl'),rollout.map(l=>JSON.stringify(l)).join('\\n')+'\\n'); }
 if(!round) { const replies=[]; for(const body of ${JSON.stringify(tools)}) {
  const r=await fetch(env('WORKBENCH_TOOLS_URL'),{method:'POST',headers:{authorization:'Bearer '+env('WORKBENCH_CAPABILITY'),'content-type':'application/json'},body:JSON.stringify(body)});
  replies.push({status:r.status,body:await r.json()}); }
  fs.writeFileSync(path.join(root,'tools.json'),JSON.stringify(replies)); }
 fs.writeFileSync(path.join(repo,'round-'+round+'.txt'),'edit\\n');
 if(${!!scenario.conflict} && !round) {
  const {execFileSync}=await import('node:child_process');
  const git=(args,input)=>execFileSync('git',['-C',repo,...args],{input,env:{...process.env,GIT_DIR:path.join(repo,'../git'),GIT_WORK_TREE:repo}}).toString().trim();
  const blob=(text)=>git(['hash-object','-w','--stdin'],text);
  fs.writeFileSync(path.join(repo,'both.txt'),'<<<<<<< ours\\n');
  git(['update-index','--index-info'],['base','ours','theirs'].map((t,i)=>'100644 '+blob(t)+' '+(i+1)+'\\tboth.txt\\n').join(''));
 }
 if(round>0 && round>=${fixesOn}) fs.writeFileSync(path.join(repo,'fixed.txt'),'fixed\\n');
 console.log(JSON.stringify({type:'thread.started',thread_id:'native-fixture'}));
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:round?'Fix attempt '+round+'.':${JSON.stringify(scenario.reply ?? "Saved edit.")}}}));
 process.exit(0);
}
if(args.includes('left-agent')) { fs.writeFileSync(path.join(root,'left.json'),JSON.stringify(fs.readdirSync(path.join(repo,'../agent-tmp')))); process.exit(0); }
if(args.includes('label=workbench.session=fix-session')) {
 if(args[0]==='ps' && ${!!scenario.leftAgent} && !fs.existsSync(path.join(root,'left.json'))) console.log('left-agent');
 process.exit(0);
}
if(args[0]==='port') { console.log('0.0.0.0:'+process.env.FIX_FIXTURE_PORT); process.exit(0); }
if(args[0]==='exec' && args.includes('build-preview')) {
 if(fs.existsSync(path.join(repo,'round-0.txt')) && !fs.existsSync(path.join(repo,'fixed.txt'))) { console.log('compile error in main.go'); process.exit(2); }
 process.exit(0);
}
if(args[0]==='exec' && args.includes('validate')) {
 if(fs.existsSync(path.join(repo,'fixed.txt'))) { console.log('ok'); process.exit(0); }
 console.log('fork/exec /tmp/go-build1/a.test: permission denied'); process.exit(1);
}
`;
  if (scenario.tmp) {
    const tmp = resolve(repo, "../agent-tmp");
    mkdirSync(tmp, { recursive: true });
    for (const name of scenario.tmp) writeFileSync(resolve(tmp, name), "");
  }
  // Git holds the turn's final two-tree lookup (after the agent ran) open
  // until a heartbeat has delivered the owner's Stop.
  const lookup = resolve(root, "lookup");
  if (scenario.stopDuringLookup) {
    const git = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
    writeFileSync(
      resolve(root, "git"),
      `#!/bin/sh
n=0; for a in "$@"; do case "$a" in *'^{tree}') n=$((n+1));; esac; done
if [ "$n" = 2 ] && [ -f '${root}/runs.json' ] && [ ! -f '${lookup}' ]; then : > '${lookup}'; sleep 4; fi
exec '${git}' "$@"
`,
      { mode: 0o755 },
    );
  }
  writeFakeDocker(root, script, [
    "workbench.role=agent",
    "build-preview",
    "validate",
    "port",
    "left-agent",
    "label=workbench.session=fix-session",
  ]);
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
      sources: [],
      definition,
      ...(tuned && { tuned: { by: "agent", at: new Date().toISOString() } }),
    },
    artifacts: [],
    messages: [],
    ...scenario.job,
  };
  const requests: { path: string; body: any }[] = [];
  const attachmentFetches: string[] = [];
  let claimed = false;
  const api = createServer(async (req, res) => {
    let data = "";
    for await (const b of req) data += b;
    const path = req.url!.replace("/api/worker", ""),
      body = JSON.parse(data || "{}");
    requests.push({ path, body });
    if (path === "/executions/fix-execution/artifact-content") {
      attachmentFetches.push(body.id);
      const bytes = scenario.attachments?.[body.id];
      if (!bytes) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", String(bytes.length));
      res.end(bytes);
      return;
    }
    let value: unknown = {};
    if (path === "/executions/fix-execution/heartbeat")
      value = { interrupt: existsSync(lookup) };
    else if (path === "/claim")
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
  const c = spawn(process.execPath, ["server/worker.ts"], {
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
      // The fixture's own server also plays the application in the preview.
      FIX_FIXTURE_PORT: String(port),
      // Its container always exists, so no local address is ever chosen.
      PUBLISH_HOST: "127.0.0.1",
    },
  });
  let output = "";
  c.stdout!.on("data", (b) => (output += b));
  c.stderr!.on("data", (b) => (output += b));
  try {
    await until(
      "the turn to complete",
      () =>
        requests.some((r) => r.path === "/executions/fix-execution/complete"),
      30_000,
    ).catch(() => {
      throw new Error(output);
    });
    // A recovered turn whose model already finished never starts the agent.
    const read = (name: string, none: string) =>
      existsSync(resolve(root, name))
        ? readFileSync(resolve(root, name), "utf8")
        : none;
    const runs: string[][] = JSON.parse(read("runs.json", "[]"));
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
      /** The turn-state patches the worker saved, in order. */
      turnSaves: requests
        .filter((r) => r.path === "/executions/fix-execution/turn")
        .map((r) => r.body.turn),
      runs,
      /** What each agent run found in /tmp. */
      tmp: read("tmp.jsonl", "")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
      /** What /tmp held as the earlier turn's agent was stopped. */
      leftAgent: JSON.parse(read("left.json", "null")) as string[] | null,
      lookedUp: existsSync(lookup),
      context: JSON.parse(read("context.json", "null")),
      attachments: existsSync(resolve(root, "attachments.json"))
        ? (JSON.parse(
            readFileSync(resolve(root, "attachments.json"), "utf8"),
          ) as Record<string, string>)
        : {},
      attachmentFetches,
      artifactCalls: requests.filter(
        (r) =>
          r.path === "/executions/fix-execution/artifacts" || r.body.artifact,
      ),
      tests: requests
        .map((r) => r.body.systemArtifact)
        .filter((a) => a?.kind === "test"),
      /** Test results, and what was reported about the preview. */
      steps: requests.flatMap(({ path, body }) =>
        body.systemArtifact?.kind === "test"
          ? ["test"]
          : path === "/environments/fix-session/preview"
            ? [body.preview.status as string]
            : [],
      ),
      summaries: requests
        .map((r) => r.body.systemArtifact)
        .filter((a) => a?.kind === "summary"),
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
