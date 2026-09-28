import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPullRequestActions,
  githubFileLinks,
  pullRequestBody,
  readPullRequest,
  repositoryPath,
} from "../server/github-pulls.ts";

const sha = "b".repeat(40);
const target = {
  workItemId: "work",
  remote: "https://github.com/owner/repo.git",
  number: 7,
  since: "2026-09-25T10:00:00Z",
  readLogs: true,
};
/** A fake GitHub that answers by path and records what was asked. */
function github(routes: Record<string, unknown>) {
  const requests: { method: string; url: string; body?: any }[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    requests.push({
      method: init.method || "GET",
      url: String(url),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const path = String(url).replace("https://api.github.com", "");
    const key = Object.keys(routes).find((route) => path.startsWith(route));
    if (!key) return new Response("not found", { status: 404 });
    const value = routes[key];
    return typeof value === "string"
      ? new Response(value)
      : new Response(JSON.stringify(value));
  }) as typeof fetch;
  return { fetcher, requests };
}
const user = (login: string, type = "User") => ({ login, type });

test("published file citations use the delivered commit and GitHub line anchors", () => {
  const base = `https://github.com/owner/repo/blob/${sha}/`;
  const cases = [
    [
      "[rule](/repo/shared/work-archive.ts:12)",
      `[rule](${base}shared/work-archive.ts#L12)`,
    ],
    [
      "[test](/repo/tests/archive.test.ts:66-80)",
      `[test](${base}tests/archive.test.ts#L66-L80)`,
    ],
    ["[app](/repo/web/App.tsx#L10-L20)", `[app](${base}web/App.tsx#L10-L20)`],
    ["[style](/repo/web/style.css)", `[style](${base}web/style.css)`],
    [
      '[guide](</repo/docs/My Guide.md:3> "Guide")',
      `[guide](<${base}docs/My%20Guide.md#L3> "Guide")`,
    ],
    ["[guide](/repo/docs/My%20Guide.md)", `[guide](${base}docs/My%20Guide.md)`],
    [
      "[page](/repo/app/(auth)/page.tsx:12)",
      `[page](${base}app/%28auth%29/page.tsx#L12)`,
    ],
    [
      '([page](/repo/app/(auth)/page.tsx "Page"))',
      `([page](${base}app/%28auth%29/page.tsx "Page"))`,
    ],
  ];
  for (const [source, expected] of cases)
    assert.equal(githubFileLinks(source, target.remote, sha), expected);
  const untouched =
    "Read `/repo/server/app.ts:12`, [external](https://example.com/repo/file), [context](/context/context.json), and [relative](server/app.ts).";
  assert.equal(githubFileLinks(untouched, target.remote, sha), untouched);
});

test("all pull request sections translate local citations", () => {
  const body = pullRequestBody({
    remote: target.remote,
    headCommit: sha,
    work: {
      id: "work",
      description: "See [request](/repo/README.md)",
      plan: "Change [plan](/repo/server/app.ts:12)",
    },
    implementation: [
      "Read [rule](/repo/shared/work-archive.ts:12)",
      "Fixed [test](/repo/tests/archive.test.ts:66)",
    ],
    review: "Checked [UI](/repo/web/App.tsx:3010)",
  });
  assert.ok(!body.includes("](/repo/"));
  assert.equal(
    body.split(`https://github.com/owner/repo/blob/${sha}/`).length - 1,
    5,
  );
  assert.ok(body.includes(`shared/work-archive.ts#L12)`));
});

test("a pull request read reports the newest run of each check, logs of failures and people's feedback", async () => {
  const checkRuns = [
    {
      id: 10,
      name: "test",
      status: "completed",
      conclusion: "failure",
      app: { slug: "github-actions" },
      check_suite: { id: 1 },
    },
    {
      id: 12,
      name: "test",
      status: "completed",
      conclusion: "failure",
      html_url: "https://github.com/owner/repo/actions/runs/1/job/12",
      app: { slug: "github-actions" },
      check_suite: { id: 1 },
    },
    // Another workflow's job with the same name is a different check.
    {
      id: 11,
      name: "test",
      status: "completed",
      conclusion: "success",
      app: { slug: "github-actions" },
      check_suite: { id: 2 },
    },
    {
      id: 13,
      name: "lint",
      status: "in_progress",
      conclusion: null,
      app: { slug: "github-actions" },
      check_suite: { id: 1 },
    },
    {
      id: 14,
      name: "external",
      status: "completed",
      conclusion: "failure",
      app: { slug: "other-ci" },
      output: { title: "2 failed", summary: "See the report" },
    },
  ];
  const routes = {
    "/repos/owner/repo/pulls/7/reviews": [
      {
        id: 1,
        user: user("owner"),
        body: "",
        state: "CHANGES_REQUESTED",
        submitted_at: "2026-09-25T11:00:00Z",
      },
      {
        id: 2,
        user: user("owner"),
        body: "",
        state: "COMMENTED",
        submitted_at: "2026-09-25T11:00:00Z",
      },
      {
        id: 3,
        user: user("owner"),
        body: "Looks good",
        state: "APPROVED",
        submitted_at: "2026-09-25T11:00:00Z",
      },
    ],
    "/repos/owner/repo/pulls/7/comments": [
      {
        id: 4,
        user: user("owner"),
        body: "Rename this",
        path: "server/app.ts",
        line: 12,
        created_at: "2026-09-25T11:01:00Z",
      },
    ],
    "/repos/owner/repo/issues/7/comments": [
      {
        id: 5,
        user: user("vercel[bot]", "Bot"),
        body: "Preview ready",
        created_at: "2026-09-25T11:02:00Z",
      },
      {
        id: 6,
        user: user("owner"),
        body: "Also update the docs",
        created_at: "2026-09-25T11:03:00Z",
      },
      {
        id: 7,
        user: user("owner"),
        body: "x".repeat(30_000),
        created_at: "2026-09-25T11:04:00Z",
      },
    ],
    "/repos/owner/repo/pulls/7": {
      number: 7,
      node_id: "PR_7",
      html_url: "https://github.com/owner/repo/pull/7",
      state: "open",
      draft: true,
      mergeable: true,
      mergeable_state: "clean",
      head: { sha },
    },
    [`/repos/owner/repo/commits/${sha}/check-runs`]: {
      check_runs: checkRuns,
    },
    [`/repos/owner/repo/commits/${sha}/status`]: {
      statuses: [{ context: "legacy/ci", state: "success", target_url: null }],
    },
    "/repos/owner/repo/actions/jobs/12/logs":
      "2026-09-25T11:00:00.0000000Z \u001b[31mAssertionError: expected 2\u001b[0m",
    [`/repos/owner/repo/deployments?sha=${sha}`]: [
      {
        statuses_url:
          "https://api.github.com/repos/owner/repo/deployments/1/statuses",
      },
    ],
    "/repos/owner/repo/deployments/1/statuses": [
      { state: "success", environment_url: "https://preview.example.dev" },
    ],
  };
  const { fetcher, requests } = github(routes);
  const read = await readPullRequest(target, "token", fetcher);
  assert.equal(read.nodeId, "PR_7");
  assert.equal(read.state, "open");
  assert.equal(read.headCommit, sha);
  assert.equal(read.conflicting, false);
  assert.deepEqual(
    read.checks.map(({ id, key, name, status, rerunnable }) => ({
      id,
      key,
      name,
      status,
      rerunnable,
    })),
    [
      {
        id: "12",
        key: "1/test",
        name: "test",
        status: "failed",
        rerunnable: true,
      },
      {
        id: "11",
        key: "2/test",
        name: "test",
        status: "passed",
        rerunnable: true,
      },
      {
        id: "13",
        key: "1/lint",
        name: "lint",
        status: "pending",
        rerunnable: true,
      },
      {
        id: "14",
        key: "/external",
        name: "external",
        status: "failed",
        rerunnable: false,
      },
      {
        id: "status:legacy/ci",
        key: "status:legacy/ci",
        name: "legacy/ci",
        status: "passed",
        rerunnable: undefined,
      },
    ],
  );
  // Job logs wait until every check has finished; other CI reports inline.
  assert.equal(read.checks[0].log, undefined);
  assert.ok(!requests.some((r) => r.url.includes("/logs")));
  assert.equal(read.checks[3].log, "2 failed\n\nSee the report");
  assert.deepEqual(
    read.feedback.map(({ id, body, path, line }) => ({ id, body, path, line })),
    [
      {
        id: "review:1",
        body: "Requested changes.",
        path: undefined,
        line: undefined,
      },
      { id: "line:4", body: "Rename this", path: "server/app.ts", line: 12 },
      {
        id: "comment:6",
        body: "Also update the docs",
        path: undefined,
        line: undefined,
      },
      {
        id: "comment:7",
        body: "x".repeat(4000),
        path: undefined,
        line: undefined,
      },
    ],
  );
  assert.equal(read.previewUrl, "https://preview.example.dev");
  // Only comments since the last handover are asked for.
  assert.ok(
    requests.some((r) =>
      r.url.includes("/issues/7/comments?per_page=100&since=2026-09-25"),
    ),
  );
  const finished = {
    ...routes,
    [`/repos/owner/repo/commits/${sha}/check-runs`]: {
      check_runs: checkRuns.filter((run) => run.name !== "lint"),
    },
  };
  const done = await readPullRequest(target, "token", github(finished).fetcher);
  assert.equal(done.checks[0].log, "AssertionError: expected 2");
  // Work that is paused for the owner does not repair CI, so it needs no logs.
  const paused = github(finished);
  await readPullRequest(
    { ...target, readLogs: false },
    "token",
    paused.fetcher,
  );
  assert.ok(!paused.requests.some((r) => r.url.includes("/logs")));
});

test("a merged or conflicting pull request is reported as such", async () => {
  const base = {
    number: 7,
    node_id: "PR_7",
    html_url: "",
    head: { sha },
  };
  const routes = {
    "/repos/owner/repo/pulls/7/reviews": [],
    "/repos/owner/repo/pulls/7/comments": [],
    "/repos/owner/repo/issues/7/comments": [],
    [`/repos/owner/repo/commits/${sha}/check-runs`]: { check_runs: [] },
    [`/repos/owner/repo/commits/${sha}/status`]: { statuses: [] },
    [`/repos/owner/repo/deployments`]: [],
  };
  const merged = await readPullRequest(
    target,
    "token",
    github({
      ...routes,
      "/repos/owner/repo/pulls/7": {
        ...base,
        state: "closed",
        merged: true,
      },
    }).fetcher,
  );
  assert.equal(merged.state, "merged");
  const conflicting = await readPullRequest(
    target,
    "token",
    github({
      ...routes,
      "/repos/owner/repo/pulls/7": {
        ...base,
        state: "open",
        mergeable: false,
        mergeable_state: "dirty",
      },
    }).fetcher,
  );
  assert.equal(conflicting.conflicting, true);
  assert.equal(conflicting.previewUrl, undefined);
});

test("actions rerun jobs and change draft state through GitHub's APIs", async () => {
  const { fetcher, requests } = github({
    "/repos/owner/repo/actions/jobs/12/rerun": {},
    "/graphql": { data: {} },
  });
  await applyPullRequestActions(
    target,
    "PR_7",
    { rerun: ["12", "status:legacy"], ready: true },
    "token",
    fetcher,
  );
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.url}`),
    [
      "POST https://api.github.com/repos/owner/repo/actions/jobs/12/rerun",
      "POST https://api.github.com/graphql",
    ],
  );
  assert.match(requests[1].body.query, /markPullRequestReadyForReview/);
  await assert.rejects(
    applyPullRequestActions(
      target,
      "PR_7",
      { draft: true },
      "token",
      github({ "/graphql": { errors: [{ message: "Not permitted" }] } })
        .fetcher,
    ),
    /Not permitted/,
  );
});

test("only github.com repositories have pull requests", () => {
  assert.equal(
    repositoryPath("https://github.com/owner/repo.git"),
    "owner/repo",
  );
  assert.throws(
    () => repositoryPath("https://gitlab.com/owner/repo"),
    /GitHub/,
  );
  assert.throws(
    () => repositoryPath("https://github.com/owner/repo/extra"),
    /GitHub/,
  );
});
