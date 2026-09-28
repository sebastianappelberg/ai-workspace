import type { Run, WorkItem } from "./types.ts";

export function associatedWorkRuns(work: WorkItem, runs: Run[]) {
  return runs.filter(
    (run) =>
      run.workItemId === work.id ||
      (!!work.conversationId && run.conversationId === work.conversationId),
  );
}

/** Keep this rule shared by the owner action and its disabled UI state. */
export function archiveProblem(
  work: WorkItem,
  runs: Run[],
  items: WorkItem[],
): string | undefined {
  if (work.archivedAt) return undefined;
  const dependent = items.filter(
    (item) =>
      !item.archivedAt &&
      item.id !== work.id &&
      item.dependsOn.includes(work.id),
  );
  if (dependent.length)
    return `Required by ${dependent.map((item) => item.title).join(", ")}`;
  const related = associatedWorkRuns(work, runs);
  if (related.some((run) => run.status === "running"))
    return "Wait for the running agent to finish";
  if (
    related.some(
      (run) =>
        (run.status === "paused" || run.status === "queued") &&
        (run.startedAt ||
          run.agentStarted ||
          run.finishedAt ||
          run.stopReason ||
          run.containerName ||
          run.leaseUntil),
    ) ||
    related.some((run) => run.startedAt && !run.finishedAt)
  )
    return "Resume or reconcile the interrupted execution first";
  if (
    related.some(
      (run) =>
        ["implementation", "code_review", "delivery"].includes(run.role) &&
        (run.role !== "implementation" ||
          run.startedAt ||
          run.agentStarted ||
          run.finishedAt ||
          !["queued", "paused"].includes(run.status)),
    ) ||
    work.baseCommit ||
    work.headCommit ||
    work.reviewedCommit ||
    work.branch ||
    work.pullRequest ||
    work.pullRequestNumber ||
    work.pullRequestState ||
    work.feedbackCursor ||
    work.feedback ||
    [
      "code_review",
      "delivering",
      "checking",
      "in_review",
      "accepted",
      "delivered",
      "closed",
    ].includes(work.status)
  )
    return "Implementation or delivery has already started";
  if (
    work.status === "implementing" &&
    !related.some(
      (run) =>
        run.role === "implementation" &&
        ["queued", "paused"].includes(run.status),
    )
  )
    return "Execution history needs reconciliation first";
  if (["paused", "failed"].includes(work.status) && !related.length)
    return "Execution history needs reconciliation first";
  return undefined;
}
