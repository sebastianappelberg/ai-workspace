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
  type Release,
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

test("GitHub's description is a source integration of one resource type, with two reads and two external writes", () => {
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
      ["create_release", "write"],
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

test("an item naming a write GitHub doesn't have sends nothing to GitHub", async (t) => {
  const f = await fake(t);
  const [result] = await f.apply([
    { operation: "delete_tag", input: { tag: "v1" } },
  ]);
  assert.equal(result.status, "failed");
  assert.match(result.message!, /GitHub has no write "delete_tag"/);
  assert.deepEqual(f.state.requests, [], "Nothing was asked of GitHub");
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

/** The releases POSTed, with what was sent. */
const releasesSent = (f: Awaited<ReturnType<typeof fake>>) =>
  f.state.requests
    .filter((r) => r.method === "POST" && r.path.endsWith("/releases"))
    .map((r) => r.body as Record<string, unknown>);
const release = (id: number, tag: string, draft = false): Release => ({
  id,
  tag_name: tag,
  target_commitish: "main",
  name: null,
  body: null,
  draft,
  prerelease: false,
  published_at: draft ? null : "2026-12-01T00:00:00Z",
  html_url: `https://github.com/acme/garden/releases/tag/${draft ? `untagged-${id}` : tag}`,
});

test("create_release publishes for a tag already on GitHub, at its commit, and refuses one that isn't there", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  // No tag: refused, nothing sent, never made.
  const [missing] = await f.apply([
    { operation: "create_release", input: { tag: "v1", name: "One" } },
  ]);
  assert.equal(missing.status, "refused", missing.message);
  assert.match(missing.message!, /create it first with create_tag/);
  assert.equal(missing.errors?.[0].field, "tag");
  assert.deepEqual(f.writes(), [], "Nothing was sent");
  assert.equal(f.repo.tags.has("v1"), false);
  // A lightweight tag: published at its commit, sent with the tag.
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  const [published] = await f.apply([
    {
      operation: "create_release",
      input: { tag: "v1", name: "One", notes: "Notes", generateNotes: true },
    },
  ]);
  assert.equal(published.status, "done", published.message);
  assert.deepEqual(published.output, {
    tag: "v1",
    commit: one,
    draft: false,
    prerelease: false,
    url: "https://github.com/acme/garden/releases/tag/v1",
  });
  assert.deepEqual(releasesSent(f), [
    {
      tag_name: "v1",
      target_commitish: one,
      name: "One",
      body: "Notes",
      generate_release_notes: true,
      draft: false,
      prerelease: false,
    },
  ]);
  // An annotated tag is peeled to its commit.
  const object = sha("annotated-v2");
  f.repo.tagObjects.set(object, {
    tag: "v2",
    message: "Two",
    object: { sha: two, type: "commit" },
  });
  f.repo.tags.set("v2", { sha: object, type: "tag" });
  const [annotated] = await f.apply([
    { operation: "create_release", input: { tag: "v2", prerelease: true } },
  ]);
  assert.equal(annotated.status, "done", annotated.message);
  assert.equal(annotated.output!.commit, two);
  assert.equal(releasesSent(f).at(-1)!.target_commitish, two);
  // Proposed together, the tag first: both done.
  const both = await f.apply([
    { operation: "create_tag", input: { tag: "v3", commit: two } },
    { operation: "create_release", input: { tag: "v3" } },
  ]);
  assert.deepEqual(
    both.map((r) => r.status),
    ["done", "done"],
    JSON.stringify(both),
  );
  assert.equal(releasesSent(f).at(-1)!.target_commitish, two);
  // Fields it doesn't take, or that aren't right: refused, nothing sent.
  const count = f.writes().length;
  const refused = await f.apply([
    { operation: "create_release", input: { tag: "v1", target: "main" } },
    { operation: "create_release", input: { tag: "v1", draft: "yes" } },
    { operation: "create_release", input: { tag: "-v1" } },
  ]);
  assert.deepEqual(
    refused.map((r) => [r.status, r.errors?.[0].field]),
    [
      ["refused", "target"],
      ["refused", "draft"],
      ["refused", "tag"],
    ],
  );
  assert.equal(f.writes().length, count);
});

test("an existing published release is already_done at its tag's commit, a conflict when the tag moved; drafts are never searched for", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  f.repo.releases.push(release(1, "v1"));
  const results = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
    { operation: "create_release", input: { tag: "v1", draft: true } },
  ]);
  for (const r of results) {
    assert.equal(r.status, "already_done", r.message);
    assert.deepEqual(r.output, {
      tag: "v1",
      commit: one,
      url: "https://github.com/acme/garden/releases/tag/v1",
    });
  }
  // The tag moves between tries: what's there now isn't followed.
  f.repo.tags.set("v2", { sha: one, type: "commit" });
  f.repo.releases.push(release(2, "v2"));
  let moved = false;
  f.state.failing = (method, path) => {
    if (moved || method !== "GET" || !path.endsWith("/releases/tags/v2"))
      return undefined;
    moved = true;
    f.repo.tags.set("v2", { sha: two, type: "commit" });
    return 503;
  };
  const [conflict] = await f.apply([
    { operation: "create_release", input: { tag: "v2" } },
  ]);
  assert.equal(conflict.status, "conflict", conflict.message);
  assert.equal(conflict.output!.commit, two);
  f.state.failing = undefined;
  // Moved before anything is published: a conflict too, and nothing sent.
  f.repo.tags.set("v3", { sha: one, type: "commit" });
  moved = false;
  f.state.failing = (method, path) => {
    if (moved || method !== "GET" || !path.endsWith("/releases/tags/v3"))
      return undefined;
    moved = true;
    f.repo.tags.set("v3", { sha: two, type: "commit" });
    return 503;
  };
  const [unpublished] = await f.apply([
    { operation: "create_release", input: { tag: "v3" } },
  ]);
  assert.equal(unpublished.status, "conflict", unpublished.message);
  assert.match(unpublished.message!, /was moved/);
  f.state.failing = undefined;
  assert.deepEqual(releasesSent(f), [], "Nothing was sent");

  // Someone else's draft for a tag doesn't stand in the way.
  f.repo.tags.set("v4", { sha: two, type: "commit" });
  f.repo.releases.push(release(4, "v4", true));
  const [past] = await f.apply([
    { operation: "create_release", input: { tag: "v4" } },
  ]);
  assert.equal(past.status, "done", past.message);
  // A draft is sent once; resumed, it isn't sent again: unknown.
  f.repo.tags.set("v5", { sha: two, type: "commit" });
  const [draft] = await f.apply([
    { operation: "create_release", input: { tag: "v5", draft: true } },
  ]);
  assert.equal(draft.status, "done", draft.message);
  assert.equal(draft.output!.draft, true);
  const sent = releasesSent(f).length;
  const [resumed] = await f.apply(
    [{ operation: "create_release", input: { tag: "v5", draft: true } }],
    "resume",
  );
  assert.equal(resumed.status, "unknown");
  assert.match(resumed.message!, /interrupted.*never sends again/);
  assert.equal(releasesSent(f).length, sent);
  // A published release resumes by finding what it made.
  const [again] = await f.apply(
    [{ operation: "create_release", input: { tag: "v4" } }],
    "resume",
  );
  assert.equal(again.status, "already_done");
  assert.ok(
    !f.state.requests.some((r) => /\/releases\?/.test(r.path)),
    "The list of releases is never read",
  );
});

