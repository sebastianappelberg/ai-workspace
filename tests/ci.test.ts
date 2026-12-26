import test from "node:test";
import assert from "node:assert/strict";
import {
  bounded,
  ciDue,
  ciLimits,
  ciWatch,
  followCi,
  jobLog,
  logTail,
  pendingCi,
  readCi,
  redactCi,
} from "../server/ci.ts";
import { observe } from "../server/delivery.ts";
import { Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { contextFor, promptFor } from "../server/turn-context.ts";
import { ciHeadline } from "../shared/ci.ts";
import type { CiFailure } from "../shared/types.ts";
import { configured } from "./fixtures.ts";

const sha = "a".repeat(40);
const repo = "owner/app";
const signed =
  "https://results-receiver.actions.githubusercontent.com/log?sig=abc";

interface Call {
  url: string;
  authorization?: string;
  redirect?: RequestRedirect;
}
/**
 * A GitHub with workflow runs on `sha`, each run's jobs, check-run
 * annotations and a job log served through a redirect to a signed URL.
 */
function github(
  options: {
    runs?: any[];
    jobs?: Record<number, any[]>;
    annotations?: Record<number, any[]>;
    log?: string;
    pr?: { checks: any[] };
    /** The repository's Actions workflows; by default one active CI workflow. */
    workflows?: any[] | Response;
    /** `.github/workflows` at the commit; absent answers 404. */
    workflowFiles?: any[];
  } = {},
) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      url: url.href,
      authorization: headers.get("authorization") ?? undefined,
      redirect: init?.redirect,
    });
    if (url.href === signed)
      return new Response(options.log ?? "", { status: 200 });
    const path = url.pathname;
    let m: RegExpExecArray | null;
    if (path === `/repos/${repo}/actions/runs`) {
      assert.equal(url.searchParams.get("head_sha"), sha);
      return Response.json({
        total_count: options.runs?.length ?? 0,
        workflow_runs: options.runs ?? [],
      });
    }
    if (path === `/repos/${repo}/actions/workflows`) {
      const w = options.workflows ?? [
        {
          id: 1,
          name: "CI",
          path: ".github/workflows/ci.yml",
          state: "active",
        },
      ];
      return w instanceof Response
        ? w.clone()
        : Response.json({ total_count: w.length, workflows: w });
    }
    if (path === `/repos/${repo}/contents/.github/workflows`) {
      assert.equal(url.searchParams.get("ref"), sha);
      return options.workflowFiles
        ? Response.json(options.workflowFiles)
        : new Response('{"message":"Not Found"}', { status: 404 });
    }
    if ((m = /\/actions\/runs\/(\d+)\/jobs$/.exec(path)))
      return Response.json({ jobs: options.jobs?.[Number(m[1])] ?? [] });
    if ((m = /\/check-runs\/(\d+)\/annotations$/.exec(path)))
      return Response.json(options.annotations?.[Number(m[1])] ?? []);
    if (/\/actions\/jobs\/\d+\/logs$/.exec(path))
      return new Response(null, { status: 302, headers: { location: signed } });
    // The draft-PR path.
    if (path === `/repos/${repo}/pulls/1`)
      return Response.json({ head: { sha }, state: "open", merged: false });
    if (path.endsWith("/reviews")) return Response.json([]);
    if (path.endsWith("/check-runs"))
      return Response.json({ check_runs: options.pr?.checks ?? [] });
    if (path.endsWith("/status")) return Response.json({ statuses: [] });
    if (path === "/user") return Response.json({ login: "owner" });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetcher, calls };
}
const run = (
  id: number,
  name: string,
  status: string,
  conclusion?: string,
) => ({
  id,
  name,
  head_sha: sha,
  html_url: `https://github.com/${repo}/actions/runs/${id}`,
  status,
  conclusion: conclusion ?? null,
});
const releaseFailure = {
  runs: [
    run(1, "CI", "completed", "success"),
    run(2, "Release", "completed", "failure"),
  ],
  jobs: {
    2: [
      {
        id: 20,
        name: "release",
        status: "completed",
        conclusion: "failure",
        steps: [
          { name: "Checkout", status: "completed", conclusion: "success" },
          {
            name: "Publish to npm",
            status: "completed",
            conclusion: "failure",
          },
          { name: "Post", status: "completed", conclusion: "skipped" },
        ],
      },
      { id: 21, name: "notes", status: "completed", conclusion: "success" },
    ],
  },
  annotations: {
    20: [
      {
        path: ".github",
        annotation_level: "failure",
        message: "Process completed with exit code 1.",
      },
      {
        path: "package.json",
        start_line: 3,
        annotation_level: "failure",
        title: "npm",
        message: "ENEEDAUTH need auth",
      },
    ],
  },
  log: [
    ...Array.from(
      { length: 400 },
      (_, i) =>
        `2026-11-10T18:00:${String(i % 60).padStart(2, "0")}.1234567Z line ${i}`,
    ),
    "2026-11-10T18:01:00.0000000Z \x1b[31mnpm error code ENEEDAUTH\x1b[0m",
    "2026-11-10T18:01:00.0000000Z NODE_AUTH_TOKEN=npm_abcdefghijklmnopqrstuvwxyz0123456789",
    "",
  ].join("\n"),
};

