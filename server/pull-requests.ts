import { Store, now } from "./store.ts";
import type {
  PullRequestObservation,
  PullRequestState,
  WorkItem,
} from "../shared/types.ts";
import {
  attention,
  createWorkItem,
  enqueue,
  repairWork,
  resolveAttention,
} from "./workflow.ts";
import { noChecksAfterMs } from "../shared/pull-requests.ts";

/** A pull request the worker should read, and what it needs to read it. */
export interface PullRequestTarget {
  workItemId: string;
  remote: string;
  number: number;
  /** Feedback before this time has already been handed to the implementer. */
  since?: string;
  /** Failed checks would go to the implementer, so their logs are needed. */
  readLogs: boolean;
}
/** What the worker should do on GitHub after an observation. */
export interface PullRequestActions {
  /** Mark the draft ready for the owner's review. */
  ready?: boolean;
  /** Turn the pull request back into a draft while the agent works on it. */
  draft?: boolean;
  /** GitHub Actions jobs, by check id, to run again once. */
  rerun?: string[];
}
/** A rerun that has not replaced the failed check by then did not start. */
export const rerunStartMs = 10 * 60_000;
/** Work whose CI and review comments the workspace acts on. */
const followed: WorkItem["status"][] = ["checking", "in_review"];

/**
 * An open pull request is watched whenever no run of its work is active, so a
 * merge or close is noticed even while the work is paused for the owner.
 */
function watched(store: Store, work: WorkItem) {
  return (
    !!work.pullRequestNumber &&
    !!work.repositoryId &&
    work.pullRequestState?.state === "open" &&
    !["delivered", "closed"].includes(work.status) &&
    !store
      .list("runs")
      .some(
        (run) =>
          run.workItemId === work.id &&
          ["queued", "running", "paused"].includes(run.status),
      )
  );
}

export function watchedPullRequests(store: Store): PullRequestTarget[] {
  return store
    .list("workItems")
    .filter((work) => watched(store, work))
    .map((work) => ({
      workItemId: work.id,
      remote: store.require("repositories", work.repositoryId!).remote,
      number: work.pullRequestNumber!,
      since: work.feedbackCursor,
      readLogs: followed.includes(work.status),
    }));
}

/**
 * Applies one read of a work item's pull request: merged work is delivered,
 * owner comments and failed CI go back to the implementer, and a green draft
 * becomes ready for the owner's review. Returns what to change on GitHub.
 * Paused or failed work only follows a merge or close.
 */
