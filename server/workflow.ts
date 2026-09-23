import { randomBytes } from "node:crypto";
import { projectDiagnostics } from "./diagnostics.ts";
import { Store, entity, now } from "./store.ts";
import type { Run, RunRole, WorkItem, WorkStatus } from "../shared/types.ts";
import {
  repositorySetupSchema,
  repositoryAttention,
  resolveRepositoryAttention,
  type RepositorySetup,
} from "./repositories.ts";

const roleState: Partial<Record<RunRole, WorkStatus>> = {
  planning: "planning",
  plan_review: "plan_review",
  implementation: "implementing",
  verification: "verifying",
  code_review: "code_review",
  delivery: "delivering",
};
export function attention(
  store: Store,
  work: WorkItem,
  kind: "approval" | "acceptance" | "run",
  title: string,
  detail: string,
) {
  const existing = store
    .list("attention")
    .find((a) => a.subjectId === work.id && a.kind === kind && !a.resolvedAt);
  store.put("attention", {
    ...(existing || entity()),
    projectId: work.projectId,
    kind,
    subjectId: work.id,
    title,
    detail,
    readAt: undefined,
  });
}
function resolveAttention(store: Store, id: string) {
  for (const a of store
    .list("attention")
    .filter((a) => a.subjectId === id && !a.resolvedAt))
    store.put("attention", { ...a, resolvedAt: now() });
}
export function enqueue(
  store: Store,
  role: RunRole,
  work?: WorkItem,
  conversationId?: string,
): Run {
  const settings = store.require("settings", "settings");
  const config =
    settings.roles[
      role === "plan_review" || role === "code_review"
        ? "review"
        : role === "implementation"
          ? "implementation"
          : role === "conversation"
            ? "conversation"
            : "planning"
    ];
  const system = role === "verification" || role === "delivery";
  if (!system && !config.model.trim())
    throw new Error(
      "Configure an explicit model for this role in Settings first",
    );
  if (
    store
      .list("runs")
      .some(
        (r) =>
          (work
            ? r.workItemId === work.id
            : r.conversationId === conversationId) &&
          ["queued", "running", "paused"].includes(r.status),
      )
  )
    throw new Error("This item already has an active run");
  const previous = store
    .list("runs")
    .filter((r) =>
      work ? r.workItemId === work.id : r.conversationId === conversationId,
    );
  if (work && role === "implementation" && !work.planApprovedAt)
    throw new Error("Implementation requires an approved plan");
  if (
    work &&
    role === "delivery" &&
    (!work.acceptedAt ||
      !work.headCommit ||
      work.headCommit !== work.verifiedCommit ||
      work.headCommit !== work.reviewedCommit)
  )
    throw new Error(
      "Delivery requires acceptance of the verified and reviewed commit",
    );
  if (role === "plan_review" || role === "code_review") {
    const author = previous
      .filter(
        (r) =>
          r.role === (role === "plan_review" ? "planning" : "implementation") &&
          r.status === "succeeded",
      )
      .at(-1);
    if (!author || author.harness === config.harness)
      throw new Error("Review must use a harness independent of the author");
  }
  const run = store.put("runs", {
    ...entity(),
    workItemId: work?.id,
    conversationId,
    projectId:
      work?.projectId ||
      store.require("conversations", conversationId!).projectId,
    role,
    harness: system ? "system" : config.harness,
    model: system ? "system" : config.model,
    effort: config.effort,
    status: "queued",
    attempt: previous.filter((r) => r.role === role).length + 1,
    checkpoint: previous.slice(-1)[0]?.output || "",
    output: "",
  });
  if (work && roleState[role])
    store.put("workItems", { ...work, status: roleState[role]! });
  return run;
}
export function validateScope(store: Store, work: WorkItem) {
  store.require("projects", work.projectId);
  for (const id of work.documentIds)
    if (store.require("documents", id).projectId !== work.projectId)
      throw new Error("Document belongs to another project");
  if (
    work.repositoryId &&
    store.require("repositories", work.repositoryId).projectId !==
      work.projectId
  )
    throw new Error("Repository belongs to another project");
  for (const id of work.dependsOn) {
    if (id === work.id) throw new Error("Dependency cycle");
    store.require("workItems", id);
  }
  const visit = (id: string, trail: Set<string>) => {
    if (trail.has(id)) throw new Error("Dependency cycle");
    const next = new Set(trail).add(id);
    for (const dep of (id === work.id ? work : store.require("workItems", id))
      .dependsOn)
      visit(dep, next);
  };
  visit(work.id, new Set());
}
export function workAction(
  store: Store,
  id: string,
  action: string,
  feedback?: string,
) {
  return store.transaction(() => {
    let work = store.require("workItems", id);
    validateScope(store, work);
    switch (action) {
      case "plan":
        if (!["draft", "awaiting_approval"].includes(work.status))
          throw new Error("Work is not ready for planning");
        if (!work.repositoryId)
          throw new Error("Select one repository before planning");
        if (
          ![undefined, "ready"].includes(
            store.require("repositories", work.repositoryId).setupStatus,
          )
        )
          throw new Error("Repository setup must finish before planning");
        work = store.put("workItems", {
          ...work,
          productionApprovedAt: undefined,
          planApprovedAt: undefined,
        });
        enqueue(store, "planning", work);
        break;
      case "approve":
        if (work.status !== "awaiting_approval")
          throw new Error("Independent plan review must pass first");
        if (
          !store
            .list("runs")
            .some(
              (r) =>
                r.workItemId === id &&
                r.role === "plan_review" &&
                r.status === "succeeded" &&
                r.reviewPassed,
            )
        )
          throw new Error("Missing independent plan review");
        if (work.productionChange && !work.productionApprovedAt)
          throw new Error("Approve the production change explicitly first");
        work = store.put("workItems", {
          ...work,
          planApprovedAt: now(),
          status: "queued",
        });
        enqueue(store, "implementation", work);
        break;
      case "approve_production":
        if (work.status !== "awaiting_approval" || !work.productionChange)
          throw new Error("No production approval is pending");
        store.put("workItems", { ...work, productionApprovedAt: now() });
        break;
      case "feedback":
        if (
          !["awaiting_acceptance", "awaiting_approval"].includes(work.status) ||
          !feedback?.trim()
        )
          throw new Error(
            "Feedback is available at a review gate and cannot be empty",
          );
        work = store.put("workItems", {
          ...work,
          feedback,
          acceptedAt: undefined,
          verifiedCommit: undefined,
          reviewedCommit: undefined,
          productionApprovedAt:
            work.status === "awaiting_approval"
              ? undefined
              : work.productionApprovedAt,
        });
        enqueue(
          store,
          work.status === "awaiting_approval" ? "planning" : "implementation",
          work,
        );
        break;
      case "accept":
        if (
          work.status !== "awaiting_acceptance" ||
          !work.headCommit ||
          work.headCommit !== work.verifiedCommit ||
          work.headCommit !== work.reviewedCommit
        )
          throw new Error(
            "Acceptance requires verification and independent review of the current commit",
          );
        work = store.put("workItems", {
          ...work,
          status: "accepted",
          acceptedAt: now(),
        });
        enqueue(store, "delivery", work);
        break;
      case "resume": {
        if (!["paused", "failed"].includes(work.status))
          throw new Error("Work is not paused or failed");
        const run = store
          .list("runs")
          .filter((r) => r.workItemId === id)
          .at(-1);
        if (
          run?.status === "succeeded" &&
          ["plan_review", "code_review"].includes(run.role) &&
          run.reviewPassed !== true
        ) {
          enqueue(
            store,
            run.role === "plan_review" ? "planning" : "implementation",
            work,
          );
          break;
        }
        if (!run || !["paused", "failed"].includes(run.status))
          throw new Error("No resumable run");
        // Reuse the run id: the worker reconciles its named container and durable result before execution.
        store.put("runs", {
          ...run,
          status: "queued",
          retryAt: undefined,
          leaseToken: undefined,
          leaseUntil: undefined,
        });
        store.put("workItems", {
          ...work,
          status: roleState[run.role] || "queued",
        });
        break;
      }
      default:
        throw new Error("Unknown action");
    }
    if (action !== "approve_production") resolveAttention(store, id);
    return store.require("workItems", id);
  });
}
export function buildContext(store: Store, run: Run) {
  const project = store.require("projects", run.projectId);
  const work = run.workItemId
    ? store.require("workItems", run.workItemId)
    : undefined;
  if (work && work.projectId !== run.projectId)
    throw new Error("Work context mismatch");
  if (work) validateScope(store, work);
  const documents = (work?.documentIds || []).map((id) => {
    const doc = store.require("documents", id);
    return {
      ...doc,
      revision: store
        .list("revisions")
        .find((r) => r.documentId === id && r.number === doc.revision),
    };
  });
  const conversation = run.conversationId
    ? store.require("conversations", run.conversationId)
    : undefined;
  if (conversation && conversation.projectId !== run.projectId)
    throw new Error("Conversation context mismatch");
  const messages = conversation
    ? store.list("messages").filter((m) => m.conversationId === conversation.id)
    : [];
  const dependencyCommits = (work?.dependsOn || [])
    .map((id) => store.require("workItems", id))
    .filter((dependency) => dependency.repositoryId === work?.repositoryId)
    .map((dependency) => ({
      id: dependency.id,
      headCommit: dependency.headCommit,
      pullRequest: dependency.pullRequest,
    }));
  const readyRepositories = conversation
    ? store
        .list("repositories")
        .filter(
          (repo) =>
            repo.projectId === run.projectId &&
            (!repo.setupStatus || repo.setupStatus === "ready"),
        )
    : [];
  const repositoryId =
    run.repositoryId ||
    work?.repositoryId ||
    conversation?.repositoryId ||
    (readyRepositories.length === 1 ? readyRepositories[0].id : undefined);
  const repository = repositoryId
    ? store.require("repositories", repositoryId)
    : undefined;
  if (repository && repository.projectId !== run.projectId)
    throw new Error("Repository context mismatch");
  return {
    project,
    work,
    documents,
    conversation,
    messages,
    handover: run.checkpoint,
    dependencyCommits,
    repository,
    diagnostics: conversation
      ? projectDiagnostics(store, run.projectId, conversation.diagnosticRunId)
      : undefined,
  };
}
export function claimRun(store: Store) {
  return store.transaction(() => {
    const time = Date.now();
    store.put("meta", { ...entity("worker:lastSeen"), value: now() });
    for (const run of store.list("runs")) {
      if (run.status === "running" && Date.parse(run.leaseUntil || "") < time) {
        store.put("runs", {
          ...run,
          status: "paused",
          output: `${run.output}\nWorker interrupted. Resume reconciles the existing container before proceeding.`,
        });
        if (run.repositoryId)
          repositoryAttention(
            store,
            run.repositoryId,
            "Repository setup was interrupted. Resume to continue from its saved checkout.",
          );
        if (run.workItemId) {
          const work = store.require("workItems", run.workItemId);
          store.put("workItems", {
            ...work,
            status: "paused",
            resumeStatus: work.status,
          });
          attention(
            store,
            work,
            "run",
            "Run interrupted",
            "Working storage is preserved. Resume to reconcile execution.",
          );
        }
      }
      if (
        run.status === "paused" &&
        run.retryAt &&
        Date.parse(run.retryAt) <= time
      )
        store.put("runs", { ...run, status: "queued", retryAt: undefined });
    }
    const runs = store.list("runs");
    if (
      runs.filter((r) => r.status === "running").length >=
      store.require("settings", "settings").concurrency
    )
      return null;
    const run = runs.find((r) => {
      if (r.status !== "queued") return false;
      if (
        r.repositoryId &&
        !r.model.trim() &&
        !store.require("settings", "settings").roles.planning.model.trim()
      )
        return false;
      const work = r.workItemId
        ? store.require("workItems", r.workItemId)
        : undefined;
      if (!work) return true;
      if (
        work.dependsOn.some(
          (id) => store.require("workItems", id).status !== "delivered",
        )
      )
        return false;
      // Paused executions retain their repository lock until reconciled.
      return !runs.some(
        (other) =>
          other.id !== r.id &&
          ["running", "paused"].includes(other.status) &&
          other.workItemId &&
          other.workItemId !== work.id &&
          store.require("workItems", other.workItemId).repositoryId ===
            work.repositoryId,
      );
    });
    if (!run) return null;
    const claimed = store.put("runs", {
      ...run,
      ...(run.repositoryId && !run.model.trim()
        ? store.require("settings", "settings").roles.planning
        : {}),
      status: "running",
      startedAt: run.startedAt || now(),
      leaseUntil: new Date(time + 90_000).toISOString(),
      leaseToken: randomBytes(24).toString("hex"),
    });
    if (run.workItemId) {
      const work = store.require("workItems", run.workItemId);
      store.put("workItems", {
        ...work,
        status: roleState[run.role] || work.status,
      });
    }
    return { run: claimed, context: buildContext(store, claimed) };
  });
}
export interface RunResult {
  agentStarted?: boolean;
  repositorySetup?: RepositorySetup;
  status: "succeeded" | "failed" | "paused";
  output: string;
  sessionId?: string;
  actualModel?: string;
  baseCommit?: string;
  headCommit?: string;
  reviewPassed?: boolean;
  retryAt?: string;
  pullRequest?: string;
  invalidated?: boolean;
}
export function completeRun(
  store: Store,
  id: string,
  lease: string,
  result: RunResult,
) {
  return store.transaction(() => {
    const run = store.require("runs", id);
    if (run.leaseToken !== lease) throw new Error("Stale execution lease");
    if (run.status === "succeeded") return run; // repeated delivery of the same result is harmless
    if (run.status !== "running") throw new Error("Run is not running");
    if (!run.leaseUntil || Date.parse(run.leaseUntil) <= Date.now())
      throw new Error("Execution lease expired");
    const completed = store.put("runs", {
      ...run,
      ...result,
      output: result.output.slice(-200_000),
      finishedAt: now(),
      leaseUntil: undefined,
    });
    if (run.repositoryId) {
      const repo = store.require("repositories", run.repositoryId);
      if (result.status === "succeeded") {
        const setup = repositorySetupSchema.parse(result.repositorySetup);
        store.put("repositories", {
          ...repo,
          path: setup.path,
          defaultBranch: setup.defaultBranch,
          verification: setup.verification,
          setupSummary: setup.summary,
          setupQuestion: setup.question,
          setupStatus: setup.question ? "needs_input" : "ready",
        });
        resolveRepositoryAttention(store, repo.id);
        if (setup.question) repositoryAttention(store, repo.id, setup.question);
      } else repositoryAttention(store, repo.id, result.output);
      return completed;
    }
    if (run.conversationId) {
      if (result.status === "succeeded") {
        if (run.purpose === "wrap")
          store.put("conversations", {
            ...store.require("conversations", run.conversationId),
            wrapDraft: result.output,
          });
        else
          store.put("messages", {
            ...entity(`reply-${run.id}`),
            conversationId: run.conversationId,
            role: "assistant",
            content: result.output,
            runId: run.id,
          });
        resolveAttention(store, run.conversationId);
      } else
        store.put("attention", {
          ...entity(`run-${run.id}`),
          projectId: run.projectId,
          kind: "run",
          subjectId: run.conversationId,
          title: "Conversation needs attention",
          detail: result.output.slice(-1500),
        });
      return completed;
    }
    let work = store.require("workItems", run.workItemId!);
    if (result.status !== "succeeded") {
      if (
        result.status === "failed" &&
        run.role === "verification" &&
        run.attempt < store.require("settings", "settings").maxReviewAttempts
      ) {
        work = store.put("workItems", {
          ...work,
          feedback: `Automated verification failed. Fix this within the approved scope:\n${result.output}`,
          verifiedCommit: undefined,
          reviewedCommit: undefined,
          acceptedAt: undefined,
        });
        enqueue(store, "implementation", work);
        return completed;
      }
      store.put("workItems", {
        ...work,
        status: result.status,
        resumeStatus: work.status,
      });
      attention(
        store,
        work,
        "run",
        result.status === "paused" ? "Work paused" : "Run needs attention",
        result.output.slice(-1500),
      );
      return completed;
    }
    const rounds = store
      .list("runs")
      .filter((r) => r.workItemId === work.id && r.role === run.role).length;
    const retryReview = (role: "planning" | "implementation") => {
      if (rounds >= store.require("settings", "settings").maxReviewAttempts) {
        store.put("workItems", {
          ...work,
          status: "paused",
          feedback: result.output,
        });
        attention(store, work, "run", "Review needs your input", result.output);
      } else
        enqueue(
          store,
          role,
          store.put("workItems", { ...work, feedback: result.output }),
        );
    };
    switch (run.role) {
      case "planning":
        work = store.put("workItems", { ...work, plan: result.output });
        enqueue(store, "plan_review", work);
        break;
      case "plan_review":
        if (result.reviewPassed !== true) retryReview("planning");
        else {
          store.put("workItems", { ...work, status: "awaiting_approval" });
          attention(
            store,
            work,
            "approval",
            `Approve plan: ${work.title}`,
            result.output,
          );
        }
        break;
      case "implementation":
        if (!result.headCommit || !result.baseCommit)
          throw new Error("Implementation must identify its commits");
        work = store.put("workItems", {
          ...work,
          headCommit: result.headCommit,
          baseCommit: result.baseCommit,
          verifiedCommit: undefined,
          reviewedCommit: undefined,
          acceptedAt: undefined,
          branch: `workspace/${work.id}`,
        });
        enqueue(store, "verification", work);
        break;
      case "verification":
        if (result.headCommit !== work.headCommit)
          throw new Error("Verification commit changed");
        work = store.put("workItems", {
          ...work,
          verifiedCommit: result.headCommit,
        });
        enqueue(store, "code_review", work);
        break;
      case "code_review":
        if (result.headCommit !== work.headCommit)
          throw new Error("Review commit changed");
        if (result.reviewPassed !== true) retryReview("implementation");
        else {
          store.put("workItems", {
            ...work,
            reviewedCommit: result.headCommit,
            status: "awaiting_acceptance",
          });
          attention(
            store,
            work,
            "acceptance",
            `Accept result: ${work.title}`,
            "Verification and independent review passed. Acceptance authorizes a branch and pull request.",
          );
        }
        break;
      case "delivery":
        if (result.invalidated) {
          work = store.put("workItems", {
            ...work,
            acceptedAt: undefined,
            reviewedCommit: undefined,
            verifiedCommit: undefined,
            feedback:
              "The upstream branch changed. Integrate current upstream, then verify and review again.",
          });
          enqueue(store, "implementation", work);
        } else {
          if (!result.pullRequest?.startsWith("https://github.com/"))
            throw new Error("Delivery requires a pull request");
          store.put("workItems", {
            ...work,
            status: "delivered",
            pullRequest: result.pullRequest,
          });
          resolveAttention(store, work.id);
          if (work.nextMilestone?.trim()) {
            const next = store.put("workItems", {
              ...entity(),
              projectId: work.projectId,
              title: "Next milestone",
              description: work.nextMilestone,
              status: "draft",
              repositoryId: work.repositoryId,
              documentIds: work.documentIds,
              dependsOn: [work.id],
              plan: "",
              productionChange: work.productionChange,
            });
            enqueue(store, "planning", next);
          }
        }
        break;
    }
    return completed;
  });
}