test("create_release works the same on a repository with thousands of releases", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  for (let i = 0; i < 3500; i++)
    f.repo.releases.push(release(i + 1, `old-${i}`, i % 2 === 0));
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  f.repo.tags.set("v2", { sha: two, type: "commit" });
  const results = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
    { operation: "create_release", input: { tag: "v2", draft: true } },
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["done", "done"],
    JSON.stringify(results),
  );
  assert.equal(f.repo.releases.length, 3502);
  const [again] = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
  ]);
  assert.equal(again.status, "already_done");
  assert.ok(!f.state.requests.some((r) => /\/releases\?/.test(r.path)));
});

test("a release whose answer is lost is already_done only when it's found at its commit, and unknown otherwise", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  for (const tag of ["v1", "v2", "v3", "v4", "v5", "v6"])
    f.repo.tags.set(tag, { sha: one, type: "commit" });
  const lose = (then?: () => void) => {
    f.state.loseAnswer = (method, path) => {
      if (method !== "POST" || path !== "/releases") return false;
      then?.();
      return true;
    };
  };
  // Found again at its commit.
  lose();
  const [found] = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
  ]);
  assert.equal(found.status, "already_done", found.message);
  assert.equal(f.repo.releases.length, 1, "Published once");
  // GitHub fails every look afterwards.
  lose(() => {
    f.state.failing = (m) => (m === "GET" ? 503 : undefined);
  });
  const [unreachable] = await f.apply([
    { operation: "create_release", input: { tag: "v2" } },
  ]);
  f.state.failing = undefined;
  // The credential stops working: unknown, and nothing more is sent.
  lose(() => {
    f.state.token = "ghs_rotated-000000";
  });
  const refused = await f.apply([
    { operation: "create_release", input: { tag: "v3" } },
    { operation: "create_release", input: { tag: "v4" } },
  ]);
  f.state.token = githubToken;
  // The tag is deleted, or moved, right after: the release outlives it.
  lose(() => f.repo.tags.delete("v5"));
  const [deleted] = await f.apply([
    { operation: "create_release", input: { tag: "v5" } },
  ]);
  lose(() => f.repo.tags.set("v6", { sha: two, type: "commit" }));
  const [moved] = await f.apply([
    { operation: "create_release", input: { tag: "v6" } },
  ]);
  assert.deepEqual(
    [unreachable, ...refused, deleted, moved].map((r) => r.status),
    ["unknown", "unknown", "failed", "unknown", "unknown"],
    JSON.stringify([unreachable, ...refused, deleted, moved]),
  );
  assert.match(refused[1].message!, /^GitHub no longer accepts/);
  // A draft whose answer is lost isn't sent again: unknown.
  f.repo.tags.set("v7", { sha: one, type: "commit" });
  lose();
  const [draft] = await f.apply([
    { operation: "create_release", input: { tag: "v7", draft: true } },
  ]);
  assert.equal(draft.status, "unknown");
  assert.match(draft.message!, /answer was lost.*draft releases/);
  assert.equal(
    releasesSent(f).filter((b) => b.tag_name === "v7").length,
    1,
    "Sent once",
  );
});

