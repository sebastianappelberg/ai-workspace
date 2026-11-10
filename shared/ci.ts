// How a CI result on delivered work reads, shared by the session UI, push
// notices and the server.
import type { CiFailure, CiReport } from "./types.ts";

/** "Release / release / Publish to npm": workflow, job, first failed step. */
export const ciFailureTitle = (f: CiFailure) =>
  [f.workflow, f.job, ...f.steps.slice(0, 1)].filter(Boolean).join(" / ");

/** One line on GitHub Actions after a merge, e.g. "CI failed after merge: …". */
export function ciHeadline(ci: CiReport) {
  switch (ci.status) {
    case "pending":
      return ci.failures.length
        ? `CI failing after merge: ${ci.failures.map(ciFailureTitle).join(", ")} (other runs still running)`
        : "Following CI after merge";
    case "incomplete":
      return "CI runs read after merge passed, but GitHub reported more runs than the workbench reads; check the rest on GitHub";
    case "passed":
      return "CI passed after merge";
    case "none":
      return "No GitHub Actions ran after merge";
    case "timed_out":
      return ci.failures.length
        ? `CI failed after merge: ${ci.failures.map(ciFailureTitle).join(", ")} (other runs still running)`
        : "CI was still running 30 minutes after merge; no longer following it";
    case "failed":
      return ci.failures.length
        ? `CI failed after merge: ${ci.failures.map(ciFailureTitle).join(", ")}`
        : `CI failed after merge: ${ci.runs
            .filter(
              (r) =>
                r.conclusion &&
                !["success", "neutral", "skipped"].includes(r.conclusion),
            )
            .map((r) => r.name)
            .join(", ")}`;
  }
}