export function observePullRequest(
  store: Store,
  id: string,
  observed: PullRequestObservation | { error: string },
): PullRequestActions {
  return store.transaction(() => {
    let work = store.require("workItems", id);
    const previous = work.pullRequestState;
    if (!previous || !watched(store, work)) return {};
    if ("error" in observed) {
      if (previous.error !== observed.error)
        store.put("workItems", {
          ...work,
          pullRequestState: {
            ...previous,
            error: observed.error,
            observedAt: now(),
          },
        });
      return {};
    }
    // A failed check that was just run again is waiting on its rerun.
    const stale = new Set(
      (previous.rerun || [])
        .filter((r) => Date.now() - Date.parse(r.at) < rerunStartMs)
        .map((r) => r.id),
    );
    const state: PullRequestState = {
      ...previous,
      state: observed.state,
      draft: observed.draft,
      headCommit: observed.headCommit,
      conflicting: observed.conflicting,
      checks: observed.checks.map(({ log: _log, ...check }) =>
        check.status === "failed" && stale.has(check.id)
          ? { ...check, status: "pending" }
          : check,
      ),
      previewUrl: observed.previewUrl || previous.previewUrl,
      observedAt: previous.observedAt,
      error: undefined,
    };
    // Every write refreshes open pages; an unchanged pull request is not news.
    if (JSON.stringify(state) !== JSON.stringify(previous))
      work = store.put("workItems", {
        ...work,
        pullRequestState: { ...state, observedAt: now() },
      });
    if (observed.state === "merged") {
      deliver(store, work);
      return {};
    }
    if (observed.state === "closed") {
      store.put("workItems", {
        ...work,
        status: "closed",
        question: undefined,
        resumeStatus: undefined,
      });
      resolveAttention(store, work.id);
      return {};
    }
    if (!followed.includes(work.status)) return {};
    // A head the workspace did not push belongs to whoever pushed it.
    if (observed.headCommit !== work.headCommit) return {};
    const backToDraft: PullRequestActions = observed.draft
      ? {}
      : { draft: true };
    const feedback = observed.feedback.filter(
      (item) => !work.feedbackCursor || item.createdAt > work.feedbackCursor,
    );
    if (feedback.length) {
      // The owner's review is a new cycle, without an upstream merge.
      work = store.put("workItems", {
        ...work,
        repairRounds: 0,
        reviewedCommit: undefined,
        feedbackCursor: feedback
          .map((item) => item.createdAt)
          .sort()
          .at(-1),
        feedback: ownerFeedback(feedback),
      });
      resolveAttention(store, work.id, "acceptance");
      enqueue(store, "implementation", work);
      return backToDraft;
    }
    if (observed.conflicting) {
      work = store.put("workItems", {
        ...work,
        integrateUpstream: true,
        reviewedCommit: undefined,
        feedback:
          "The pull request conflicts with the upstream branch. Merge upstream and resolve the conflicts, preserving both sides' intent.",
      });
      resolveAttention(store, work.id, "acceptance");
      enqueue(store, "implementation", work);
      return backToDraft;
    }
    // Failures found together are handled in one round, and GitHub reruns a
    // job only once its whole workflow run has finished.
    if (state.checks.some((check) => check.status === "pending")) return {};
    const failed = observed.checks.filter((check) => check.status === "failed");
    // Flaky jobs get one more run before an agent spends a round on them.
    const retry = failed.filter(
      (check) =>
        check.rerunnable &&
        !previous.rerun?.some((done) => done.key === check.key),
    );
    if (retry.length) {
      store.put("workItems", {
        ...work,
        pullRequestState: {
          ...state,
          rerun: [
            ...(previous.rerun || []),
            ...retry.map(({ id, key }) => ({ id, key, at: now() })),
          ],
        },
      });
      return { rerun: retry.map((check) => check.id) };
    }
    if (failed.length) {
      resolveAttention(store, work.id, "acceptance");
      repairWork(
        store,
        store.put("workItems", { ...work, reviewedCommit: undefined }),
        ciFeedback(failed),
      );
      return backToDraft;
    }
    if (
      !observed.checks.length &&
      Date.now() - Date.parse(previous.pushedAt) < noChecksAfterMs
    )
      return {};
    if (work.status === "in_review") return {};
    // The owner is asked to review once GitHub shows the pull request as ready.
    if (observed.draft) return { ready: true };
    store.put("workItems", { ...work, status: "in_review" });
    attention(
      store,
      work,
      "acceptance",
      `Review the pull request: ${work.title}`,
      [
        observed.checks.length
          ? "CI passed and the independent review found no remaining issues."
          : "The repository reports no CI checks; the independent review found no remaining issues.",
        "Review it on GitHub: merging accepts the work, and comments go back to the agent.",
        work.pullRequest,
        state.previewUrl ? `Preview: ${state.previewUrl}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    return {};
  });
}

/**
 * Merged work is delivered. A recorded next milestone becomes a draft that the
 * owner plans or archives: it is the planner's record, and a planner can
 * mistake the work's own remaining steps for a follow-up.
 */
function deliver(store: Store, work: WorkItem) {
  store.put("workItems", {
    ...work,
    status: "delivered",
    question: undefined,
    resumeStatus: undefined,
  });
  resolveAttention(store, work.id);
  if (!work.nextMilestone?.trim()) return;
  const { workItem } = createWorkItem(store, {
    projectId: work.projectId,
    description: work.nextMilestone,
    repositoryId: work.repositoryId,
    documentIds: work.documentIds,
    dependsOn: [work.id],
  });
  attention(
    store,
    workItem,
    "approval",
    "Plan the next milestone?",
    `"${work.title}" was merged with this follow-up recorded. Plan it if you still want it, or archive it.`,
  );
}

function ownerFeedback(items: PullRequestObservation["feedback"]) {
  const comments = items
    .map(
      (item) =>
        `- ${item.author}${item.path ? ` on ${item.path}${item.line ? `:${item.line}` : ""}` : ""}: ${item.body}`,
    )
    .join("\n");
  return `The owner commented on the pull request. Address this feedback within the approved scope, and say in your final message how you addressed each point:\n\n${comments}`.slice(
    0,
    20_000,
  );
}

function ciFeedback(failed: PullRequestObservation["checks"]) {
  return `CI checks failed on the pull request. Fix these failures within the approved scope; if a failure is unrelated to this change or needs something the repository cannot provide, say so instead of working around it.\n\n${failed
    .map(
      (check) =>
        `## ${check.name}${check.url ? ` (${check.url})` : ""}\n\n${check.log ? `\`\`\`\n${check.log.slice(-6000)}\n\`\`\`` : "No log was available."}`,
    )
    .join("\n\n")}`.slice(0, 20_000);
}