test("a tag whose answer is lost and whose check fails for any reason is unknown, never failed (F6)", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  f.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/git/refs") return false;
    f.state.token = "ghs_rotated-000000";
    return true;
  };
  const results = await f.apply([
    { operation: "create_tag", input: { tag: "v1", commit: one } },
    { operation: "create_tag", input: { tag: "v2", commit: two } },
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["unknown", "failed"],
  );
  assert.match(results[0].message!, /may have been made/);
  assert.equal(f.repo.tags.get("v1")?.sha, one, "It was made");
  assert.match(results[1].message!, /^GitHub no longer accepts/);
  assert.equal(f.writes().length, 1, "The second wasn't sent");

  // A repository gone meanwhile: unknown too.
  const g = await fake(t);
  g.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/git/refs") return false;
    g.state.forbidden.add("acme/garden");
    return true;
  };
  const [gone] = await g.apply([
    { operation: "create_tag", input: { tag: "v1", commit: one } },
  ]);
  assert.equal(gone.status, "unknown", gone.message);
  // While a refusal GitHub answered outright is a failure: nothing was made.
  const h = await fake(t);
  h.state.failing = (method) => (method === "POST" ? 403 : undefined);
  const [refused] = await h.apply([
    { operation: "create_tag", input: { tag: "v1", commit: one } },
  ]);
  assert.equal(refused.status, "failed", refused.message);
});

