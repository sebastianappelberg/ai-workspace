import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Runtime } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { sourceFor } from "./source-fixture.ts";
import { Domain } from "../server/domain.ts";
import { Store, entity } from "../server/store.ts";
import { defaultDefinition, type Job } from "../shared/types.ts";
import type { DeliveryTarget } from "../server/protocol.ts";
import { configured, model, rated } from "./fixtures.ts";

/** A verdict saved when a pre-existing P0 still blocked delivery. */
export const historicalFailure = {
  passed: false,
  findings: ["F1 (P0, pre-existing): server/x.ts:1: old leak"],
  items: [
    {
      id: "F1",
      severity: "P0" as const,
      introduced: false,
      text: "server/x.ts:1: old leak",
    },
  ],
};

// The fixture session's repository, with the token Git sees.
export const src = (f: { runtime: Runtime; target: DeliveryTarget }) =>
  sourceFor(f.runtime, f.target.project, f.target.session.sourceId, "fixture");

export async function fixture(
  branch = "main",
  run?: ConstructorParameters<typeof Runtime>[1],
) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-main-"));
  const source = resolve(root, "source"),
    remote = resolve(root, "remote.git");
  mkdirSync(source);
  const git = async (args: string[], cwd = source) => {
    const result = await command(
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
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  await git(["init", "-b", branch]);
  writeFileSync(resolve(source, "code.txt"), "base\n");
  await git(["add", "."]);
  await git(["commit", "-m", "Initial"]);
  await git(["clone", "--bare", source, remote]);
  const project = {
    ...entity("project"),
    ownerId: "owner",
    name: "Test",
    instructions: "",
    documents: [],
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source" as const,
        remote: pathToFileURL(remote).href,
      },
    ],
    definition: { ...defaultDefinition(), ports: [] },
    lastInteractionAt: new Date().toISOString(),
  };
  const runtime = new Runtime(
    { root, repositoryRoot: root, image: "unused" },
    run,
  );
  const base = await runtime.initialize("session", sourceFor(runtime, project));
  runtime.save("session", {
    definition: project.definition,
    baseRevision: base,
    revision: base,
    branch: "workbench/session",
    services: [],
    generation: 0,
    status: "ready",
  });
  const target: DeliveryTarget = {
    project,
    session: {
      ...entity("session"),
      ownerId: "owner",
      projectId: project.id,
      sourceId: "repo",
      title: "Feature",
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
      projectId: "project",
      sessionId: "session",
      ...runtime.state("session")!,
      lastUsedAt: new Date().toISOString(),
    },
    delivery: {
      ...entity("delivery"),
      projectId: "project",
      sessionId: "session",
      requestedBy: "owner",
      mode: "merge_main",
      status: "integrating",
      findings: [],
      repairs: 0,
      maxRepairs: 1,
    },
  };
  const upstream = async (file: string, content: string) => {
    writeFileSync(resolve(source, file), content);
    await git(["add", "."]);
    await git(["commit", "-m", "Upstream"]);
    await git(["push", remote, branch]);
    return git(["rev-parse", "HEAD"]);
  };
  const upstreamFiles = async (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files))
      writeFileSync(resolve(source, file), content, "latin1");
    await git(["add", "."]);
    await git(["commit", "--allow-empty", "-m", "Upstream"]);
    await git(["push", remote, branch]);
    return git(["rev-parse", "HEAD"]);
  };
  return {
    root,
    source,
    remote,
    runtime,
    target,
    git,
    upstream,
    upstreamFiles,
  };
}

export function domainFixture() {
  const store = new Store(),
    domain = new Domain(store);
  configured(store);
  const project = domain.createProject("owner", "Project");
  store.put("projects", {
    ...project,
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: "https://github.com/owner/test",
      },
    ],
  });
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Discuss",
    requestId: "initial",
    model: model(),
  });
  const finish = (job: Job, result: object = {}) =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  finish(domain.claim()!);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  return { store, domain, project, session, finish };
}

/** Runs a merge to main until its repair step is running. */
export function mergeUntilRepair(f: ReturnType<typeof domainFixture>) {
  const d = f.domain.requestMerge(f.session.id, "owner", "merge");
  f.finish(f.domain.claim()!, {
    mainRevision: "c".repeat(40),
    conflictPaths: [],
  });
  f.finish(f.domain.claim()!, rated({ L1: "Fix a regression" }));
  const repair = f.domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  assert.equal(f.store.require("deliveries", d.id).status, "repairing");
  return { d, repair };
}
