import type { PullRequestState } from "./types.ts";

/** A repository without CI reports no checks; after this long, none are coming. */
export const noChecksAfterMs = 3 * 60_000;

/**
 * What a draft pull request is waiting for before the owner's review, so the
 * wait for checks that may never come is not mistaken for a stuck item.
 */
export function checkingWait(pr: PullRequestState, at = Date.now()) {
  if (pr.checks.some((check) => check.status === "pending"))
    return "CI is running on the draft";
  if (pr.checks.some((check) => check.status === "failed"))
    return "CI failed; the agent will repair it";
  if (pr.checks.length) return "CI passed; marking it ready for your review";
  const until = Date.parse(pr.pushedAt) + noChecksAfterMs;
  if (until <= at)
    return "No CI checks reported; marking it ready for your review";
  const time = new Date(until).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return `No CI checks yet; ready for your review at ${time} if none start`;
}
