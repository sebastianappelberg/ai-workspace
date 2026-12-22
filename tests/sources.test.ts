// Project sources as the worker reaches them (server/sources.ts): access per
// source and per use, answered by the application, and a layer above the
// transport that needs no Git remote, which a file source's bridge relies on.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { appCalls } from "../server/protocol.ts";
import { Runtime } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { integrateMain, publishMain } from "../server/main-delivery.ts";
import {
  gitTransport,
  type AccessProvider,
  type SourceTransport,
} from "../server/sources.ts";
import type { GitHubConnection } from "../server/github.ts";
import type { DeliveryTarget } from "../server/protocol.ts";
import { defaultDefinition, type Project } from "../shared/types.ts";

const project = (id: string, sources: Project["sources"]) => ({
  ...entity("project"),
  id,
  ownerId: "owner",
  name: id,
  instructions: "",
  documents: [],
  sources,
  definition: { ...defaultDefinition(), ports: [] },
  lastInteractionAt: new Date().toISOString(),
});

test("the application answers access to a project's own source, and to nothing else", async () => {
  const store = new Store();
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: "/tmp/test-sources",
    workerToken: "sources-worker",
  };
  const github = {
    status: () => ({ status: "connected", login: "owner" }),
    token: async () => "fixture-source-credential",
  } as unknown as GitHubConnection;
  const app = createApp(store, config, { call: async () => ({}) }, github);
  store.put(
    "projects",
    project("shop", [
      {
        id: "web",
        name: "owner/web",
        profile: "git_source",
        remote: "https://github.com/owner/web",
      },
    ]),
  );
  store.put("projects", project("blog", []));
  const ask = async (projectId: string, body: unknown) => {
    const r = await app.request(
      config.origin +
        "/api/worker" +
        appCalls.sourceAccess.path.replace(":id", projectId),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.workerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    return { status: r.status, body: (await r.json()) as any };
  };
  for (const access of ["read", "write"])
    assert.deepEqual(await ask("shop", { sourceId: "web", access }), {
      status: 200,
      body: { token: "fixture-source-credential" },
    });
  // Another project's source, an unknown one, and an unknown project.
  for (const [projectId, sourceId] of [
    ["blog", "web"],
    ["shop", "missing"],
    ["gone", "web"],
  ]) {
    const refused = await ask(projectId, { sourceId, access: "read" });
    assert.equal(refused.status, 404, `${projectId}/${sourceId}`);
    assert.doesNotMatch(JSON.stringify(refused.body), /fixture-source/);
  }
  assert.equal((await ask("shop", { sourceId: "web" })).status, 400);
});

test("a Git source asks for access per use, and again only before its token expires", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-access-"));
  const runtime = new Runtime({
    root: dir.path,
    repositoryRoot: dir.path,
    image: "unused",
  });
  const asked: string[] = [];
  let expiresAt: string | undefined;
  const provider: AccessProvider = async (target, access) => {
    asked.push(`${target.projectId}/${target.sourceId}:${access}`);
    return { token: `token-${asked.length}`, expiresAt };
  };
  const target = { projectId: "p", sourceId: "s", remote: "remote" };
  const source = gitTransport(runtime, target, provider);
  assert.equal(await source.access("read"), "token-1");
  assert.equal(await source.access("read"), "token-1");
  assert.equal(await source.access("write"), "token-2");
  assert.deepEqual(asked, ["p/s:read", "p/s:write"]);
  // An expiring token is asked for again shortly before it stops working.
  expiresAt = new Date(Date.now() + 30_000).toISOString();
  const expiring = gitTransport(runtime, target, provider);
  assert.equal(await expiring.access("read"), "token-3");
  assert.equal(await expiring.access("read"), "token-4");
  expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const lasting = gitTransport(runtime, target, provider);
  assert.equal(await lasting.access("read"), "token-5");
  assert.equal(await lasting.access("read"), "token-5");
  // Remote Git gets the read token for reads and the write token for pushes.
  const seen: { verb: string; token?: string }[] = [];
  runtime.run = async (_exe, args, options) => {
    const verb = args.find((a) => ["ls-remote", "push"].includes(a));
    if (verb) seen.push({ verb, token: options?.env?.DELIVERY_TOKEN });
    return { code: 0, stdout: "ref: refs/heads/main\tHEAD\n", stderr: "" };
  };
  await source.head(dir.path);
  await source.push(dir.path, dir.path, "a".repeat(40), "main");
  assert.deepEqual(seen, [
    { verb: "ls-remote", token: "token-1" },
    { verb: "push", token: "token-2" },
  ]);
});

/**
 * A source that isn't a Git remote: a local bare repository standing in for
 * a file source's bridge, reached with no remote Git and no token.
 */