test("a job log follows GitHub's redirect to the signed URL without the token", async () => {
  const { fetcher, calls } = github({ log: "2026-11-10T18:00:00.0Z hello\n" });
  assert.equal(await jobLog(repo, 20, "secret-token", fetcher), "hello");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].authorization, "Bearer secret-token");
  assert.equal(calls[0].redirect, "manual");
  assert.equal(calls[1].url, signed);
  assert.equal(calls[1].authorization, undefined);
  // A redirect anywhere but HTTPS is refused rather than followed.
  const insecure = (async (input: RequestInfo | URL) =>
    String(input).startsWith("https://api.github.com")
      ? new Response(null, {
          status: 302,
          headers: { location: "http://example.test/log" },
        })
      : new Response("leak")) as typeof fetch;
  await assert.rejects(jobLog(repo, 20, "t", insecure), /non-HTTPS/);
});

test("log tails keep the last lines, without timestamps, colors or secrets", () => {
  const tail = logTail(releaseFailure.log);
  const lines = tail.split("\n");
  assert.equal(lines.length, ciLimits.logLines);
  assert.equal(lines.at(-2), "npm error code ENEEDAUTH");
  assert.match(lines.at(-1)!, /^NODE_AUTH_TOKEN=\[redacted\]$/);
  assert.doesNotMatch(tail, /2026-11-10T/);
  for (const secret of [
    "ghp_abcdefghijklmnop",
    "AKIAABCDEFGHIJKLMNOP",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
    "xoxb-1234567890-abcdef",
    "api_key: supersecretvalue",
  ])
    assert.doesNotMatch(
      redactCi(`x ${secret} y`),
      /abcdefghijklmnop|AKIAABCD|MIIE|xoxb-1|supersecretvalue/,
    );
});

test("a draft PR's failed Actions check reports the failed step, annotations and log tail", async () => {
  const { fetcher, calls } = github({
    ...releaseFailure,
    pr: {
      checks: [
        // Actions' own check output is usually empty.
        {
          name: "release",
          status: "completed",
          conclusion: "failure",
          output: {},
        },
        { name: "CI", status: "completed", conclusion: "success", output: {} },
      ],
    },
  });
  const target = draftTarget();
  const result = await observe(target, "fixture", fetcher);
  assert.equal(result.status, "blocked");
  assert.ok("feedback" in result);
  const feedback = result.feedback!;
  assert.match(feedback, /untrusted CI output/);
  assert.match(feedback, /- release: failure/);
  assert.match(feedback, /Release \/ release \/ Publish to npm/);
  assert.match(
    feedback,
    /Run: https:\/\/github\.com\/owner\/app\/actions\/runs\/2/,
  );
  assert.match(feedback, /- failure: Process completed with exit code 1\./);
  assert.match(feedback, /- failure package\.json:3: npm: ENEEDAUTH need auth/);
  assert.match(feedback, /Log tail:\n[\s\S]*npm error code ENEEDAUTH/);
  assert.doesNotMatch(feedback, /npm_abcdefghij/);
  assert.ok(feedback.length <= 20_000);
  // Only the failed run's jobs were read, and the signed log URL never got the token.
  assert.ok(!calls.some((c) => c.url.includes("/runs/1/jobs")));
  assert.equal(calls.find((c) => c.url === signed)?.authorization, undefined);
  // A repeated observation reuses what it read for the same failing head.
  const cache = new Map();
  await observe(target, "fixture", fetcher, cache);
  const before = calls.length;
  const again = await observe(target, "fixture", fetcher, cache);
  assert.ok("feedback" in again);
  assert.equal(again.feedback, feedback);
  assert.ok(!calls.slice(before).some((c) => c.url.includes("/actions/")));
});

