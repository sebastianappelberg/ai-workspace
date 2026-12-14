// The GitHub integration against a stand-in for GitHub's API: the
// repositories projects use, looked up by name; their tags and releases; and
// tags created under an approval, never moved, safe to run again.
import test from "node:test";
import assert from "node:assert/strict";
import { description } from "../integrations/github-repos/description.ts";
import { adapter } from "../integrations/github-repos/adapter.ts";
import { apiFor, integrationsFor, runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { createPasskeys } from "../runner/passkeys.ts";
import { createAccess } from "../runner/access.ts";
import {
  runnerProtocol,
  type Job,
  type JobOutput,
} from "../contract/runner-protocol.ts";
import type { GitHubConnection } from "../server/github.ts";
import { setup } from "./workspace-fixture.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { reportedRepository } from "../contract/platforms.ts";
import type { AdapterContext, Approved } from "../contract/integration.ts";
import {
  close,
  githubApi,
  githubState,
  githubToken,
  listen,
  sha,
} from "./github-fixture.ts";

const resource = {
  resourceType: "repository",
  externalAccountId: "acme",
  name: "garden",
};
async function fake(t: test.TestContext, token = githubToken) {
  const state = githubState();
  const server = githubApi(state);
  const port = await listen(server);
  t.after(() => close(server));
  const repo = state.repository("acme/garden");
  const ctx = (
    approval?: Approved,
  ): AdapterContext & {
    reported: JobOutput<"apply">[];
  } => {
    const reported: JobOutput<"apply">[] = [];
    return {
      api: apiFor(
        description,
        {
          egress: { allowPrivate: true },
          apiBases: { "github-repos": `http://127.0.0.1:${port}` },
        },
        undefined,
        token,
      ),
      ...(approval && { approval }),
      report: async (o) => void reported.push(o as JobOutput<"apply">),
      retryMs: 1,
      reported,
    };
  };
  let approvals = 0;
  /** Runs writes as the runner does once their approval checks out. */
  const apply = async (
    items: { operation: string; input: Record<string, unknown> }[],
    state: Approved["state"] = "start",
    c = ctx,
  ) => {
    const approval: Approved = {
      id: `approval-${++approvals}`,
      kind: "write",
      connectionId: "github-repos:owner",
      resourceId: "res-garden",
      items: items.map((item, index) => ({
        index,
        operation: item.operation,
        input: { input: item.input, reason: "Release" },
      })),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      state,
    };
    const context = c(approval);
    const finished = await adapter.run.apply!(
      { pending: items.map((_, i) => i), resource },
      context,
    );
    assert.deepEqual(finished, { kind: "finished", outcome: "ok" });
    return context.reported as Extract<JobOutput<"apply">, { kind: "item" }>[];
  };
  const read = (operation: string, input: Record<string, unknown> = {}) =>
    adapter.run.read!(
      { resource, operation, query: "", input },
      ctx(),
    ) as Promise<JobOutput<"read">>;
  const writes = () =>
    state.requests.filter((r) => r.method === "POST").map((r) => r.path);
  return { state, repo, ctx, apply, read, writes };
}

test("GitHub's description is a source integration of one resource type, with two reads and one external write", () => {
  assert.equal(description.auth.type, "source");
  assert.deepEqual(description.profiles, {
    platform: ["resources"],
    actions: ["read", "apply"],
  });
  assert.equal(description.resources.length, 1);
  const ops = Array.isArray(description.operations)
    ? description.operations
    : [];
  assert.deepEqual(
    ops.map((o) => [o.id, o.kind]),
    [
      ["tags", "read"],
      ["releases", "read"],
      ["create_tag", "write"],
    ],
  );
  for (const w of ops.filter((o) => o.kind === "write")) {
    assert.equal(w.destructive, false);
    assert.equal(w.reversible, false);
    assert.equal(w.external, true, `${w.id} always needs a passkey`);
    assert.ok(!w.fields.some((f) => "secret" in f && f.secret));
  }
});

test("resources are exactly the repositories asked for that the credential can see, with GitHub's headers", async (t) => {
  const f = await fake(t);
  f.state.repository("Acme/Almanac");
  const out = (await adapter.run.resources!(
    {
      credentialVersion: 3,
      repositories: ["acme/garden", "acme/almanac", "acme/gone", "bad name/x"],
    },
    f.ctx(),
  )) as JobOutput<"resources">;
  assert.equal(out.outcome, "ok");
  assert.equal(out.credentialVersion, 3);
  assert.deepEqual(
    out.resources.map((r) => [r.externalAccountId, r.name]),
    [
      ["Acme", "Almanac"],
      ["acme", "garden"],
    ],
  );
  // The form repository matching uses, and nothing else of the answer.
  assert.deepEqual(out.resources.map(reportedRepository), [
    "acme/almanac",
    "acme/garden",
  ]);
  assert.doesNotMatch(JSON.stringify(out), /permissions|admin/);
  assert.deepEqual(
    f.state.requests.map((r) => r.path).sort(),
    ["/repos/acme/almanac", "/repos/acme/garden", "/repos/acme/gone"],
    "Each asked for by name, and nothing else",
  );
  const h = f.state.requests[0].headers;
  assert.equal(h.accept, "application/vnd.github+json");
  assert.equal(h["x-github-api-version"], "2022-11-28");
  assert.equal(h["user-agent"], "workbench-operations-runner");
  assert.equal(h.authorization, `Bearer ${githubToken}`);

  const refused = await fake(t, "ghs_revoked-credential-000000");
  const no = (await adapter.run.resources!(
    { credentialVersion: 1, repositories: ["acme/garden"] },
    refused.ctx(),
  )) as JobOutput<"resources">;
  assert.equal(no.outcome, "unauthorized");
  assert.deepEqual(no.resources, []);
});

test("a repository renamed or transferred is left out of discovery, not the reason the others are, and is named as renamed", async (t) => {
  const f = await fake(t);
  f.state.repository("acme/old-name");
  f.state.moved.add("acme/old-name");
  const out = (await adapter.run.resources!(
    { credentialVersion: 1, repositories: ["acme/old-name", "acme/garden"] },
    f.ctx(),
  )) as JobOutput<"resources">;
  assert.equal(out.outcome, "ok", out.message);
  assert.deepEqual(
    out.resources.map((r) => [r.externalAccountId, r.name]),
    [["acme", "garden"]],
  );
  // Linked before the rename: reads and writes say so, and nothing is sent.
  f.state.moved.add("acme/garden");
  const said = /acme\/garden was renamed or transferred on GitHub/;
  const [commit] = f.repo.commits;
  const results = await f.apply([
    { operation: "create_tag", input: { tag: "v1", commit } },
    { operation: "create_tag", input: { tag: "v2", commit, message: "Two" } },
  ]);
  for (const r of results) {
    assert.equal(r.status, "refused", r.message);
    assert.match(r.message!, said);
  }
  assert.deepEqual(f.writes(), []);
  const read = await f.read("tags");
  assert.equal(read.outcome, "not_found");
  assert.match(read.message!, said);
});

test("tags and releases are read newest first, bounded and paged", async (t) => {
  const f = await fake(t);
  const commits = Array.from({ length: 150 }, (_, i) => sha(`c${i}`));
  f.repo.commits.push(...commits);
  commits.forEach((c, i) =>
    f.repo.tags.set(`v0.${i}`, { sha: c, type: "commit" }),
  );
  f.repo.releases.push(
    {
      id: 1,
      tag_name: "v0.1",
      target_commitish: "main",
      name: "First",
      body: "Notes",
      draft: false,
      prerelease: true,
      published_at: "2026-12-01T00:00:00Z",
      html_url: "https://github.com/acme/garden/releases/tag/v0.1",
    },
    {
      id: 2,
      tag_name: "v0.2",
      target_commitish: "main",
      name: null,
      body: null,
      draft: true,
      prerelease: false,
      published_at: null,
      html_url: "https://github.com/acme/garden/releases/tag/untagged-1",
    },
  );
  const two = await f.read("tags", { limit: 2 });
  assert.equal(two.outcome, "ok");
  assert.deepEqual(two.output, {
    tags: [
      { name: "v0.149", commit: commits[149] },
      { name: "v0.148", commit: commits[148] },
    ],
    more: true,
  });
  f.state.requests.length = 0;
  const many = await f.read("tags", { limit: 120 });
  assert.equal((many.output!.tags as unknown[]).length, 120);
  assert.deepEqual(
    f.state.requests.map((r) => r.path),
    [
      "/repos/acme/garden/tags?per_page=100&page=1",
      "/repos/acme/garden/tags?per_page=100&page=2",
    ],
  );
  const all = await f.read("tags", { limit: 200 });
  assert.equal((all.output!.tags as unknown[]).length, 150);
  assert.equal(all.output!.more, undefined);

  const releases = await f.read("releases");
  assert.deepEqual(releases.output, {
    releases: [
      {
        tag: "v0.2",
        name: "",
        draft: true,
        prerelease: false,
        url: "https://github.com/acme/garden/releases/tag/untagged-1",
      },
      {
        tag: "v0.1",
        name: "First",
        draft: false,
        prerelease: true,
        publishedAt: "2026-12-01T00:00:00Z",
        url: "https://github.com/acme/garden/releases/tag/v0.1",
      },
    ],
  });
  assert.equal((await f.read("branches")).outcome, "not_found");
  const missing = await adapter.run.read!(
    { resource: { ...resource, name: "gone" }, operation: "tags", query: "" },
    f.ctx(),
  );
  assert.equal(missing!.outcome, "not_found");
});

test("create_tag makes a lightweight or annotated tag at a commit GitHub has, and never moves one", async (t) => {
  const f = await fake(t);
  const [one, two, three] = f.repo.commits;
  // Lightweight, from an abbreviated SHA.
  const [light] = await f.apply([
    {
      operation: "create_tag",
      input: { tag: "v1.0.0", commit: one.slice(0, 7) },
    },
  ]);
  assert.equal(light.status, "done", light.message);
  assert.deepEqual(light.output, {
    tag: "v1.0.0",
    commit: one,
    annotated: false,
  });
  assert.deepEqual(f.repo.tags.get("v1.0.0"), { sha: one, type: "commit" });
  assert.deepEqual(f.writes(), ["/repos/acme/garden/git/refs"]);
  // Annotated: a tag object, then its ref.
  const [annotated] = await f.apply([
    {
      operation: "create_tag",
      input: {
        tag: "release/v2",
        commit: two.toUpperCase(),
        message: "Second",
      },
    },
  ]);
  assert.equal(annotated.status, "done", annotated.message);
  const ref = f.repo.tags.get("release/v2")!;
  assert.equal(ref.type, "tag");
  assert.deepEqual(f.repo.tagObjects.get(ref.sha)?.object, {
    sha: two,
    type: "commit",
  });
  assert.equal(f.repo.tagObjects.get(ref.sha)?.message, "Second");
  // Already there at the same commit, annotated or not: done already.
  const again = await f.apply([
    { operation: "create_tag", input: { tag: "v1.0.0", commit: one } },
    { operation: "create_tag", input: { tag: "release/v2", commit: two } },
  ]);
  assert.deepEqual(
    again.map((r) => r.status),
    ["already_done", "already_done"],
  );
  // Elsewhere: a conflict, and the tag stays where it was.
  const writes = f.writes().length;
  const [moved] = await f.apply([
    { operation: "create_tag", input: { tag: "v1.0.0", commit: three } },
  ]);
  assert.equal(moved.status, "conflict");
  assert.match(moved.message!, /already points to .*never moved/);
  assert.deepEqual(f.repo.tags.get("v1.0.0"), { sha: one, type: "commit" });
  assert.equal(f.writes().length, writes, "Nothing was sent to move it");
});

test("create_tag refuses a commit GitHub doesn't have, and names that aren't Git's, before sending anything", async (t) => {
  const f = await fake(t);
  const [unknown] = await f.apply([
    {
      operation: "create_tag",
      input: { tag: "v9", commit: sha("local-only") },
    },
  ]);
  assert.equal(unknown.status, "refused");
  assert.match(unknown.message!, /isn't on GitHub; merge or push it first/);
  for (const tag of ["a..b", "-x", "v1.lock", "has space", "x/", "@"]) {
    const [bad] = await f.apply([
      { operation: "create_tag", input: { tag, commit: f.repo.commits[0] } },
    ]);
    assert.equal(bad.status, "refused", tag);
    assert.equal(bad.errors?.[0].field, "tag");
  }
  const [short] = await f.apply([
    { operation: "create_tag", input: { tag: "v9", commit: "abc12" } },
  ]);
  assert.equal(short.errors?.[0].field, "commit");
  assert.deepEqual(f.writes(), [], "Nothing was written");
  assert.equal(f.repo.tags.size, 0);
});

test("a tag made meanwhile is checked again after GitHub's 422, and a lost answer resumes safely", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  // Someone makes the same tag at the same commit just before the runner.
  f.state.before = (_method, path) => {
    if (path === "/git/refs" && !f.repo.tags.has("v1"))
      f.repo.tags.set("v1", { sha: one, type: "commit" });
  };
  const [same] = await f.apply([
    { operation: "create_tag", input: { tag: "v1", commit: one } },
  ]);
  assert.equal(same.status, "already_done", same.message);
  // ...or at another commit: a conflict, and it isn't moved.
  f.state.before = (_method, path) => {
    if (path === "/git/refs" && !f.repo.tags.has("v2"))
      f.repo.tags.set("v2", { sha: two, type: "commit" });
  };
  const [other] = await f.apply([
    { operation: "create_tag", input: { tag: "v2", commit: one } },
  ]);
  assert.equal(other.status, "conflict");
  assert.equal(f.repo.tags.get("v2")!.sha, two);
  f.state.before = undefined;
  // The answer is lost after GitHub made it: tried again, it's found.
  f.state.loseAnswer = (_method, path) => path === "/git/refs";
  const [lost] = await f.apply([
    {
      operation: "create_tag",
      input: { tag: "v3", commit: two, message: "Three" },
    },
  ]);
  assert.equal(lost.status, "already_done", lost.message);
  assert.equal(f.repo.tags.get("v3")!.type, "tag");
  // Run again under the same approval after a restart: nothing changes.
  const count = f.writes().length;
  const [resumed] = await f.apply(
    [
      {
        operation: "create_tag",
        input: { tag: "v3", commit: two, message: "Three" },
      },
    ],
    "resume",
  );
  assert.equal(resumed.status, "already_done");
  assert.equal(f.writes().length, count, "Nothing more was written");
});

test("a repository deleted or made inaccessible since it was linked is named as such, not as a missing commit", async (t) => {
  for (const gone of ["deleted", "forbidden"] as const) {
    const f = await fake(t);
    const [commit] = f.repo.commits;
    if (gone === "deleted") f.state.repos.delete("acme/garden");
    else f.state.forbidden.add("acme/garden");
    const said =
      /The repository acme\/garden wasn't found on GitHub, or the sources' credential can't access it/;
    const results = await f.apply([
      { operation: "create_tag", input: { tag: "v1", commit } },
      { operation: "create_tag", input: { tag: "v2", commit, message: "Two" } },
    ]);
    for (const r of results) {
      assert.equal(r.status, "refused", `${gone}: ${r.message}`);
      assert.match(r.message!, said);
      assert.doesNotMatch(r.message!, /merge or push it first/);
    }
    assert.deepEqual(f.writes(), [], "Nothing was sent");
    for (const operation of ["tags", "releases"]) {
      const out = await f.read(operation);
      assert.equal(out.outcome, "not_found", `${gone} ${operation}`);
      assert.match(out.message!, said);
    }
  }
  // While the repository is there, an unknown commit is still the commit's.
  const f = await fake(t);
  const [unknown] = await f.apply([
    { operation: "create_tag", input: { tag: "v9", commit: sha("nowhere") } },
  ]);
  assert.match(unknown.message!, /isn't on GitHub; merge or push it first/);
});

test("only create_tag is a write: an item naming create_release sends nothing to GitHub", async (t) => {
  const f = await fake(t);
  const [result] = await f.apply([
    { operation: "create_release", input: { tag: "v1", target: "DEADBEEF" } },
  ]);
  assert.equal(result.status, "failed");
  assert.match(result.message!, /GitHub has no write "create_release"/);
  assert.deepEqual(f.state.requests, [], "Nothing was asked of GitHub");
  assert.equal(f.repo.releases.length, 0);
});

test("a credential GitHub refuses fails the item and sends nothing more", async (t) => {
  const f = await fake(t, "ghs_revoked-credential-000000");
  const results = await f.apply([
    {
      operation: "create_tag",
      input: { tag: "v1", commit: f.repo.commits[0] },
    },
    {
      operation: "create_tag",
      input: { tag: "v2", commit: f.repo.commits[1] },
    },
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["failed", "failed"],
  );
  assert.match(
    results[0].message!,
    /no longer accepts the sources' credential/,
  );
  assert.equal(f.state.requests.length, 1, "The second wasn't sent");
});

/**
 * The application with the owner's Connect GitHub signed in, and the runner
 * played in-process with the registered integrations, against the stand-in.
 */
async function workbench(t: test.TestContext) {
  const state = githubState();
  const server = githubApi(state);
  const port = await listen(server);
  t.after(() => close(server));
  const directory = mkdtempSync(resolve(tmpdir(), "github-runner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Connect GitHub, signed in: what the sources' credential comes from.
  const connected = {
    status: () => ({ status: "connected", login: "acme" }),
    token: async () => githubToken,
    repositories: async () => [],
    warm: () => {},
    refreshRepositories: () => {},
  } as unknown as GitHubConnection;
  const runnerToken = "runner-github-secret";
  const w = setup(t, connected, { runnerToken });
  const vault = createVault(directory);
  const passkeys = createPasskeys(directory);
  const access = createAccess(directory, passkeys);
  const runner = async (path: string, body: unknown) => {
    const r = await w.app.request(`http://localhost:3080/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runnerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const value = await r.json();
    assert.equal(r.status, 200, JSON.stringify(value));
    return value;
  };
  const claim = async (): Promise<Job[]> =>
    (
      await runner("/claim", {
        protocol: runnerProtocol,
        capacity: 8,
        intakeKey: (await vault.intake()).publicKey,
      })
    ).jobs;
  const report = (job: Job, output: unknown) =>
    runner(`/jobs/${encodeURIComponent(job.id)}/report`, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output,
    });
  const run = async (job: Job) => {
    const output = await runJob(job, {
      vault,
      passkeys,
      access,
      egress: { allowPrivate: true },
      integrations: integrationsFor(),
      apiBases: { "github-repos": `http://127.0.0.1:${port}` },
      report: (o) => report(job, o),
      retryMs: 1,
    });
    if (output !== undefined) await report(job, output);
  };
  /** Runs what's claimed until nothing is left, answering what ran. */
  const pump = async () => {
    const ran: Job[] = [];
    for (let i = 0; i < 10; i++) {
      const jobs = await claim();
      if (!jobs.length) break;
      for (const job of jobs) {
        ran.push(job);
        await run(job);
      }
    }
    return ran;
  };
  const project = async (name: string, repository: string) => {
    const r = await w.request("/api/projects", "POST", {
      name,
      sources: [
        {
          id: repository.split("/")[1],
          name: repository,
          profile: "git_source",
          remote: `https://github.com/${repository}.git`,
        },
      ],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body as { id: string };
  };
  return { ...w, state, claim, report, run, pump, project };
}
const listings = (jobs: Job[]) =>
  jobs.filter(
    (j) => j.operation === "resources" && j.adapter === "github-repos",
  );

test("a project whose source is on GitHub gets its repository linked by itself, offers its actions, and lists again when sources change", async (t) => {
  const w = await workbench(t);
  w.state.repository("acme/garden");
  w.state.repository("acme/almanac");
  const garden = await w.project("Garden Site", "acme/garden");
  const first = listings(await w.pump());
  assert.equal(first.length, 1, "Listed with no setup");
  assert.deepEqual(first[0].input, {
    credentialVersion: (first[0].input as { credentialVersion: number })
      .credentialVersion,
    repositories: ["acme/garden"],
  });
  assert.ok(first[0].sourceCredential, "The sources' credential came sealed");
  assert.ok(!JSON.stringify(first[0]).includes(githubToken));
  assert.deepEqual(
    w.state.requests.map((r) => [r.path, r.headers.authorization]),
    [["/repos/acme/garden", `Bearer ${githubToken}`]],
  );
  // The Actions tab: the repository's own reads and writes, under its label.
  const catalogue = await w.request(
    `/api/projects/${garden.id}/operations/catalogue`,
  );
  assert.equal(catalogue.status, 200, JSON.stringify(catalogue.body));
  const [source] = catalogue.body.resources;
  assert.equal(catalogue.body.resources.length, 1);
  assert.equal(source.name, "garden · acme");
  assert.equal(source.described, true);
  assert.deepEqual(
    source.operations.map((o: { id: string }) => o.id),
    ["tags", "releases", "create_tag"],
  );
  const activity = (await w.request(`/api/projects/${garden.id}/operations`))
    .body.activity;
  assert.ok(
    activity.some(
      (a: { title: string }) =>
        a.title === "Found the Repository garden · acme on GitHub.",
    ),
    JSON.stringify(activity),
  );

  // A new project's repository is listed at once, not on the next hour.
  const almanac = await w.project("Almanac", "acme/almanac");
  const second = listings(await w.pump());
  assert.equal(second.length, 1);
  assert.deepEqual(
    (second[0].input as { repositories: string[] }).repositories,
    ["acme/almanac", "acme/garden"],
  );
  const linked = await w.request(
    `/api/projects/${almanac.id}/operations/catalogue`,
  );
  assert.equal(linked.body.resources[0]?.name, "almanac · acme");
  // Archiving, restoring or changing sources asks again too; a listing still
  // out asked about the sources before, so it's ignored and asked again.
  assert.equal(listings(await w.claim()).length, 0, "Nothing due");
  const archived = await w.request(
    `/api/projects/${almanac.id}/archive`,
    "POST",
  );
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  const out = listings(await w.claim());
  assert.equal(out.length, 1);
  const restored = await w.request(
    `/api/projects/${almanac.id}/archive`,
    "DELETE",
  );
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await w.run(out[0]);
  const again = listings(await w.pump());
  assert.equal(again.length, 1, "Asked again once the stale one came back");
  assert.deepEqual(
    (again[0].input as { repositories: string[] }).repositories,
    ["acme/almanac", "acme/garden"],
  );
});

test("the Workspace proposes create_tag on a project's repository, and it waits for a passkey approval naming it", async (t) => {
  const w = await workbench(t);
  const repo = w.state.repository("acme/garden");
  const garden = await w.project("Garden Site", "acme/garden");
  await w.pump();
  const build = w.turn("Tag the release", "build");
  const proposed = await build.act("connection_propose", {
    projectId: garden.id,
    items: [
      {
        operation: "create_tag",
        input: { tag: "v1.0.0", commit: repo.commits[2] },
        reason: "Ship 1.0",
      },
    ],
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  // External: never approved on its own.
  assert.equal(proposed.body.status, "proposed");
  const batch = w.store.require(
    "approvals",
    proposed.body.batchId ?? proposed.body.id,
  );
  assert.equal(batch.resourceName, "garden · acme");
  assert.equal(batch.items[0].external, true);
  const inbox = await w.request("/api/approvals");
  assert.equal(inbox.status, 200, JSON.stringify(inbox.body));
  assert.ok(
    JSON.stringify(inbox.body).includes("Create tag on garden · acme"),
    JSON.stringify(inbox.body),
  );
  assert.equal(listings(await w.claim()).length, 0);
  assert.ok(
    !w.state.requests.some((r) => r.method === "POST"),
    "Nothing reaches GitHub before the owner's passkey",
  );
  build.finish("Proposed.");
});