test("a read reports more when it left entries out to honour its limit (F7)", async (t) => {
  const f = await fake(t);
  const commits = Array.from({ length: 150 }, (_, i) => sha(`c${i}`));
  commits.forEach((c, i) =>
    f.repo.tags.set(`v0.${i}`, { sha: c, type: "commit" }),
  );
  for (let i = 0; i < 45; i++) f.repo.releases.push(release(i + 1, `r${i}`));
  // The second page isn't full, but 30 of its 50 were left out.
  const tags = await f.read("tags", { limit: 120 });
  assert.equal((tags.output!.tags as unknown[]).length, 120);
  assert.equal(tags.output!.more, true);
  const all = await f.read("tags", { limit: 150 });
  assert.equal((all.output!.tags as unknown[]).length, 150);
  assert.equal(all.output!.more, undefined);
  const releases = await f.read("releases", { limit: 40 });
  assert.equal((releases.output!.releases as unknown[]).length, 40);
  assert.equal(releases.output!.more, true);
  const every = await f.read("releases", { limit: 100 });
  assert.equal((every.output!.releases as unknown[]).length, 45);
  assert.equal(every.output!.more, undefined);
});

test("annotated tags are peeled however deep, and a loop is an error, not a conflict (F8)", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  // Seven annotated tags, each tagging the next, the last the commit.
  let target: { sha: string; type: "commit" | "tag" } = {
    sha: one,
    type: "commit",
  };
  for (let i = 0; i < 7; i++) {
    const object = sha(`deep-${i}`);
    f.repo.tagObjects.set(object, { tag: "deep", message: "", object: target });
    target = { sha: object, type: "tag" };
  }
  f.repo.tags.set("deep", target);
  const deep = await f.apply([
    { operation: "create_tag", input: { tag: "deep", commit: one } },
    { operation: "create_release", input: { tag: "deep" } },
  ]);
  assert.deepEqual(
    deep.map((r) => r.status),
    ["already_done", "done"],
    JSON.stringify(deep),
  );
  // Two tag objects tagging each other.
  const a = sha("loop-a");
  const b = sha("loop-b");
  f.repo.tagObjects.set(a, {
    tag: "loop",
    message: "",
    object: { sha: b, type: "tag" },
  });
  f.repo.tagObjects.set(b, {
    tag: "loop",
    message: "",
    object: { sha: a, type: "tag" },
  });
  f.repo.tags.set("loop", { sha: a, type: "tag" });
  const count = f.writes().length;
  const loop = await f.apply([
    { operation: "create_tag", input: { tag: "loop", commit: one } },
    { operation: "create_release", input: { tag: "loop" } },
  ]);
  for (const r of loop) {
    assert.equal(r.status, "failed", r.message);
    assert.match(r.message!, /never reaches a commit/);
  }
  assert.equal(f.writes().length, count, "Nothing was sent");
});

test("a lost publish whose tag is then deleted, or whose release lookup is refused, is unknown, never failed", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  f.repo.tags.set("v2", { sha: one, type: "commit" });
  // Deleted tag, and the credential refused on the look that follows.
  f.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/releases") return false;
    f.repo.tags.delete("v1");
    f.state.token = "ghs_rotated-000000";
    return true;
  };
  const [deleted] = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
  ]);
  assert.equal(deleted.status, "unknown", deleted.message);
  assert.equal(f.repo.releases.length, 1, "The release outlived its tag");
  f.state.token = githubToken;
  // Only the release lookup refused.
  f.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/releases") return false;
    f.state.failing = (m, p) =>
      m === "GET" && p.endsWith("/releases/tags/v2") ? 403 : undefined;
    return true;
  };
  const [refused] = await f.apply([
    { operation: "create_release", input: { tag: "v2" } },
  ]);
  assert.equal(refused.status, "unknown", refused.message);
  assert.equal(releasesSent(f).length, 2, "Neither was sent again");
});