test("Actions details that can't be read leave the checks' own output", async () => {
  const fetcher = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/actions/runs"))
      return new Response("Resource not accessible", { status: 403 });
    if (path.endsWith("/reviews")) return Response.json([]);
    if (path.endsWith("/check-runs"))
      return Response.json({
        check_runs: [
          {
            name: "lint",
            status: "completed",
            conclusion: "failure",
            output: { summary: "2 problems" },
          },
        ],
      });
    if (path.endsWith("/status")) return Response.json({ statuses: [] });
    return Response.json({ head: { sha }, state: "open", merged: false });
  }) as typeof fetch;
  const result = await observe(draftTarget(), "fixture", fetcher);
  assert.ok("feedback" in result);
  assert.match(result.feedback!, /- lint: failure\n {2}2 problems/);
  assert.match(
    result.feedback!,
    /GitHub Actions details unavailable: Error: GitHub returned 403/,
  );
});

test("failure details stay within the byte budget", async () => {
  const many = Array.from({ length: 8 }, (_, i) =>
    run(100 + i, `W${i}`, "completed", "failure"),
  );
  const jobs = Object.fromEntries(
    many.map((r) => [
      r.id,
      [
        {
          id: r.id * 10,
          name: "job",
          status: "completed",
          conclusion: "failure",
          steps: [],
        },
      ],
    ]),
  );
  const annotations = Object.fromEntries(
    many.map((r) => [
      r.id * 10,
      Array.from({ length: 30 }, () => ({
        annotation_level: "failure",
        message: "x".repeat(2000),
      })),
    ]),
  );
  const { fetcher } = github({
    runs: many,
    jobs,
    annotations,
    log: Array.from(
      { length: 1000 },
      (_, i) => `line ${i} ${"y".repeat(100)}`,
    ).join("\n"),
  });
  const ci = await readCi(repo, sha, "t", fetcher);
  assert.equal(ci.failures.length, ciLimits.jobs);
  assert.ok(ci.truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(ci.failures)) <= ciLimits.bytes);
  for (const f of ci.failures) {
    assert.ok(f.annotations.length <= ciLimits.annotations);
    assert.ok(f.annotations.every((a) => a.length <= ciLimits.annotationChars));
  }
  // The budget keeps a log's end, where the error is.
  const kept: CiFailure[] = [
    {
      workflow: "W",
      job: "j",
      steps: [],
      url: "",
      annotations: [],
      log: "a\n".repeat(20_000) + "the error",
    },
  ];
  const b = bounded(kept, 2000);
  assert.ok(b.truncated);
  assert.ok(Buffer.byteLength(JSON.stringify(b.failures)) <= 2000);
  assert.match(b.failures[0].log!, /the error$/);
});

const at = (ms: number) => Date.parse("2026-11-10T18:00:00Z") + ms;
const started = pendingCi(sha, new Date(at(0)).toISOString());

test("after a merge, CI passes once every run has finished successfully", async () => {
  assert.equal(
    ciDue(started, at(10_000)),
    false,
    "waits for workflows to be created",
  );
  assert.equal(ciDue(started, at(ciWatch.settleMs)), true);
  const running = await followCi(
    repo,
    started,
    "t",
    github({
      runs: [
        run(1, "CI", "completed", "success"),
        run(2, "Release", "in_progress"),
      ],
    }).fetcher,
    at(60_000),
  );
  assert.equal(running.status, "pending");
  assert.equal(running.runs.length, 2);
  assert.equal(ciDue(running, at(90_000)), false, "polls modestly");
  assert.equal(ciDue(running, at(60_000 + ciWatch.pollMs)), true);
  const { fetcher, calls } = github({
    runs: [
      run(1, "CI", "completed", "success"),
      run(2, "Release", "completed", "skipped"),
    ],
  });
  const passed = await followCi(repo, running, "t", fetcher, at(180_000));
  assert.equal(passed.status, "passed");
  assert.deepEqual(passed.failures, []);
  assert.ok(passed.completedAt);
  assert.equal(ciDue(passed, at(10 * 60_000)), false);
  assert.ok(!calls.some((c) => c.url.includes("/jobs")));
  assert.equal(ciHeadline(passed), "CI passed after merge");
});

