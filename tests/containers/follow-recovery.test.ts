import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Runtime } from "../../server/runtime.ts";
import { command } from "../../server/execution.ts";
import { fixedAccess, forgetRemoteHeads } from "../../server/sources.ts";
import { sourceFor } from "../source-fixture.ts";
import { definitionHash } from "../../server/follow-machine.ts";
import {
  runOperation,
  type EnvironmentDeps,
} from "../../server/worker-environment.ts";
import { entity } from "../../server/store.ts";
import {
  defaultDefinition,
  type Environment,
  type Project,
  type Session,
} from "../../shared/types.ts";
import { crashDuringUpdate, type CrashPoint } from "../update-crash.ts";

const image = process.env.AGENT_IMAGE || "workspace-agent:local";

/**
 * A session with its own work in a running runtime, whose setup prints the
 * manifest it saw and a nonce (so a rerun is visible), and main moved under
 * it: merged with a conflict, or force-pushed. Both change package.json.
 */
async function scenario(at: CrashPoint) {
  forgetRemoteHeads();
  const root = mkdtempSync(resolve(tmpdir(), "workbench-follow-crash-"));
  const id = `follow-crash-${at}-${Date.now()}`;
  const source = resolve(root, "source"),
    remote = resolve(root, "remote.git");
  mkdirSync(source);
  const git = async (args: string[], cwd = source) => {
    const r = await command(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        ...args,
      ],
      { cwd },
    );
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = async (files: Record<string, string>, message: string) => {
    for (const [file, content] of Object.entries(files))
      writeFileSync(resolve(source, file), content);
    await git(["add", "."]);
    await git(["commit", "-m", message]);
  };
  await git(["init", "-b", "main"]);
  await commit({ "code.txt": "base\n", "package.json": "{}\n" }, "Initial");
  await git(["clone", "--bare", source, remote]);
  const definition = {
    ...defaultDefinition(),
    image,
    ports: [],
    start: "",
    test: "",
    setup: "cat package.json; head -c 8 /proc/sys/kernel/random/uuid; echo",
  };
  const project: Project = {
    ...entity("follow-crash-project"),
    ownerId: "owner",
    name: "Follow crash",
    instructions: "",
    documents: [],
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: pathToFileURL(remote).href,
      },
    ],
    definition,
    lastInteractionAt: new Date().toISOString(),
  };
  const config = { root, repositoryRoot: root, image };
  const r = new Runtime(config);
  const base = await r.initialize(id, sourceFor(r, project));
  r.save(id, {
    definition,
    baseRevision: base,
    revision: base,
    branch: `workbench/${id}`,
    services: [],
    generation: 0,
    status: "new",
  });
  const session = {
    ...entity(id),
    ownerId: "owner",
    projectId: project.id,
    sourceId: "repo",
    title: "Follow crash",
    status: "idle",
    model: { harness: "codex", model: "fixture", effort: "high" },
    readOnly: false,
    writer: null,
    lastInteractionAt: new Date().toISOString(),
    panelRevision: 0,
    contextDocumentIds: [],
  } as Session;
  const environment = (): Environment => ({
    ...entity(id),
    projectId: project.id,
    sessionId: id,
    ...r.state(id)!,
    definitionBasis: definitionHash(definition),
    lastUsedAt: new Date().toISOString(),
  });
  const setupLog = () =>
    readFileSync(resolve(r.directory(id), "logs", "setup.log"), "utf8");
  const read = (file: string) =>
    readFileSync(resolve(r.repo(id), file), "utf8");
  const head = () => r.git(id, ["rev-parse", "HEAD"]);
  // A rewritten main needs a base the rewrite drops.
  if (at === "replay") {
    await commit({ "old.txt": "rewritten away\n" }, "Old");
    await git(["push", remote, "main"]);
    await r.git(id, ["fetch", remote, "main"]);
    const old = await git(["rev-parse", "HEAD"]);
    await r.git(id, ["merge", "--ff-only", old]);
    r.save(id, { ...r.state(id)!, baseRevision: old, revision: old });
  }
  await r.prepare(session, environment(), project);
  assert.equal(r.state(id)!.status, "ready");
  // The session's own work.
  writeFileSync(resolve(r.repo(id), "feature.txt"), "mine\n");
  writeFileSync(resolve(r.repo(id), "code.txt"), "ours\n");
  const own = (await r.checkpoint(id, "Change", "Own work")).revision;
  const oldBase = r.state(id)!.baseRevision!;
  if (at === "merge") {
    await commit({ "package.json": '{"name":"next"}\n' }, "Dependencies");
    await commit({ "code.txt": "theirs\n" }, "Theirs");
    await git(["push", remote, "main"]);
  } else {
    await git(["reset", "--hard", "HEAD~1"]);
    await commit({ "package.json": '{"name":"next"}\n' }, "Rewritten");
    await git(["push", "--force", remote, "main"]);
  }
  forgetRemoteHeads();
  return {
    root,
    id,
    config,
    r,
    project,
    session,
    environment,
    setupLog,
    read,
    head,
    own,
    oldBase,
  };
}