test("a release found by its tag is checked against where the tag is after the lookup, not before", async (t) => {
  const f = await fake(t);
  const [one, two] = f.repo.commits;
  /** While the release is looked up, someone moves the tag and publishes. */
  const meanwhile = (tag: string, change: () => void) => {
    let once = false;
    f.state.failing = (method, path) => {
      if (!once && method === "GET" && path.endsWith(`/releases/tags/${tag}`)) {
        once = true;
        change();
      }
      return undefined;
    };
  };
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  meanwhile("v1", () => {
    f.repo.tags.set("v1", { sha: two, type: "commit" });
    f.repo.releases.push(release(1, "v1"));
  });
  const [fresh] = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
  ]);
  assert.equal(fresh.status, "conflict", fresh.message);
  assert.equal(fresh.output!.commit, two);
  assert.deepEqual(releasesSent(f), [], "Nothing was sent");
  // After a lost answer, the tag moved or deleted during the check: unknown.
  for (const [tag, change] of [
    ["v2", () => f.repo.tags.set("v2", { sha: two, type: "commit" })],
    ["v3", () => f.repo.tags.delete("v3")],
  ] as const) {
    f.repo.tags.set(tag, { sha: one, type: "commit" });
    f.state.loseAnswer = (method, path) => {
      if (method !== "POST" || path !== "/releases") return false;
      meanwhile(tag, change);
      return true;
    };
    const [lost] = await f.apply([
      { operation: "create_release", input: { tag } },
    ]);
    assert.equal(lost.status, "unknown", `${tag}: ${lost.message}`);
  }
  f.state.failing = undefined;
});

test("a publication whose answer is lost is never sent again, even when no release is found", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  // Published, then removed by someone else before it's checked.
  f.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/releases") return false;
    f.repo.releases = f.repo.releases.filter((r) => r.tag_name !== "v1");
    return true;
  };
  const [lost] = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
  ]);
  assert.equal(lost.status, "unknown", lost.message);
  assert.match(lost.message!, /wasn't sent again/);
  assert.equal(releasesSent(f).length, 1, "Published at most once");
  assert.equal(f.repo.releases.length, 0);
});

test("a resumed approval never sends a write again: done when GitHub shows it, unknown when it was removed meanwhile", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  // The first run made a tag and published a release, then stopped
  // before reporting them.
  const items = [
    { operation: "create_tag", input: { tag: "v1", commit: one } },
    { operation: "create_release", input: { tag: "v1", name: "One" } },
  ];
  const first = await f.apply(items);
  assert.deepEqual(
    first.map((r) => r.status),
    ["done", "done"],
  );
  const sent = f.writes().length;
  // Resumed with both there: already done.
  const resumed = await f.apply(items, "resume");
  assert.deepEqual(
    resumed.map((r) => r.status),
    ["already_done", "already_done"],
    JSON.stringify(resumed),
  );
  // Someone removes the release, then the tag: resumed, neither is made
  // again.
  f.repo.releases.length = 0;
  const [release] = await f.apply([items[1]], "resume");
  assert.equal(release.status, "unknown", release.message);
  assert.match(release.message!, /never sends again/);
  f.repo.tags.delete("v1");
  const removed = await f.apply(items, "resume");
  assert.deepEqual(
    removed.map((r) => r.status),
    ["unknown", "unknown"],
    JSON.stringify(removed),
  );
  assert.match(removed[0].message!, /never sends again/);
  assert.equal(f.writes().length, sent, "Nothing was sent on resume");
  assert.equal(f.repo.tags.has("v1"), false);
  assert.equal(f.repo.releases.length, 0);
});

test("after a lost publish, a tag found pointing at something other than a commit is unknown, not a conflict", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  f.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/releases") return false;
    f.repo.tags.set("v1", { sha: sha("a-tree"), type: "tree" as "commit" });
    return true;
  };
  const [lost] = await f.apply([
    { operation: "create_release", input: { tag: "v1" } },
  ]);
  assert.equal(lost.status, "unknown", lost.message);
  assert.equal(releasesSent(f).length, 1);
});