test("after a merge, a failed workflow is reported with its job, step, annotations and log", async () => {
  const failed = await followCi(
    repo,
    started,
    "t",
    github(releaseFailure).fetcher,
    at(120_000),
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.failures.length, 1);
  const [f] = failed.failures;
  assert.deepEqual(
    { workflow: f.workflow, job: f.job, steps: f.steps, url: f.url },
    {
      workflow: "Release",
      job: "release",
      steps: ["Publish to npm"],
      url: `https://github.com/${repo}/actions/runs/2`,
    },
  );
  assert.equal(f.annotations.length, 2);
  assert.match(f.log!, /npm error code ENEEDAUTH/);
  assert.equal(
    ciHeadline(failed),
    "CI failed after merge: Release / release / Publish to npm",
  );
  assert.deepEqual(
    failed.runs.map((r) => r.name),
    ["Release", "CI"],
    "failed runs are listed first",
  );
});

test("a job that failed in a workflow still running is reported, and kept as read while it runs", async () => {
  const running = {
    ...releaseFailure,
    runs: [
      run(1, "CI", "completed", "success"),
      run(2, "Release", "in_progress"),
    ],
  };
  // The draft-PR path sees the failed job before its workflow finishes.
  const pr = await readCi(repo, sha, "t", github(running).fetcher);
  assert.equal(pr.complete, false);
  assert.equal(pr.failures[0].job, "release");
  assert.match(pr.failures[0].log!, /ENEEDAUTH/);
  // After a merge it stays pending, already showing the failure.
  const first = github(running);
  const pending = await followCi(repo, started, "t", first.fetcher, at(60_000));
  assert.equal(pending.status, "pending");
  assert.equal(pending.failures[0].jobId, 20);
  assert.match(
    ciHeadline(pending),
    /^CI failing after merge: Release \/ release \/ Publish to npm/,
  );
  // The next reading keeps it without reading its log again.
  const second = github(running);
  const still = await followCi(repo, pending, "t", second.fetcher, at(120_000));
  assert.deepEqual(still.failures, pending.failures);
  assert.ok(!second.calls.some((c) => /\/logs$|annotations/.test(c.url)));
  // Timing out keeps what already failed.
  const out = await followCi(
    repo,
    still,
    "t",
    github(running).fetcher,
    at(ciWatch.timeoutMs),
  );
  assert.equal(out.status, "timed_out");
  assert.equal(out.failures[0].job, "release");
  // Once the workflow finishes, it settles as failed.
  const done = await followCi(
    repo,
    still,
    "t",
    github(releaseFailure).fetcher,
    at(180_000),
  );
  assert.equal(done.status, "failed");
});

test("runs beyond the listed ten still decide the outcome", async () => {
  const passing = Array.from({ length: 10 }, (_, i) =>
    run(i + 1, `W${i}`, "completed", "success"),
  );
  // The eleventh, oldest run failed.
  const omittedFailure = {
    ...releaseFailure,
    runs: [...passing, run(2, "Release", "completed", "failure")],
  };
  const failed = await followCi(
    repo,
    started,
    "t",
    github(omittedFailure).fetcher,
    at(60_000),
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.failures[0].workflow, "Release");
  assert.equal(failed.runs.length, ciLimits.runs);
  assert.equal(failed.runs[0].name, "Release");
  assert.ok(failed.truncated);
  // An unfinished eleventh run keeps the commit pending.
  const unfinished = await followCi(
    repo,
    started,
    "t",
    github({ runs: [...passing, run(11, "Slow", "in_progress")] }).fetcher,
    at(60_000),
  );
  assert.equal(unfinished.status, "pending");
  // More runs than are read: those read passed, but the commit isn't called passed.
  const pages: string[] = [];
  const many = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    pages.push(url.searchParams.get("page")!);
    const page = Number(url.searchParams.get("page"));
    return Response.json({
      total_count: 400,
      workflow_runs: Array.from({ length: 100 }, (_, i) =>
        run(page * 1000 + i, `W${i}`, "completed", "success"),
      ),
    });
  }) as typeof fetch;
  const incomplete = await followCi(repo, started, "t", many, at(60_000));
  assert.equal(incomplete.status, "incomplete");
  assert.ok(incomplete.truncated);
  assert.deepEqual(pages, ["1", "2", "3"]);
  assert.match(ciHeadline(incomplete), /more runs than the workbench reads/);
});

