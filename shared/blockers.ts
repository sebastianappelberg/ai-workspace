import type { Run, StopReason, WorkItem } from "./types.ts";
import { parseReport } from "./reports.ts";

/** Why a work item cannot move on without the owner, in the owner's terms. */
export interface Blocker {
  kind:
    | StopReason
    | "question"
    | "review_findings"
    | "ci_failed"
    | "failed"
    | "unknown";
  title: string;
  detail: string;
  runId?: string;
  retryAt?: string;
  findings?: string[];
  /** The tail of the run's own output, when it adds to the explanation. */
  evidence?: string;
}
const harnessName = (harness?: Run["harness"]) =>
  harness === "claude" ? "Claude" : harness === "codex" ? "Codex" : "The agent";
const roleName = (role: Run["role"]) => role.replaceAll("_", " ");
/** The last few meaningful lines of an output, not the whole wall of text. */
export function outputTail(output: string, lines = 6, length = 800) {
  const tail = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .slice(-lines)
    .join("\n");
  return tail.length > length ? `…${tail.slice(-length)}` : tail;
}
/** Harness output that means the subscription login, not the task, failed. */
export const authFailure =
  /failed to authenticate|oauth (session|token)|not logged in|log ?in again|please run \/login|invalid api key|authentication (failed|required|error)|\b401 unauthorized\b/i;
/** Classifies a stopped run, preferring the reason recorded when it stopped. */
export function stopReason(run: Run): StopReason | undefined {
  if (run.stopReason) return run.stopReason;
  const output = run.output || "";
  if (/native session is unavailable/i.test(output)) return "session_reset";
  if (/Worker (interrupted|stopped before execution)/i.test(output))
    return "interrupted";
  if (authFailure.test(output)) return "auth";
  if (run.status === "paused" && run.retryAt) return "quota";
}
/**
 * Why a stopped run cannot continue on another harness or model, or undefined
 * when it can. Only a usage limit or expired sign-in, which are tied to one
 * harness, qualify: other stops, such as an interrupted worker, may leave a
 * container working on the checkout.
 */
export function continueProblem(
  run: Run,
  runs: Run[],
  work?: WorkItem,
): string | undefined {
  if (run.harness === "system") return "System runs cannot switch harness";
  if (run.supersededBy) return "This run was already continued";
  if (!["paused", "failed"].includes(run.status))
    return "Only paused or failed runs can continue elsewhere";
  if (!run.workItemId && !run.conversationId)
    return "This run cannot continue elsewhere";
  if (!["quota", "auth"].includes(stopReason(run) || ""))
    return "Only runs stopped by a usage limit or expired sign-in can continue elsewhere";
  const latest = runs
    .filter((r) =>
      run.workItemId
        ? r.workItemId === run.workItemId
        : r.conversationId === run.conversationId,
    )
    .at(-1);
  if (latest?.id !== run.id)
    return "Only the latest run can continue elsewhere";
  if (work?.question) return "Answer the agent's question first";
}
export function workBlocker(work: WorkItem, runs: Run[]): Blocker | undefined {
  if (work.question)
    return {
      kind: "question",
      title: "The agent is waiting for your answer",
      detail: work.question,
    };
  if (!["paused", "failed"].includes(work.status)) return;
  const run = runs.filter((r) => r.workItemId === work.id).at(-1);
  if (!run)
    return {
      kind: "unknown",
      title: "Work is paused",
      detail: "No run explains the pause. Resume to continue.",
    };
  const base = { runId: run.id, retryAt: run.retryAt };
  // Review findings and CI failures stop here after the automatic repair
  // rounds of the current cycle, as in repairWork.
  const rounds = (work.repairRounds || 0) + 1;
  const after = rounds > 1 ? ` after ${rounds} rounds` : "";
  if (
    run.status === "succeeded" &&
    run.role === "code_review" &&
    run.reviewPassed !== true
  ) {
    const report = parseReport(run.output, true);
    const findings = report?.findings ?? [];
    const count = findings.length
      ? `${findings.length} ${findings.length === 1 ? "issue" : "issues"}`
      : "issues";
    return {
      ...base,
      kind: "review_findings",
      title: `Independent code review found ${count}${after}`,
      detail:
        report?.summary ||
        (report ? "" : outputTail(run.output)) ||
        "Decide how to address the review before continuing.",
      findings,
    };
  }
  // CI kept failing on the pull request after the automatic repair rounds.
  if (run.status === "succeeded" && run.role === "delivery") {
    const failed = (work.pullRequestState?.checks || []).filter(
      (check) => check.status === "failed",
    );
    return {
      ...base,
      kind: "ci_failed",
      title: `CI checks failed${after}`,
      detail:
        "Resume to let the agent try again, or fix it on the pull request yourself.",
      findings: failed.map((check) => check.name),
    };
  }
  const evidence = outputTail(run.output || "");
  switch (stopReason(run)) {
    case "quota":
      return {
        ...base,
        kind: "quota",
        title: `${harnessName(run.harness)} usage limit reached`,
        detail: run.retryAt
          ? "The run retries automatically when the limit resets, or continue now with another harness or model."
          : "Resume once the subscription limit has reset, or continue now with another harness or model.",
        evidence,
      };
    case "auth":
      return {
        ...base,
        kind: "auth",
        title: `${harnessName(run.harness)} sign-in needs renewal`,
        detail: `The ${harnessName(run.harness)} subscription login expired or was rejected. This is a sign-in problem, not a repository permission problem. Sign in again (npm run local:login on the host), then resume, or continue now with another harness.`,
        evidence,
      };
    case "interrupted":
      return {
        ...base,
        kind: "interrupted",
        title: "The run was interrupted",
        detail:
          "The worker stopped while this run was active. Its working storage is preserved; resume to continue where it left off.",
      };
    case "session_reset":
      return {
        ...base,
        kind: "session_reset",
        title: "Starting a fresh agent session",
        detail:
          "The previous native session could not be resumed. The run continues in a fresh session with the saved context.",
      };
  }
  return {
    ...base,
    kind: "failed",
    title: `The ${roleName(run.role)} run ${run.status === "paused" ? "paused" : "failed"}`,
    detail: evidence || "The run stopped without output. Resume to retry.",
  };
}
