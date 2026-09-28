import test from "node:test";
import assert from "node:assert/strict";
import { checkingWait, noChecksAfterMs } from "../shared/pull-requests.ts";
import type { PullRequestCheck, PullRequestState } from "../shared/types.ts";

const pushedAt = "2026-09-28T17:26:32.000Z";
const pr = (checks: PullRequestCheck["status"][] = []): PullRequestState => ({
  state: "open",
  draft: true,
  headCommit: "head",
  conflicting: false,
  checks: checks.map((status, index) => ({
    id: String(index),
    key: String(index),
    name: `check ${index}`,
    status,
  })),
  pushedAt,
});

test("a draft without checks says when it will be ready without CI", () => {
  const at = Date.parse(pushedAt) + 60_000;
  assert.match(
    checkingWait(pr(), at),
    /^No CI checks yet; ready for your review at \S+/,
  );
  assert.equal(
    checkingWait(pr(), Date.parse(pushedAt) + noChecksAfterMs),
    "No CI checks reported; marking it ready for your review",
  );
});

test("a draft with checks reports what CI is doing", () => {
  assert.equal(
    checkingWait(pr(["passed", "pending"])),
    "CI is running on the draft",
  );
  assert.equal(
    checkingWait(pr(["passed", "failed"])),
    "CI failed; the agent will repair it",
  );
  assert.equal(
    checkingWait(pr(["passed"])),
    "CI passed; marking it ready for your review",
  );
});