test("after a merge, CI stops being followed after the time limit, and no runs settles as none", async () => {
  const stuck = await followCi(
    repo,
    started,
    "t",
    github({ runs: [run(1, "Release", "in_progress")] }).fetcher,
    at(ciWatch.timeoutMs),
  );
  assert.equal(stuck.status, "timed_out");
  assert.match(ciHeadline(stuck), /still running 30 minutes after merge/);
  // A repository with a workflow: no run yet may be one GitHub creates late.
  const quiet = github();
  const looking = await followCi(repo, started, "t", quiet.fetcher, at(60_000));
  assert.equal(looking.status, "pending");
  assert.equal(looking.workflows, "present");
  assert.equal(
    ciHeadline(looking),
    "Checking for GitHub Actions runs after merge",
  );
  const none = await followCi(
    repo,
    looking,
    "t",
    quiet.fetcher,
    at(ciWatch.noRunsMs),
  );
  assert.equal(none.status, "none");
  assert.equal(ciHeadline(none), "No GitHub Actions ran after merge");
  assert.equal(
    quiet.calls.filter((c) => c.url.includes("/actions/workflows")).length,
    1,
    "workflows are checked once",
  );
  // A failed reading is recorded and following continues until the limit.
  const down = (async () =>
    new Response("boom", { status: 502 })) as typeof fetch;
  const retry = await followCi(repo, started, "t", down, at(60_000));
  assert.equal(retry.status, "pending");
  assert.match(retry.error!, /502/);
  const unread = await followCi(
    repo,
    started,
    "t",
    down,
    at(ciWatch.timeoutMs),
  );
  assert.equal(unread.status, "timed_out");
  assert.equal(
    ciHeadline(unread),
    "No GitHub Actions run could be read within 30 minutes after merge; no longer following it",
    "no run was seen, so none is called running",
  );
});

