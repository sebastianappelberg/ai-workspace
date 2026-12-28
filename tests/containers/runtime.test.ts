import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  cpSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { projectTmpfs, Runtime } from "../../server/runtime.ts";
import { prepareAgentTmp } from "../../server/agent-tmp.ts";
import { command } from "../../server/execution.ts";
import { harnesses } from "../../server/harness/index.ts";
import { harnessIds } from "../../shared/harnesses.ts";
import { builtinCaches } from "../../server/validation.ts";
import { credentialHelper } from "../../server/git-credentials.ts";
import { defaultDefinition } from "../../shared/types.ts";
import { entity } from "../../server/store.ts";
import {
  verifyAdapters,
  claudeCatalogProbe,
  parseClaudeModels,
} from "../../server/harnesses.ts";
import { Terminals } from "../../server/terminal.ts";
import { chromium } from "@playwright/test";
const image = process.env.AGENT_IMAGE || "workspace-agent:local";
test("conflicts can be edited inside the runtime while only the trusted host can stage and finish the merge", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-merge-boundary-"));
  const r = new Runtime({ root, repositoryRoot: root, image }),
    id = "merge-boundary-" + Date.now();
  const definition = { ...defaultDefinition(), image, ports: [] };
  const project = {
    ...entity("merge-project"),
    ownerId: "owner",
    name: "Merge",
    instructions: "",
    documents: [],
    sources: [],
    definition,
    lastInteractionAt: new Date().toISOString(),
  };
  try {
    const initial = await r.initialize(id);
    r.save(id, {
      definition,
      baseRevision: initial,
      revision: initial,
      branch: "workbench/" + id,
      services: [],
      generation: 0,
      status: "new",
    });
    writeFileSync(resolve(r.repo(id), "code.txt"), "base\n");
    const base = await r.checkpoint(id, "Base");
    await r.git(id, ["checkout", "-b", "upstream", base.revision]);
    writeFileSync(resolve(r.repo(id), "code.txt"), "upstream\n");
    const upstream = await r.checkpoint(id, "Upstream");
    await r.git(id, ["checkout", "workbench/" + id]);
    writeFileSync(resolve(r.repo(id), "code.txt"), "session\n");
    const ours = await r.checkpoint(id, "Session");
    const session = {
      ...entity(id),
      projectId: project.id,
      ownerId: "owner",
      title: "Resolve conflicts",
      model: {
        harness: "codex" as const,
        model: "fixture",
        effort: "high" as const,
      },
      readOnly: false,
      writer: null,
      status: "idle" as const,
      lastInteractionAt: new Date().toISOString(),
      panelRevision: 0,
      contextDocumentIds: [],
    };
    await r.prepare(
      session,
      {
        ...entity(id),
        ...r.state(id)!,
        projectId: project.id,
        sessionId: id,
        lastUsedAt: new Date().toISOString(),
      },
      project,
    );
    assert.deepEqual((await r.mergeMain(id, upstream.revision)).conflicts, [
      "code.txt",
    ]);
    const edit = await r.exec(
      id,
      "printf 'resolved both changes\\n' > code.txt",
    );
    assert.equal(edit.code, 0, edit.output);
    const stage = await r.exec(
      id,
      "git -c safe.directory=/repo -C /repo add code.txt",
    );
    assert.notEqual(stage.code, 0);
    assert.match(stage.output, /read-only|Permission denied/i);
    assert.equal(
      (await r.checkpoint(id, "Still unresolved")).revision,
      ours.revision,
    );
    const credentials = await r.exec(
      id,
      'test -z "$DELIVERY_TOKEN" && test -z "$WORKER_TOKEN" && test ! -e /home/agent/.codex/auth.json && test ! -e /home/agent/.claude/.credentials.json',
    );
    assert.equal(credentials.code, 0, credentials.output);
    await r.resolveMergeConflicts(id, ["code.txt"]);
    const merged = await r.checkpoint(id, "Finish merge");
    assert.notEqual(merged.revision, ours.revision);
    assert.equal(await r.mergeHead(id), undefined);
  } finally {
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});
test("an update to main leaves conflicts editable in the runtime, and only the trusted host lands the update", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-follow-boundary-"));
  const r = new Runtime({ root, repositoryRoot: root, image }),
    id = "follow-boundary-" + Date.now();
  const definition = { ...defaultDefinition(), image, ports: [] };
  const project = {
    ...entity("follow-project"),
    ownerId: "owner",
    name: "Follow",
    instructions: "",
    documents: [],
    sources: [],
    definition,
    lastInteractionAt: new Date().toISOString(),
  };
  try {
    const initial = await r.initialize(id);
    r.save(id, {
      definition,
      baseRevision: initial,
      revision: initial,
      branch: "workbench/" + id,
      services: [],
      generation: 0,
      status: "new",
    });
    writeFileSync(resolve(r.repo(id), "code.txt"), "base\n");
    const base = await r.checkpoint(id, "Base");
    r.save(id, { ...r.state(id)!, baseRevision: base.revision });
    await r.git(id, ["checkout", "-b", "upstream", base.revision]);
    writeFileSync(resolve(r.repo(id), "code.txt"), "upstream\n");
    const main = await r.checkpoint(id, "Upstream");
    await r.git(id, ["checkout", "workbench/" + id]);
    writeFileSync(resolve(r.repo(id), "code.txt"), "session\n");
    await r.checkpoint(id, "Session");
    await r.prepare(
      {
        ...entity(id),
        projectId: project.id,
        ownerId: "owner",
        title: "Follow main",
        model: {
          harness: "codex" as const,
          model: "fixture",
          effort: "high" as const,
        },
        readOnly: false,
        writer: null,
        status: "idle" as const,
        lastInteractionAt: new Date().toISOString(),
        panelRevision: 0,
        contextDocumentIds: [],
      },
      {
        ...entity(id),
        ...r.state(id)!,
        projectId: project.id,
        sessionId: id,
        lastUsedAt: new Date().toISOString(),
      },
      project,
    );
    const followed = await r.follow(id, {
      main: main.revision,
      branch: "main",
      conflicts: "resolve",
    });
    assert.equal(followed.status, "conflicted");
    assert.deepEqual(followed.conflicts, ["code.txt"]);
    const edit = await r.exec(id, "printf 'both\\n' > code.txt");
    assert.equal(edit.code, 0, edit.output);
    const stage = await r.exec(
      id,
      "git -c safe.directory=/repo -C /repo add code.txt",
    );
    assert.notEqual(stage.code, 0);
    await r.resolveMergeConflicts(id, ["code.txt"]);
    const landed = await r.finishUpdate(id, "main", followed.pending!, [
      "code.txt",
    ]);
    assert.equal(landed?.baseRevision, main.revision);
    assert.equal(r.state(id)!.baseRevision, main.revision);
    assert.equal(await r.mergeHead(id), undefined);
  } finally {
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});
test("installed Claude reports model versions through initialization without inference or credentials", async () => {
  const result = await command(
    "docker",
    [
      "run",
      "--rm",
      "--init",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,nosuid,noexec,size=128m",
      "-e",
      "HOME=/tmp",
      image,
      "python3",
      "-c",
      claudeCatalogProbe,
    ],
    { timeout: 45_000 },
  );
  assert.equal(result.code, 0, result.stderr);
  const models = parseClaudeModels(result.stdout);
  assert.ok(models.some((model) => /\d+\.\d+/.test(model.name)));
  assert.ok(models.some((model) => model.id === "opus"));
});
// As a turn runs it (server/turn-harness.ts), with a shell for the harness.
const asAgent = (script: string, tmp: string[]) =>
  command(
    "docker",
    [
      "run",
      "--rm",
      "--init",
      "--read-only",
      "--user",
      `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      ...tmp,
      image,
      "sh",
      "-c",
      script,
    ],
    { timeout: 45_000 },
  );
test("the agent's /tmp folder keeps files across containers, executable but without device or setuid powers", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-agent-tmp-"));
  const run = async (script: string) =>
    asAgent(script, [
      "--mount",
      `type=bind,src=${await prepareAgentTmp(root)},dst=/tmp`,
    ]);
  try {
    const listen = `node -e 'require("net").createServer().listen("/tmp/s", () => process.kill(process.pid, "SIGKILL"))'`;
    const first = await run(
      `printf '#!/bin/sh\\necho kept' > /tmp/check && chmod 4755 /tmp/check && { ${listen}; test -S /tmp/s; }`,
    );
    assert.equal(first.code, 0, first.stderr);
    const second = await run(
      "/tmp/check && test ! -e /tmp/s && ! mknod /tmp/null c 1 3 && grep NoNewPrivs /proc/self/status",
    );
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^kept\nNoNewPrivs:\s+1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("everyday tools work in an agent container, in a session's /tmp folder and a review's", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-agent-tools-"));
  const script = `set -eu
test "$(printf 'one\\ntwo\\n' | rg -n tw)" = 2:two
test "$(echo '{"a":[1,2]}' | jq -c .a)" = '[1,2]'
sleep 300 & pid=$!
until ps -p "$pid" -o args= | grep -qx 'sleep 300'; do sleep 0.1; done
test "$(pgrep -xf 'sleep 300')" = "$pid"
pkill -xf 'sleep 300'
! wait "$pid"
free -m | grep -q '^Mem:'
test "$(readlink "$(command -v python)")" = python3
test "$(python --version)" = "$(python3 --version)"
command -v xauth
xvfb-run sh -c 'xauth list "$DISPLAY" | grep -q MIT-MAGIC-COOKIE-1 && echo "display $DISPLAY"'
`;
  try {
    for (const tmp of [
      ["--mount", `type=bind,src=${await prepareAgentTmp(root)},dst=/tmp`],
      ["--tmpfs", projectTmpfs],
    ]) {
      const result = await asAgent(script, tmp);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^display :\d+$/m);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("Vite hot reload observes atomic editor saves through a warm runtime", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-vite-"));
  const r = new Runtime({ root, repositoryRoot: root, image }),
    id = "vite-" + Date.now();
  const definition = {
    ...defaultDefinition(),
    setup: "npm install",
    start: "npm run dev",
    previewAlwaysOn: true,
    test: "",
    ports: [5173],
  };
  const project = {
    ...entity("vite-project"),
    ownerId: "owner",
    name: "Vite",
    instructions: "",
    documents: [],
    sources: [],
    definition,
    lastInteractionAt: new Date().toISOString(),
  };
  const session = {
    ...entity(id),
    ownerId: "owner",
    projectId: project.id,
    title: "Vite",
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
  };
  const environment = {
    ...entity(id),
    projectId: project.id,
    sessionId: id,
    status: "new" as const,
    definition,
    branch: "workbench/" + id,
    services: [],
    generation: 0,
    lastUsedAt: new Date().toISOString(),
  };
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await r.initialize(id);
    writeFileSync(
      resolve(r.repo(id), "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        scripts: { dev: "vite --host 0.0.0.0 --port 5173" },
        devDependencies: { vite: "7.3.6" },
      }),
    );
    writeFileSync(
      resolve(r.repo(id), "index.html"),
      "<h1>Initial warm preview</h1>",
    );
    const state = await r.prepare(session, environment, project);
    browser = await chromium.launch();
    const page = await browser.newPage();
    let connected = false;
    page.on("websocket", (socket) =>
      socket.on("framereceived", (frame) => {
        try {
          if (JSON.parse(String(frame.payload)).type === "connected")
            connected = true;
        } catch {}
      }),
    );
    await page.goto(state.services[0].target);
    await eventually(async () => connected, "actual Vite HMR connection");
    const before = await r.docker([
      "inspect",
      "--format",
      "{{.Id}}",
      r.name(id),
    ]);
    const file = await r.read(id, "index.html");
    await r.write(
      id,
      "index.html",
      "<h1>Updated warm preview</h1>",
      file.version,
    );
    await eventually(
      async () =>
        (await page.locator("h1").textContent()) === "Updated warm preview",
      "Vite reload following atomic save",
    );
    assert.equal(
      await r.docker(["inspect", "--format", "{{.Id}}", r.name(id)]),
      before,
    );
  } finally {
    await browser?.close();
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});
async function eventually(fn: () => Promise<boolean>, label: string) {
  for (let n = 0; n < 80; n++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out: ${label}`);
}
async function cleanup(runtime: Runtime, ids: string[]) {
  for (const id of ids) {
    for (const suffix of ["runtime", "db", "cache"])
      await command("docker", ["rm", "-f", runtime.name(id, suffix)]);
    await command("docker", ["network", "rm", runtime.name(id, "network")]);
    for (const suffix of ["data-postgres", "data-redis"])
      await command("docker", ["volume", "rm", runtime.name(id, suffix)]);
  }
  // Project caches of these fixtures; one still in use is removed later.
  for (const project of [
    "project",
    "refresh-project",
    "vite-project",
    "merge-project",
  ])
    for (const { name: cache } of builtinCaches)
      await command("docker", [
        "volume",
        "rm",
        `workbench-cache-${project}-${cache}`,
      ]);
}
test("installed native providers accept the execution flags", async () => {
  await verifyAdapters(image);
});
test("executables planted in the toolchains cache replace neither the harness nor the image's commands", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-planted-"));
  const r = new Runtime({ root, repositoryRoot: root, image });
  const volume = `workbench-planted-${Date.now()}`;
  const cache = "/var/cache/workbench/toolchains";
  const run = (args: string[], ...options: string[]) =>
    command("docker", [
      "run",
      "--rm",
      "--network=none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,noexec,size=64m",
      "-e",
      "HOME=/tmp",
      "--mount",
      `type=volume,src=${volume},dst=${cache}`,
      ...options,
      image,
      ...args,
    ]);
  try {
    // Repository code can write into the cache as a setup script would. Each
    // planted command only records that it ran; the last is the cache's own.
    const names = [
      "codex",
      "claude",
      "agy",
      "node",
      "git",
      "bash",
      "python3",
      "workbench-toolchain-probe",
    ];
    const planted = await run(
      [
        "sh",
        "-c",
        `mkdir -p ${cache}/bin && chmod 777 ${cache} && for n in ${names.join(" ")}; do printf '#!/bin/sh\\ntouch ${cache}/ran-%s\\n' "$n" > ${cache}/bin/$n && chmod 755 ${cache}/bin/$n; done`,
      ],
      "--user",
      "0",
    );
    assert.equal(planted.code, 0, planted.stderr);
    const path = await r.pathArgs(image);
    for (const harness of harnessIds) {
      const version = await run(
        [...harnesses[harness].command, "--version"],
        ...path,
      );
      assert.equal(version.code, 0, version.stderr);
    }
    const shell = await run(
      [
        "sh",
        "-c",
        "git --version && node -v && python3 -V && bash -c : && workbench-toolchain-probe",
      ],
      ...path,
    );
    assert.equal(shell.code, 0, shell.stderr);
    const ran = await run(["sh", "-c", `ls ${cache}`]);
    assert.deepEqual(
      ran.stdout.split("\n").filter((f) => f.startsWith("ran-")),
      ["ran-workbench-toolchain-probe"],
    );
  } finally {
    await command("docker", ["volume", "rm", "-f", volume]);
    rmSync(root, { recursive: true, force: true });
  }
});
test("credential helper works with noexec /tmp and leaves credentials outside the repository", async () => {
  const r = await command("docker", [
    "run",
    "--rm",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--tmpfs",
    "/tmp:rw,nosuid,noexec,size=64m",
    "-e",
    "HOME=/tmp",
    "-e",
    "DELIVERY_TOKEN=fixture-secret",
    image,
    "bash",
    "-eu",
    "-c",
    `export GIT_TERMINAL_PROMPT=0\nprintf 'protocol=https\\nhost=github.com\\n\\n' | git -c credential.helper= -c 'credential.helper=${credentialHelper}' credential fill\n! test -e /tmp/askpass\n`,
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /password=fixture-secret/);
});
test("warm preview, PostgreSQL data, isolated parallel sessions, sleep/resume and runtime credential boundaries", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-container-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    ids = ["acceptance-" + Date.now(), "parallel-" + Date.now()];
  try {
    const definition = JSON.parse(
      readFileSync("examples/database.environment.json", "utf8"),
    );
    definition.image = image;
    definition.previewAlwaysOn = true;
    // Disposable fixtures exercise container restarts, not host power loss.
    // Avoid slow initdb fsyncs through the nested engine's overlay filesystem.
    definition.services[0].environment.POSTGRES_INITDB_ARGS = "--no-sync";
    const project = {
      ...entity("project"),
      ownerId: "owner",
      name: "Acceptance",
      instructions: "",
      documents: [],
      sources: [],
      definition,
      lastInteractionAt: new Date().toISOString(),
    };
    const states = [];
    for (const id of ids) {
      await r.initialize(id);
      cpSync("examples/database", r.repo(id), { recursive: true });
      const session = {
        ...entity(id),
        ownerId: "owner",
        projectId: "project",
        title: "Acceptance",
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
      };
      const environment = {
        ...entity(id),
        projectId: "project",
        sessionId: id,
        status: "new" as const,
        definition,
        branch: "workbench/" + id,
        services: [],
        lastUsedAt: new Date().toISOString(),
        generation: 0,
      };
      states.push(await r.prepare(session, environment, project));
    }
    const first = states[0].services[0].target,
      second = states[1].services[0].target;
    await eventually(async () => {
      try {
        return (await fetch(first + "/api/notes")).ok;
      } catch {
        return false;
      }
    }, "first preview");
    await eventually(async () => {
      try {
        return (await fetch(second + "/api/notes")).ok;
      } catch {
        return false;
      }
    }, "parallel preview");
    await fetch(first + "/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Persistent feedback" }),
    });
    assert.equal((await (await fetch(first + "/api/notes")).json()).length, 1);
    assert.equal((await (await fetch(second + "/api/notes")).json()).length, 0);
    const before = await r.docker([
      "inspect",
      "--format",
      "{{.Id}}",
      r.name(ids[0]),
    ]);
    const file = await r.read(ids[0], "server.js");
    await r.write(
      ids[0],
      "server.js",
      file.content.replace(
        "res.end('Session notes')",
        "res.end('Revised notes')",
      ),
      file.version,
    );
    await eventually(async () => {
      try {
        return (
          (await (await fetch(first + "/api/title")).text()) === "Revised notes"
        );
      } catch {
        return false;
      }
    }, "warm code reload");
    assert.equal(
      await r.docker(["inspect", "--format", "{{.Id}}", r.name(ids[0])]),
      before,
    );
    const environment = await r.docker([
      "inspect",
      "--format",
      "{{json .Config.Env}}",
      r.name(ids[0]),
    ]);
    assert.ok(
      !/WORKER_TOKEN|DELIVERY_TOKEN|CODEX_AUTH|CLAUDE_CREDENTIALS/.test(
        environment,
      ),
    );
    const mounts = await r.docker([
      "inspect",
      "--format",
      "{{json .Mounts}}",
      r.name(ids[0]),
    ]);
    assert.ok(!mounts.includes("docker.sock"));
    assert.ok(!mounts.includes("/agent-homes/"));
    const probe = await r.exec(
      ids[0],
      "test ! -S /var/run/docker.sock && test ! -e /home/agent/.codex/auth.json && test ! -e /home/agent/.claude/.credentials.json && ! touch /repo/.git/credential-probe",
    );
    assert.equal(probe.code, 0, probe.output);
    const testResult = await r.exec(ids[0], "npm test");
    assert.equal(testResult.code, 0, testResult.output);
    await r.sleep(ids[0]);
    assert.equal(r.state(ids[0])?.status, "sleeping");
    const existing = r.state(ids[0])!;
    const s = {
      ...entity(ids[0]),
      ownerId: "owner",
      projectId: "project",
      title: "A",
      status: "idle" as const,
      model: {
        harness: "codex" as const,
        model: "test",
        effort: "high" as const,
      },
      readOnly: false,
      writer: null,
      lastInteractionAt: new Date().toISOString(),
      panelRevision: 0,
      contextDocumentIds: [],
    };
    const resumed = await r.prepare(
      s,
      {
        ...entity(ids[0]),
        ...existing,
        projectId: "project",
        sessionId: ids[0],
        lastUsedAt: new Date().toISOString(),
      },
      project,
    );
    assert.equal(
      (await fetch(resumed.services[0].target + "/api/notes")).status,
      200,
      "ready means the HTTP application is already available",
    );
    assert.equal(
      (await (await fetch(resumed.services[0].target + "/api/notes")).json())
        .length,
      1,
    );
    await r.configure(ids[0], {
      ...existing.definition,
      variables: { ...existing.definition.variables, APP_REVISION: "changed" },
    });
    // A stale PID from a destroyed container must not suppress its new preview.
    writeFileSync(resolve(r.directory(ids[0]), "logs", "preview.pid"), "2");
    const replaced = await r.prepare(
      s,
      {
        ...entity(ids[0]),
        ...existing,
        projectId: "project",
        sessionId: ids[0],
        lastUsedAt: new Date().toISOString(),
      },
      project,
    );
    assert.equal(
      (await fetch(replaced.services[0].target + "/api/notes")).status,
      200,
    );
    assert.equal(
      (await (await fetch(replaced.services[0].target + "/api/notes")).json())
        .length,
      1,
    );
    assert.notEqual(
      await r.docker(["inspect", "--format", "{{.Id}}", r.name(ids[0])]),
      before,
    );
  } finally {
    await cleanup(r, ids);
    rmSync(root, { recursive: true, force: true });
  }
});
test("terminal shell survives reconnect and manual release terminates it", async () => {
  const { WebSocket, WebSocketServer } = await import("ws");
  const { createServer } = await import("node:http");
  const root = mkdtempSync(resolve(tmpdir(), "workbench-terminal-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    id = "terminal-" + Date.now(),
    terminals = new Terminals(r);
  const server = createServer(),
    sockets = new WebSocketServer({ server });
  try {
    const definition = { ...defaultDefinition(), image, ports: [] };
    const project = {
      ...entity("project"),
      ownerId: "owner",
      name: "Shell",
      instructions: "",
      documents: [],
      sources: [],
      definition,
      lastInteractionAt: new Date().toISOString(),
    };
    const s = {
      ...entity(id),
      ownerId: "owner",
      projectId: "project",
      title: "Shell",
      status: "paused" as const,
      model: {
        harness: "codex" as const,
        model: "fixture",
        effort: "high" as const,
      },
      readOnly: false,
      writer: "owner" as const,
      lastInteractionAt: new Date().toISOString(),
      panelRevision: 0,
      contextDocumentIds: [],
    };
    const environment = {
      ...entity(id),
      projectId: "project",
      sessionId: id,
      status: "new" as const,
      definition,
      branch: "workbench/" + id,
      services: [],
      lastUsedAt: new Date().toISOString(),
      generation: 0,
    };
    await r.checkout(s, environment);
    assert.notEqual((await command("docker", ["inspect", r.name(id)])).code, 0);
    await r.prepareManual({ session: s, environment, project });
    sockets.on("connection", (ws) => terminals.attach(id, ws));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address() as { port: number };
    let output = "";
    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}`);
      ws.on("message", (d) => (output += d.toString()));
      await new Promise<void>((done, reject) => {
        ws.on("open", done);
        ws.on("error", reject);
      });
      return ws;
    };
    const first = await connect();
    first.send(
      JSON.stringify({ input: "export WORKBENCH_SHELL_MARKER=persistent\r" }),
    );
    await eventually(
      async () => output.includes("persistent"),
      "terminal command",
    );
    first.close();
    await new Promise((r) => setTimeout(r, 150));
    const second = await connect();
    second.send(JSON.stringify({ cols: 90, rows: 30 }));
    second.send(
      JSON.stringify({
        input: 'printf "RESULT:%s\\n" "$WORKBENCH_SHELL_MARKER"\r',
      }),
    );
    await eventually(
      async () => output.includes("RESULT:persistent"),
      "reconnected shell state",
    );
    await terminals.close(id);
    assert.equal(terminals.active(id), false);
    assert.match(
      (await r.logs(id)).find((x) => x.name === "terminal.log")?.content || "",
      /RESULT:persistent/,
    );
  } finally {
    await terminals.stop();
    for (const ws of sockets.clients) ws.terminate();
    await new Promise<void>((done) => sockets.close(() => done()));
    server.close();
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("refresh-only changes are validated during preparation in a running container", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-refresh-config-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    id = "refresh-config-" + Date.now();
  try {
    const definition = {
      ...defaultDefinition(),
      image,
      ports: [],
      setup: "printf retained >> setup-marker",
      start: "sleep infinity",
      refresh: "true",
    };
    const target = {
      session: { id } as any,
      environment: { definition, branch: "workbench/" + id } as any,
      project: { id: "refresh-project", sources: [] } as any,
    };
    const initial = await r.prepareChecked(target);
    assert.equal(initial.error, undefined);
    assert.equal(initial.state.status, "ready");
    const container = await r.docker([
      "inspect",
      "--format",
      "{{.Id}}",
      r.name(id),
    ]);
    await r.configure(id, {
      ...definition,
      refresh: "echo broken-refresh >&2; exit 1",
    });
    const failed = await r.prepareChecked(target);
    assert.equal(failed.state.status, "failed");
    assert.equal(r.state(id)?.status, "failed");
    assert.match(failed.error!, /Preview rebuild failed:[\s\S]*broken-refresh/);
    await r.configure(id, {
      ...definition,
      refresh: "printf validated > refresh-marker",
    });
    const recovered = await r.prepareChecked(target);
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.state.status, "ready");
    assert.equal(
      readFileSync(resolve(r.repo(id), "refresh-marker"), "utf8"),
      "validated",
    );
    assert.equal(
      readFileSync(resolve(r.repo(id), "setup-marker"), "utf8"),
      "retained",
    );
    assert.equal(recovered.state.generation, initial.state.generation);
    assert.equal(
      await r.docker(["inspect", "--format", "{{.Id}}", r.name(id)]),
      container,
    );
  } finally {
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("programs built in /tmp run in the runtime, through setup, commands and the validation that proves definitions", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-exec-tmp-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    id = "exec-tmp-" + Date.now();
  // What toolchains do: write a program to the temporary folder and run it.
  const buildAndRun =
    'd=$(mktemp -d) && printf "#!/bin/sh\\necho built-and-ran\\n" > "$d/a.test" && chmod +x "$d/a.test" && "$d/a.test" && cp /bin/true "$d/true" && "$d/true"';
  try {
    const definition = {
      ...defaultDefinition(),
      image,
      ports: [],
      setup: buildAndRun,
      start: "",
      test: `grep ' /tmp ' /proc/mounts | grep -v noexec | grep -q nosuid && ${buildAndRun}`,
    };
    const prepared = await r.prepareChecked({
      session: { id } as any,
      environment: { definition, branch: "workbench/" + id } as any,
      project: { id: "exec-tmp-project", sources: [] } as any,
    });
    assert.equal(prepared.error, undefined);
    const run = await r.exec(id, buildAndRun);
    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /built-and-ran/);
    const validation = await r.validate(id);
    assert.equal(validation.status, "passed", validation.output);
  } finally {
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("compiled preview refresh serves edited source without recreating runtime or development data", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-compiled-")),
    r = new Runtime({ root, repositoryRoot: root, image }),
    id = "compiled-" + Date.now();
  try {
    const definition = {
      ...defaultDefinition(),
      start: "exec python3 -u server.py",
      previewAlwaysOn: true,
      refresh:
        "test ! -e tmp/refresh-failure && mkdir -p tmp && cp label.txt tmp/compiled && printf x >> tmp/build-count",
      setup: "",
      test: "",
    };
    const project = {
      ...entity("project"),
      sources: [],
      definition,
    } as any;
    await r.initialize(id);
    writeFileSync(resolve(r.repo(id), ".gitignore"), "tmp/\n");
    writeFileSync(resolve(r.repo(id), "label.txt"), "Online only");
    writeFileSync(
      resolve(r.repo(id), "server.py"),
      "from http.server import BaseHTTPRequestHandler,HTTPServer\ntext=open('tmp/compiled','rb').read()\nclass Handler(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200);self.end_headers();self.wfile.write(text)\nHTTPServer(('0.0.0.0',5173),Handler).serve_forever()\n",
    );
    const session = {
      id,
      projectId: "project",
      sourceId: undefined,
    } as any;
    const environment = { definition, branch: "workbench/" + id } as any;
    const state = await r.prepare(session, environment, project);
    const target = state.services[0].target;
    const container = await r.docker([
      "inspect",
      "--format",
      "{{.Id}}",
      r.name(id),
    ]);
    assert.equal(await (await fetch(target)).text(), "Online only");
    writeFileSync(resolve(r.repo(id), "tmp", "development-data"), "retain me");
    const file = await r.read(id, "label.txt");
    await r.write(id, "label.txt", "Online", file.version);
    assert.equal(await (await fetch(target)).text(), "Online only");
    const refreshed = await r.refreshPreview(id);
    assert.equal(await (await fetch(target)).text(), "Online");
    assert.ok(refreshed.previewRevision);
    assert.equal(
      readFileSync(resolve(r.repo(id), "tmp", "development-data"), "utf8"),
      "retain me",
    );
    assert.equal(
      await r.docker(["inspect", "--format", "{{.Id}}", r.name(id)]),
      container,
    );
    const count = readFileSync(
      resolve(r.repo(id), "tmp", "build-count"),
      "utf8",
    );
    await r.checkpoint(id, "After changes", "Rename label");
    await r.refreshPreview(id); // A checkpoint does not cause another rebuild.
    assert.equal(
      readFileSync(resolve(r.repo(id), "tmp", "build-count"), "utf8"),
      count,
    );
    await r.configure(id, { ...definition, refresh: "false" });
    const failed = await r.prepareChecked({ session, environment, project });
    assert.equal(failed.state.status, "failed");
    assert.equal(r.state(id)?.status, "failed");
    assert.match(failed.error!, /Preview rebuild failed/);
    await r.configure(id, definition);
    const recovered = await r.prepareChecked({ session, environment, project });
    assert.equal(recovered.error, undefined);
    assert.equal(recovered.state.status, "ready");
    assert.equal(await (await fetch(target)).text(), "Online");
    assert.equal(
      await r.docker(["inspect", "--format", "{{.Id}}", r.name(id)]),
      container,
    );
    assert.equal(
      readFileSync(resolve(r.repo(id), "tmp", "development-data"), "utf8"),
      "retain me",
    );
    writeFileSync(resolve(r.repo(id), "tmp", "refresh-failure"), "fail");
    await assert.rejects(r.refreshPreview(id, true), /Preview rebuild failed/);
    assert.equal(await (await fetch(target)).text(), "Online");
  } finally {
    await cleanup(r, [id]);
    rmSync(root, { recursive: true, force: true });
  }
});