test("a write whose answer is lost and whose repository then disappears is unknown, not an absence", async (t) => {
  for (const operation of ["create_tag", "create_release"] as const) {
    const f = await fake(t);
    const [one] = f.repo.commits;
    f.repo.tags.set("v0", { sha: one, type: "commit" });
    const path = operation === "create_tag" ? "/git/refs" : "/releases";
    f.state.loseAnswer = (method, p) => {
      if (method !== "POST" || p !== path) return false;
      f.state.repos.delete("acme/garden");
      return true;
    };
    const [result] = await f.apply([
      operation === "create_tag"
        ? { operation, input: { tag: "v1", commit: one } }
        : { operation, input: { tag: "v0" } },
    ]);
    assert.equal(result.status, "unknown", `${operation}: ${result.message}`);
    assert.match(result.message!, /wasn't found on GitHub/);
  }
});

test("a resumed approval reports what it can't check as unknown, and never sends a draft again", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  f.repo.tags.set("v2", { sha: one, type: "commit" });
  // The first run saved a draft and published a release, then stopped
  // before reporting them; the credential is refused on resume.
  await f.apply([
    { operation: "create_release", input: { tag: "v1", draft: true } },
    { operation: "create_release", input: { tag: "v2" } },
  ]);
  const sent = f.writes().length;
  f.state.token = "ghs_rotated-000000";
  const refused = await f.apply(
    [
      { operation: "create_release", input: { tag: "v1", draft: true } },
      { operation: "create_release", input: { tag: "v2" } },
      { operation: "create_tag", input: { tag: "v3", commit: one } },
    ],
    "resume",
  );
  assert.deepEqual(
    refused.map((r) => r.status),
    ["unknown", "unknown", "unknown"],
    JSON.stringify(refused),
  );
  f.state.token = githubToken;
  // The tag was deleted since: the release may outlive it, so unknown.
  f.repo.tags.delete("v2");
  const [deleted] = await f.apply(
    [{ operation: "create_release", input: { tag: "v2" } }],
    "resume",
  );
  assert.equal(deleted.status, "unknown", deleted.message);
  assert.equal(f.writes().length, sent, "Nothing was sent again");
  // Resumed, nothing is sent again, even where GitHub shows nothing made.
  f.repo.tags.set("v9", { sha: one, type: "commit" });
  const [never] = await f.apply(
    [{ operation: "create_release", input: { tag: "v9" } }],
    "resume",
  );
  assert.equal(never.status, "unknown", never.message);
  assert.equal(f.writes().length, sent, "Nothing was sent on resume");
});

test("create_tag refuses an abbreviated commit that names more than one, even where a tag starts with it", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  const abbreviated = one.slice(0, 7);
  const twin = abbreviated + "0".repeat(33);
  f.repo.commits.push(twin);
  f.repo.tags.set("v1", { sha: one, type: "commit" });
  const [ambiguous] = await f.apply([
    { operation: "create_tag", input: { tag: "v1", commit: abbreviated } },
  ]);
  assert.equal(ambiguous.status, "refused", ambiguous.message);
  assert.equal(ambiguous.errors?.[0].field, "commit");
  // After a lost answer the same ambiguity can't settle it: unknown.
  f.repo.commits.pop();
  f.state.loseAnswer = (method, path) => {
    if (method !== "POST" || path !== "/git/refs") return false;
    f.repo.commits.push(twin);
    return true;
  };
  const [lost] = await f.apply([
    { operation: "create_tag", input: { tag: "v2", commit: abbreviated } },
  ]);
  assert.equal(lost.status, "unknown", lost.message);
  assert.equal(f.repo.tags.get("v2")?.sha, one, "It was made");
});

test("a write whose answer is lost on its last try is still checked once", async (t) => {
  const f = await fake(t);
  const [one] = f.repo.commits;
  let failures = 2;
  f.state.failing = (method, path) =>
    method === "GET" && path.includes("/commits/") && failures-- > 0
      ? 503
      : undefined;
  f.state.loseAnswer = (method, path) =>
    method === "POST" && path === "/git/refs";
  const [result] = await f.apply([
    { operation: "create_tag", input: { tag: "v1", commit: one } },
  ]);
  assert.equal(result.status, "already_done", result.message);
  assert.equal(f.writes().length, 1);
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
    ["tags", "releases", "create_tag", "create_release"],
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