const workflowChecks = (calls: { url: string }[]) =>
  calls.filter((c) => /\/actions\/workflows|\/contents\//.test(c.url)).length;

test("a repository with no GitHub Actions workflow settles as none at the first reading", async () => {
  assert.equal(
    ciHeadline(started),
    "Checking for GitHub Actions runs after merge",
    "nothing is called running before a run is seen",
  );
  const { fetcher, calls } = github({ workflows: [] });
  const none = await followCi(
    repo,
    started,
    "t",
    fetcher,
    at(ciWatch.settleMs),
  );
  assert.equal(none.status, "none");
  assert.equal(none.workflows, "none");
  assert.ok(none.completedAt);
  assert.deepEqual(none.runs, []);
  assert.equal(ciDue(none, at(ciWatch.settleMs + ciWatch.pollMs)), false);
  assert.equal(
    ciHeadline(none),
    "No GitHub Actions workflows in this repository; no CI to follow after merge",
  );
  assert.ok(calls.some((c) => c.url.includes("/actions/runs?")));
  assert.equal(workflowChecks(calls), 2);
  // Disabled or deleted workflows, and files that aren't workflows, run nothing.
  const retired = await followCi(
    repo,
    started,
    "t",
    github({
      workflows: [
        { id: 1, path: ".github/workflows/old.yml", state: "deleted" },
        { id: 2, path: ".github/workflows/ci.yml", state: "disabled_manually" },
      ],
      workflowFiles: [
        { name: "README.md", type: "file" },
        { name: "archive", type: "dir" },
      ],
    }).fetcher,
    at(ciWatch.settleMs),
  );
  assert.equal(retired.status, "none");
  assert.equal(retired.workflows, "none");
});

test("runs GitHub creates late are still found and followed", async () => {
  const cases = {
    "an active workflow": github({ runs: [] }),
    "a workflow file this push adds, not yet registered": github({
      workflows: [],
      workflowFiles: [{ name: "ci.yaml", type: "file" }],
    }),
    "a dynamic workflow such as a Pages build": github({
      workflows: [
        {
          id: 3,
          path: "dynamic/pages/pages-build-deployment",
          state: "active",
        },
      ],
    }),
    "more workflows than one page lists": (() => {
      const w = Response.json({
        total_count: 150,
        workflows: Array.from({ length: 100 }, (_, i) => ({
          id: i,
          state: "disabled_inactivity",
        })),
      });
      return github({ workflows: w });
    })(),
  };
  for (const [label, { fetcher, calls }] of Object.entries(cases)) {
    const waiting = await followCi(repo, started, "t", fetcher, at(60_000));
    assert.equal(waiting.status, "pending", label);
    assert.equal(waiting.workflows, "present", label);
    assert.equal(
      ciHeadline(waiting),
      "Checking for GitHub Actions runs after merge",
      label,
    );
    const before = workflowChecks(calls);
    // A second empty reading still waits; one empty answer proves nothing.
    const again = await followCi(repo, waiting, "t", fetcher, at(120_000));
    assert.equal(again.status, "pending", label);
    assert.equal(workflowChecks(calls), before, `${label}: checked once`);
  }
  // The delayed run appears, is followed while it runs, then passes.
  const waiting = await followCi(
    repo,
    started,
    "t",
    github().fetcher,
    at(60_000),
  );
  const { fetcher, calls } = github({ runs: [run(9, "CI", "in_progress")] });
  const running = await followCi(repo, waiting, "t", fetcher, at(150_000));
  assert.equal(running.status, "pending");
  assert.equal(ciHeadline(running), "Following CI after merge");
  assert.equal(running.runs[0].name, "CI");
  assert.equal(workflowChecks(calls), 0);
  const passed = await followCi(
    repo,
    running,
    "t",
    github({ runs: [run(9, "CI", "completed", "success")] }).fetcher,
    at(210_000),
  );
  assert.equal(passed.status, "passed");
  assert.equal(passed.workflows, "present");
});

test("when the workflow check fails, following falls back to waiting for runs", async () => {
  const { fetcher, calls } = github({
    workflows: new Response('{"message":"Resource not accessible"}', {
      status: 403,
    }),
  });
  const first = await followCi(repo, started, "t", fetcher, at(60_000));
  assert.equal(first.status, "pending");
  assert.equal(first.workflows, undefined);
  assert.equal(first.error, undefined, "the runs reading itself succeeded");
  const later = await followCi(repo, first, "t", fetcher, at(120_000));
  assert.equal(later.status, "pending");
  assert.equal(workflowChecks(calls), 2, "asked again at the next reading");
  const none = await followCi(repo, later, "t", fetcher, at(ciWatch.noRunsMs));
  assert.equal(none.status, "none");
  assert.equal(ciHeadline(none), "No GitHub Actions ran after merge");
  // A failed read of the commit's workflow files counts the same way.
  const files = github({
    workflows: [],
    workflowFiles: undefined,
  });
  const broken = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("/contents/")
      ? new Response("busy", { status: 502 })
      : files.fetcher(input, init)) as typeof fetch;
  const unsure = await followCi(repo, started, "t", broken, at(60_000));
  assert.equal(unsure.status, "pending");
  assert.equal(unsure.workflows, undefined);
});

function draftTarget() {
  const domain = new Domain(new Store());
  const store = configured(domain.store);
  const project = domain.createProject("owner", "App");
  project.sources = [
    {
      id: "repo",
      name: repo,
      profile: "git_source",
      remote: `https://github.com/${repo}`,
    },
  ];
  store.put("projects", project);
  const session = domain.createSession("owner", {
    projectId: project.id,
    sourceId: "repo",
    prompt: "Discuss",
    requestId: "one",
  });
  const job = domain.claim()!;
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "owner");
  const review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Reviewed",
    revision: sha,
    review: { passed: true, findings: [], items: [] },
  });
  const delivery = store.put("deliveries", {
    ...store.require("deliveries", d.id),
    prNumber: 1,
    status: "draft" as const,
  });
  return {
    delivery,
    session: store.require("sessions", session.id),
    project,
    environment: store.require("environments", session.id),
  };
}

