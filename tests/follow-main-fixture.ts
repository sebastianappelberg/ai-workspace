// What the follow-main tests, split by area into follow-main-*.test.ts, start from.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Runtime, type FollowUpdate } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { followMain } from "../server/follow-main.ts";
import { forgetRemoteHeads } from "../server/sources.ts";
import { sourceFor } from "./source-fixture.ts";
import { entity } from "../server/store.ts";
import { definitionHash } from "../server/follow-machine.ts";
import {
  defaultDefinition,
  type Environment,
  type FollowJob,
  type Project,
  type Session,
} from "../shared/types.ts";

export async function fixture() {
  forgetRemoteHeads();
  const root = mkdtempSync(resolve(tmpdir(), "workbench-follow-"));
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
  await git(["init", "-b", "main"]);
  writeFileSync(resolve(source, "code.txt"), "base\n");
  writeFileSync(resolve(source, "package.json"), "{}\n");
  await git(["add", "."]);
  await git(["commit", "-m", "Initial"]);
  await git(["clone", "--bare", source, remote]);
  const definition = { ...defaultDefinition(), ports: [], setup: "npm ci" };
  const project: Project = {
    ...entity("project"),
    ownerId: "owner",
    name: "Test",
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
  const runtime = new Runtime({ root, repositoryRoot: root, image: "unused" });
  const base = await runtime.initialize("session", sourceFor(runtime, project));
  runtime.save("session", {
    definition,
    baseRevision: base,
    revision: base,
    branch: "workbench/session",
    services: [],
    generation: 0,
    status: "sleeping",
  });
  const session = {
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
  } as Session;
  const environment = (): Environment => ({
    ...entity("session"),
    projectId: project.id,
    sessionId: "session",
    ...runtime.state("session")!,
    definitionBasis: definitionHash(definition),
    lastUsedAt: new Date().toISOString(),
  });
  const upstream = async (
    file: string,
    content: string,
    message = "Upstream",
  ) => {
    mkdirSync(resolve(source, file, ".."), { recursive: true });
    writeFileSync(resolve(source, file), content);
    await git(["add", "."]);
    await git(["commit", "-m", message]);
    await git(["push", remote, "main"]);
    forgetRemoteHeads();
    return git(["rev-parse", "HEAD"]);
  };
  const edit = async (file: string, content: string) => {
    writeFileSync(resolve(runtime.repo("session"), file), content);
    return runtime.checkpoint("session", "Change", `Change ${file}`);
  };
  const follow = (
    f: Partial<FollowJob> = {},
    point: "turn" | "wake" = "turn",
    env = environment(),
    resume?: FollowUpdate,
  ) =>
    followMain(
      runtime,
      {
        session,
        project,
        environment: env,
        follow: { code: "follow", conflicts: "resolve", ...f },
      },
      sourceFor(runtime, project),
      { point, resume },
    );
  const head = () => runtime.git("session", ["rev-parse", "HEAD"]);
  const read = (file: string) =>
    readFileSync(resolve(runtime.repo("session"), file), "utf8");
  return {
    root,
    source,
    remote,
    runtime,
    project,
    session,
    git,
    upstream,
    edit,
    follow,
    head,
    read,
    base,
    environment,
  };
}
