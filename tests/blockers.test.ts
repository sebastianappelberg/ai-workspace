import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { workBlocker } from "../shared/blockers.ts";
import { parseReport } from "../shared/reports.ts";
import type { Run, WorkItem } from "../shared/types.ts";

const work: WorkItem = {
  ...entity("work"),
  projectId: "workspace",
  title: "Work",
  description: "Do it",
  status: "paused",
  documentIds: [],
  dependsOn: [],
  plan: "",
  productionChange: false,
};
const run = (fields: Partial<Run>): Run => ({
  ...entity(),
  projectId: "workspace",
  workItemId: "work",
  role: "planning",
  harness: "claude",
  model: "model",
  effort: "high",
  status: "failed",
  attempt: 1,
  checkpoint: "",
  output: "",
  ...fields,
});

test("stopped work explains itself in the owner's terms", () => {
  const blocker = (item: Partial<WorkItem>, ...runs: Partial<Run>[]) =>
    workBlocker({ ...work, ...item }, runs.map(run));
  assert.equal(blocker({ status: "planning" }), undefined);
  assert.equal(
    blocker({ question: "Keep the flag?", status: "paused" })?.kind,
    "question",
  );
  const review = blocker(
    {},
    { role: "planning", status: "succeeded" },
    {
      role: "plan_review",
      status: "succeeded",
      reviewPassed: false,
      output:
        '```json\n{"passed":false,"findings":["Name the tests","Handle cron"],"summary":"Two gaps."}\n```',
    },
    {
      role: "plan_review",
      status: "succeeded",
      reviewPassed: false,
      output:
        '{"passed":false,"findings":["Name the tests"],"summary":"One gap."}',
    },
  )!;
  assert.equal(review.kind, "review_findings");
  assert.equal(
    review.title,
    "Independent plan review found 1 issue after 2 rounds",
  );
  assert.deepEqual(review.findings, ["Name the tests"]);
  assert.equal(review.detail, "One gap.");
  const auth = blocker(
    { status: "failed" },
    {
      role: "plan_review",
      output:
        "Failed to authenticate: OAuth session expired and could not be refreshed",
    },
  )!;
  assert.equal(auth.kind, "auth");
  assert.match(auth.title, /Claude sign-in/);
  assert.match(auth.detail, /not a repository permission problem/);
  const retryAt = new Date(Date.now() + 60_000).toISOString();
  const quota = blocker(
    {},
    {
      status: "paused",
      retryAt,
      output: "You've hit your limit",
      stopReason: "quota",
    },
  )!;
  assert.equal(quota.kind, "quota");
  assert.equal(quota.retryAt, retryAt);
  assert.equal(
    blocker(
      {},
      {
        status: "paused",
        output:
          "working\nWorker interrupted. Resume reconciles the existing container before proceeding.",
      },
    )!.kind,
    "interrupted",
  );
  assert.equal(
    blocker(
      { status: "failed" },
      {
        role: "implementation",
        output:
          "Error: Prerequisite dep must be merged into main before implementation.",
      },
    )!.kind,
    "dependency",
  );
  const failed = blocker(
    { status: "failed" },
    {
      role: "verification",
      output: `${"noise\n".repeat(50)}npm test failed\nExpected 2 but received 1`,
    },
  )!;
  assert.equal(failed.kind, "failed");
  assert.equal(failed.title, "The verification run failed");
  assert.ok(failed.detail.endsWith("Expected 2 but received 1"));
  assert.ok(failed.detail.split("\n").length <= 6);
});

test("verdicts gate strictly but display leniently", () => {
  const prose =
    'Here is my verdict: {"passed":true,"findings":[],"summary":"ok"}';
  assert.equal(parseReport(prose), undefined);
  assert.equal(parseReport(prose, true)?.passed, true);
  const verification = parseReport(
    '{"passed":true,"findings":[],"commands":[{"command":"npm test","result":"74 passed"}],"summary":"ok"}',
  );
  assert.deepEqual(verification?.commands, [
    { command: "npm test", result: "74 passed" },
  ]);
});