function directorySource(
  runtime: Runtime,
  dir: string,
  calls: string[],
): SourceTransport {
  const bare = (args: string[]) =>
    command("git", ["--git-dir", dir, ...args]).then((r) => {
      assert.equal(r.code, 0, r.stderr);
      return r.stdout.trim();
    });
  return {
    target: {
      projectId: "notes",
      sourceId: "vault",
      remote: String.raw`C:\work\notes #1\vault.git`,
    },
    access: async () => undefined,
    async head() {
      calls.push("head");
      const branch =
        (await bare(["symbolic-ref", "--short", "HEAD"])) || "main";
      return { branch, revision: await bare(["rev-parse", branch]) };
    },
    async mirror(fn) {
      calls.push("mirror");
      return fn(dir);
    },
    async fetch(_home, gitDir, branch, ref) {
      calls.push("fetch");
      const r = await runtime.run("git", [
        "--git-dir",
        gitDir,
        "fetch",
        "--no-tags",
        dir,
        `+refs/heads/${branch}:${ref}`,
      ]);
      assert.equal(r.code, 0, r.stderr);
    },
    async push(_home, gitDir, revision, branch) {
      calls.push("push");
      const r = await runtime.run("git", [
        "--git-dir",
        gitDir,
        "push",
        dir,
        `${revision}:refs/heads/${branch}`,
      ]);
      return r.code ? { ok: false, error: r.stderr } : { ok: true };
    },
    observe() {},
    forget() {},
  };
}

test("a session clones, integrates and merges through a transport that isn't a Git remote", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-src-"));
  const root = rootDir.path;
  const work = resolve(root, "work"),
    vault = resolve(root, "vault.git");
  mkdirSync(work);
  const git = async (args: string[], cwd = work) => {
    const r = await command(
      "git",
      ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args],
      { cwd },
    );
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  await git(["init", "-b", "main"]);
  writeFileSync(resolve(work, "note.md"), "# Note\n");
  await git(["add", "."]);
  await git(["commit", "-m", "Initial"]);
  await git(["clone", "--bare", work, vault]);
  const runtime = new Runtime({ root, repositoryRoot: root, image: "unused" });
  // No Git call may reach out to the source: everything goes through it.
  const runner = runtime.run;
  runtime.run = async (exe, args, options) => {
    assert.ok(
      !args.includes("ls-remote") &&
        !args.some((a) => a === pathToFileURL(vault).href),
      args.join(" "),
    );
    return runner(exe, args, options);
  };
  const calls: string[] = [];
  const source = directorySource(runtime, vault, calls);
  const base = await runtime.initialize("session", source);
  assert.equal(
    await runtime.git("session", ["config", "--get", "remote.origin.url"]),
    source.target.remote,
  );
  runtime.save("session", {
    definition: { ...defaultDefinition(), ports: [] },
    baseRevision: base,
    revision: base,
    branch: "workbench/session",
    services: [],
    generation: 0,
    status: "ready",
  });
  writeFileSync(resolve(runtime.repo("session"), "idea.md"), "An idea\n");
  await runtime.checkpoint("session", "Add an idea");
  // The source moves meanwhile, as a phone's edit would.
  writeFileSync(resolve(work, "phone.md"), "From the phone\n");
  await git(["add", "."]);
  await git(["commit", "-m", "Phone"]);
  await git(["push", vault, "main"]);
  const p = project("notes", []);
  const target: DeliveryTarget = {
    project: p,
    session: {
      ...entity("session"),
      id: "session",
      ownerId: "owner",
      projectId: p.id,
      sourceId: "vault",
      title: "Ideas",
      status: "working",
      model: { harness: "codex", model: "test", effort: "high" },
      readOnly: false,
      writer: "agent",
      lastInteractionAt: new Date().toISOString(),
      panelRevision: 0,
      contextDocumentIds: [],
    },
    environment: {
      ...entity("session"),
      projectId: p.id,
      sessionId: "session",
      ...runtime.state("session")!,
      lastUsedAt: new Date().toISOString(),
    },
    delivery: {
      ...entity("delivery"),
      projectId: p.id,
      sessionId: "session",
      requestedBy: "owner",
      mode: "merge_main",
      status: "integrating",
      findings: [],
      repairs: 0,
      maxRepairs: 1,
    },
  };
  const integration = await integrateMain(runtime, target, source);
  assert.deepEqual(integration.conflicts, []);
  const candidate = await runtime.checkpoint("session", "Integration");
  const ready: DeliveryTarget = {
    ...target,
    session: { ...target.session, writer: "delivery" },
    delivery: {
      ...target.delivery,
      status: "ready",
      baseBranch: integration.baseBranch,
      mainRevision: integration.mainRevision,
      reviewedRevision: candidate.revision,
    },
    commit: { subject: "Add an idea", body: "" },
  };
  const result = await publishMain(runtime, ready, source, async () => {});
  assert.equal(result.status, "merged");
  const main = await git(["--git-dir", vault, "rev-parse", "main"]);
  assert.equal(result.status === "merged" && result.revision, main);
  assert.equal(
    await git(["--git-dir", vault, "show", "main:idea.md"]),
    "An idea",
  );
  assert.equal(
    await git(["--git-dir", vault, "show", "main:phone.md"]),
    "From the phone",
  );
  assert.ok(calls.includes("mirror") && calls.includes("push"));
});