/** A restarted worker's wake: the real prepare operation, following main. */
async function wake(s: Awaited<ReturnType<typeof scenario>>) {
  const runtime = new Runtime(s.config);
  const calls: { name: string; body: any }[] = [];
  const deps = {
    runtime,
    terminals: { close: async () => {} },
    app: async (name: string, body: unknown) => {
      calls.push({ name, body });
      return { ok: true };
    },
    access: fixedAccess(),
    interruptSession: async () => {},
  } as unknown as EnvironmentDeps;
  await runOperation(deps, {
    operation: {
      ...entity("wake"),
      projectId: s.project.id,
      sessionId: s.id,
      kind: "prepare",
      input: {},
      status: "running",
      leaseToken: "lease",
    },
    session: s.session,
    project: s.project,
    environment: s.environment(),
    // A wake follows clean merges only; conflicts wait for a Build turn.
    follow: { code: "follow", conflicts: "defer" },
  });
  const done = calls.find((c) => c.name === "operationComplete")!.body;
  return { runtime, done };
}

async function cleanup(runtime: Runtime, id: string) {
  await command("docker", ["rm", "-f", runtime.name(id)]);
  await command("docker", ["network", "rm", runtime.name(id, "network")]);
}

for (const at of ["merge", "replay"] as const)
  test(`a worker killed during a ${at === "merge" ? "conflicted merge" : "rewritten-main replay"} is recovered at the next wake, keeping the session's work and rerunning setup`, async () => {
    const s = await scenario(at);
    try {
      const before = s.setupLog();
      assert.match(before, /^\{\}/);
      const crashed = await crashDuringUpdate({
        config: s.config,
        target: {
          session: { ...s.session, writer: "agent" },
          project: s.project,
          environment: s.environment(),
          follow: { code: "follow", conflicts: "resolve" },
        },
        at,
      });
      assert.equal(crashed.signal, "SIGKILL", crashed.output);
      assert.ok(s.r.savedUpdate(s.id), "the crash left no update record");
      const { runtime, done } = await wake(s);
      assert.equal(done.status, "succeeded", JSON.stringify(done));
      assert.equal(runtime.state(s.id)!.status, "ready");
      // The session's own work is in the checkout, never a half-applied update.
      assert.equal(s.read("feature.txt"), "mine\n");
      assert.equal(await s.head(), s.own);
      // Setup reran, since the update moved the manifest it may have read.
      const after = s.setupLog();
      assert.notEqual(after, before, "setup did not rerun");
      assert.equal(
        existsSync(resolve(runtime.directory(s.id), "setup.stale")),
        false,
      );
      assert.equal(
        existsSync(resolve(runtime.directory(s.id), "setup.update")),
        false,
      );
      if (at === "merge") {
        // The conflicted merge waits for the next Build turn, which owns it.
        assert.equal(done.follow?.status, "conflicted", JSON.stringify(done));
        assert.deepEqual(done.follow?.conflictPaths, ["code.txt"]);
        assert.match(after, /"next"/);
        assert.ok(runtime.savedUpdate(s.id));
        // That turn resolves it; the update lands with the session's work.
        writeFileSync(resolve(runtime.repo(s.id), "code.txt"), "both\n");
        await runtime.resolveMergeConflicts(s.id, ["code.txt"]);
        const landed = await runtime.finishUpdate(
          s.id,
          "main",
          runtime.savedUpdate(s.id)!,
          ["code.txt"],
        );
        assert.match(landed?.label ?? "", /^Updated to main /);
        assert.equal(runtime.savedUpdate(s.id), undefined);
        assert.equal(s.read("feature.txt"), "mine\n");
        assert.equal(s.read("package.json"), '{"name":"next"}\n');
      } else {
        // Rolled back to the session's head and base; a wake never
        // replays, so the rewritten main waits for a Build turn.
        assert.equal(done.follow?.status, "rewritten", JSON.stringify(done));
        assert.equal(runtime.state(s.id)!.baseRevision, s.oldBase);
        assert.equal(runtime.savedUpdate(s.id), undefined);
        assert.equal(s.read("code.txt"), "ours\n");
        assert.match(after, /^\{\}/);
      }
    } finally {
      await cleanup(s.r, s.id);
      rmSync(s.root, { recursive: true, force: true });
    }
  });