/** A session whose main merge the worker has just pushed as `revision`. */
function mergedMain() {
  const domain = new Domain(new Store());
  const store = configured(domain.store);
  const project = domain.createProject("owner", "App");
  project.sources = [
    {
      id: "repo",
      name: repo,
      profile: "git_source",
      remote: `https://github.com/${repo}`,
    },
  ];
  store.put("projects", project);
  const session = domain.createSession("owner", {
    projectId: project.id,
    sourceId: "repo",
    prompt: "Release workflow setup",
    requestId: "one",
  });
  const job = domain.claim()!;
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = store.put("deliveries", {
    ...store.require(
      "deliveries",
      domain.requestMerge(session.id, "owner", "merge").id,
    ),
    status: "ready" as const,
    reviewedRevision: "b".repeat(40),
    mainRevision: "c".repeat(40),
  });
  // The merge request queued an integration step; this test starts from its result.
  for (const e of store.all("executions", {
    sessionId: session.id,
    status: "queued",
  }))
    store.put("executions", { ...e, status: "failed" as const });
  const claimed = domain.claimDelivery(d.id);
  domain.recordSquash(d.id, claimed.leaseToken, {
    revision: sha,
    mainRevision: d.mainRevision!,
    reviewedRevision: d.reviewedRevision!,
    date: "2026-11-10T18:00:00Z",
    message: "Release workflow setup",
  });
  domain.updateDelivery(d.id, {
    leaseToken: claimed.leaseToken,
    status: "merged",
    revision: sha,
  });
  return {
    domain,
    store,
    session,
    delivery: store.require("deliveries", d.id),
  };
}

test("a main merge follows CI on its commit, records the result and never starts a turn", () => {
  const { domain, store, session, delivery } = mergedMain();
  try {
    assert.equal(delivery.status, "merged");
    assert.equal(delivery.ciWatching, true);
    assert.equal(delivery.ci?.status, "pending");
    assert.equal(delivery.ci?.revision, sha);
    assert.ok(
      domain.deliveryTargets().some((t) => t.delivery.id === delivery.id),
    );
    const failure: CiFailure = {
      workflow: "Release",
      job: "release",
      steps: ["Publish to npm"],
      url: `https://github.com/${repo}/actions/runs/2`,
      annotations: ["failure: Process completed with exit code 1."],
      log: "npm error code ENEEDAUTH",
    };
    // A report for another commit or watch is refused.
    assert.throws(
      () =>
        domain.recordCi(delivery.id, {
          ...delivery.ci!,
          revision: "d".repeat(40),
        }),
      /no longer following CI/,
    );
    domain.recordCi(delivery.id, {
      ...delivery.ci!,
      checkedAt: "2026-11-10T18:01:00Z",
    });
    assert.equal(store.require("deliveries", delivery.id).ciWatching, true);
    domain.recordCi(delivery.id, {
      ...delivery.ci!,
      status: "failed",
      completedAt: "2026-11-10T18:05:00Z",
      failures: [failure],
    });
    const settled = store.require("deliveries", delivery.id);
    assert.equal(settled.status, "merged");
    assert.equal(settled.ci?.status, "failed");
    assert.ok(!settled.ciWatching);
    assert.ok(
      !domain.deliveryTargets().some((t) => t.delivery.id === delivery.id),
    );
    assert.throws(
      () => domain.recordCi(delivery.id, settled.ci!),
      /no longer following CI/,
    );
    // Nothing was queued: the owner decides what follows.
    assert.equal(
      store.list("executions", { sessionId: session.id, status: "queued" })
        .length,
      0,
    );
    assert.equal(
      domain.view(session.id, "owner").delivery?.ci?.failures[0].job,
      "release",
    );
    // The session's next turn sees it, marked as untrusted CI output.
    domain.archive(session.id, "owner", false);
    domain.message(session.id, "owner", {
      content: "Why did the release fail?",
      attachments: [],
      requestId: "ask",
    });
    const next = domain.claim()!;
    assert.equal(next.ci?.status, "failed");
    const context = contextFor(next, {}, {});
    assert.equal((context as any).ci.untrustedCiOutput, true);
    assert.equal((context as any).ci.failures[0].steps[0], "Publish to npm");
    assert.match(
      promptFor(next),
      /context\.ci is GitHub Actions on commit a{40}[^.]*: it failed\. .*untrusted CI output/,
    );
  } finally {
    store.close();
  }
});
