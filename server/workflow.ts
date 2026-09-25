import { randomBytes } from "node:crypto";
import { z } from "zod";
import { projectDiagnostics } from "./diagnostics.ts";
import { Store, entity, now } from "./store.ts";
import type {
  Conversation,
  PlanQuestion,
  Run,
  RunRole,
  StopReason,
  WorkItem,
  WorkStatus,
} from "../shared/types.ts";
import { parseReport } from "../shared/reports.ts";
import {
  continueProblem,
  outputTail,
  workBlocker,
} from "../shared/blockers.ts";
import { extractActionBlocks } from "./actions.ts";
import {
  captureSources,
  sameSource,
  soleReadyRepository,
  type SourceInput,
} from "./sources.ts";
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
  kind: "approval" | "acceptance" | "run" | "reply",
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
function resolveAttention(
  store: Store,
  id: string,
  kind?: "approval" | "acceptance" | "run" | "reply",
) {
  for (const a of store
    .list("attention")
    .filter(
      (a) => a.subjectId === id && !a.resolvedAt && (!kind || a.kind === kind),
    ))
    store.put("attention", { ...a, resolvedAt: now() });
}
/** A one-off harness and model for a run that continues a stopped one. */
export interface RunOverride {
  harness: "codex" | "claude";
  model: string;
  effort: string;
  /** The stopped run this one continues. */
  supersedes: string;
}
export function enqueue(
  store: Store,
  role: RunRole,
  work?: WorkItem,
  conversationId?: string,
  override?: RunOverride,
): Run {
  const settings = store.require("settings", "settings");
  const config =
    override ||
    settings.roles[
      role === "plan_review" || role === "code_review"
        ? "review"
        : role === "implementation" || role === "verification"
          ? "implementation"
          : role === "conversation"
            ? "conversation"
            : "planning"
    ];
  const system = role === "delivery";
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
    .filter(
      (r) =>
        (work
          ? r.workItemId === work.id
          : r.conversationId === conversationId) &&
        !r.supersededBy &&
        r.id !== override?.supersedes,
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
  // Reviews may use any harness and model; a fresh session gives them fresh eyes.
  // Chat turns continue the same native session, so the agent keeps what it
  // already explored. A missing session falls back to a fresh one. A run on a
  // switched harness or model always starts fresh from the durable context,
  // as does the turn after one continued elsewhere: an older session of this
  // harness never saw that turn.
  const lastTurn =
    ["planning", "conversation"].includes(role) && !override
      ? previous
          .filter(
            (r) => r.role === role && r.status === "succeeded" && !r.purpose,
          )
          .at(-1)
      : undefined;
  const sessionId =
    lastTurn?.harness === config.harness ? lastTurn.sessionId : undefined;
  const run = store.put("runs", {
    ...entity(),
    workItemId: work?.id,
    conversationId,
    sessionId,
    projectId:
      work?.projectId ||
      store.require("conversations", conversationId!).projectId,
    role,
    harness: system ? "system" : config.harness,
    model: system ? "system" : config.model,
    effort: config.effort,
    status: "queued",
    attempt: previous.filter((r) => r.role === role).length + 1,
    checkpoint: override
      ? store.require("runs", override.supersedes).checkpoint
      : previous.slice(-1)[0]?.output || "",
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
function requireReadyRepository(store: Store, work: WorkItem, step: string) {
  if (!work.repositoryId)
    throw new Error(`Select one repository before ${step}`);
  if (
    ![undefined, "ready"].includes(
      store.require("repositories", work.repositoryId).setupStatus,
    )
  )
    throw new Error(`Repository setup must finish before ${step}`);
}
export interface WorkActionOptions {
  /** Review findings the owner selected for the planner to address. */
  findings?: string[];
  /** Approves a plan although its independent review raised findings. */
  acknowledgeFindings?: boolean;
}
/**
 * Continues a stopped run on another harness or model, for example after a
 * usage limit. The stopped run is superseded rather than changed, so the new
 * run gets its own execution record and a fresh native session, while the work
 * item's checkout and plan carry over.
 */
export function continueWith(
  store: Store,
  runId: string,
  choice: Omit<RunOverride, "supersedes">,
) {
  return store.transaction(() => {
    const run = store.require("runs", runId);
    const work = run.workItemId
      ? store.require("workItems", run.workItemId)
      : undefined;
    const problem = continueProblem(run, store.list("runs"), work);
    if (problem) throw new Error(problem);
    if (!choice.model.trim()) throw new Error("Choose a model");
    const stopped = store.put("runs", {
      ...run,
      status: "failed",
      retryAt: undefined,
      leaseToken: undefined,
      leaseUntil: undefined,
    });
    const queued = enqueue(store, run.role, work, run.conversationId, {
      ...choice,
      supersedes: run.id,
    });
    // A continued wrap-up must still produce the draft, not a chat reply.
    const next = run.purpose
      ? store.put("runs", { ...queued, purpose: run.purpose })
      : queued;
    store.put("runs", { ...stopped, supersededBy: next.id });
    if (work)
      store.put("workItems", {
        ...store.require("workItems", work.id),
        status: roleState[run.role] || "queued",
        resumeStatus: undefined,
      });
    // The owner has acted on the usage limit or sign-in notice.
    resolveAttention(store, (work?.id || run.conversationId)!, "run");
    return next;
  });
}
export function workAction(
  store: Store,
  id: string,
  action: string,
  feedback?: string,
  options: WorkActionOptions = {},
) {
  return store.transaction(() =>
    applyWorkAction(store, id, action, feedback, options),
  );
}
const workRuns = (store: Store, id: string) =>
  store.list("runs").filter((r) => r.workItemId === id);
/**
 * The work item's plan chat, created on first use. Items planned before plan
 * chats existed get their goal, current plan and latest review as a start.
 */
export function ensurePlanConversation(store: Store, work: WorkItem) {
  if (work.conversationId)
    return {
      work,
      conversation: store.require("conversations", work.conversationId),
    };
  const conversation = store.put("conversations", {
    ...entity(),
    projectId: work.projectId,
    repositoryId: work.repositoryId,
    title: work.title,
    workItemId: work.id,
  });
  const say = (role: "user" | "assistant", content: string, runId?: string) =>
    store.put("messages", {
      ...entity(),
      conversationId: conversation.id,
      role,
      content,
      runId,
    });
  say("user", work.description);
  const planRevision = work.plan.trim() ? 1 : 0;
  if (planRevision)
    store.put("messages", {
      ...say(
        "assistant",
        "This is the plan so far. Tell me what to change, or request the independent review when it looks right.",
      ),
      planRevision,
    });
  const review = currentPlanReview(store, work);
  if (review) say("assistant", reviewSummary(review), review.id);
  return {
    work: store.put("workItems", {
      ...work,
      conversationId: conversation.id,
      planRevision,
      planReviewRunId: review?.id,
    }),
    conversation,
  };
}
/** The independent review of the current plan, if there is one. */
export function currentPlanReview(store: Store, work: WorkItem) {
  const runs = workRuns(store, work.id);
  if (work.planReviewRunId) {
    const review = runs.find((r) => r.id === work.planReviewRunId);
    return review?.status === "succeeded" ? review : undefined;
  }
  // Before plan chats, a review always followed the plan it reviewed.
  if (work.planRevision !== undefined) return;
  const last = runs
    .filter((r) => ["planning", "plan_review"].includes(r.role))
    .at(-1);
  return last?.role === "plan_review" && last.status === "succeeded"
    ? last
    : undefined;
}
const reviewFindings = (review: Run) =>
  review.reviewPassed
    ? []
    : parseReport(review.output, true)?.findings || [
        "The review did not return a structured verdict.",
      ];
function reviewSummary(review: Run) {
  const report = parseReport(review.output, true);
  return (
    report?.summary ||
    (report ? "" : outputTail(review.output)) ||
    (review.reviewPassed
      ? "The independent review passed."
      : "The independent review raised findings.")
  );
}
/** Whether the owner can keep shaping the plan in the plan chat. */
function planOpen(store: Store, work: WorkItem) {
  if (["draft", "planning", "awaiting_approval"].includes(work.status))
    return true;
  const last = workRuns(store, work.id).at(-1);
  return (
    ["paused", "failed"].includes(work.status) &&
    !work.question &&
    !!last &&
    ["planning", "plan_review"].includes(last.role)
  );
}
/** Adds the owner's turn to the plan chat and asks the planner to respond. */
function planTurn(store: Store, work: WorkItem, content?: string) {
  requireReadyRepository(store, work, "planning");
  const chat = ensurePlanConversation(store, work);
  if (content?.trim())
    store.put("messages", {
      ...entity(),
      conversationId: chat.conversation.id,
      role: "user",
      content: content.trim(),
    });
  // Any change to the plan needs a fresh review and fresh approvals.
  const next = store.put("workItems", {
    ...chat.work,
    planApprovedAt: undefined,
    productionApprovedAt: undefined,
    planReviewRunId: undefined,
    findingsAcknowledgedAt: undefined,
    question: undefined,
    feedback: undefined,
    resumeStatus: undefined,
  });
  enqueue(store, "planning", next);
  return next;
}
/** Performs a work action inside the caller's transaction. */
export function applyWorkAction(
  store: Store,
  id: string,
  action: string,
  feedback?: string,
  options: WorkActionOptions = {},
) {
  {
    let work = store.require("workItems", id);
    validateScope(store, work);
    switch (action) {
      case "plan": {
        if (!["draft", "awaiting_approval"].includes(work.status))
          throw new Error("Work is not ready for planning");
        planTurn(store, work);
        break;
      }
      case "message":
        if (!feedback?.trim()) throw new Error("The message cannot be empty");
        if (!planOpen(store, work))
          throw new Error("The plan is no longer open for discussion");
        planTurn(store, work, feedback);
        break;
      case "address_findings": {
        const findings = (options.findings || []).filter((f) => f.trim());
        if (!findings.length) throw new Error("Choose findings to address");
        if (!planOpen(store, work))
          throw new Error("The plan is no longer open for discussion");
        planTurn(
          store,
          work,
          `Address these findings from the independent review, then update the plan:\n\n${findings
            .map((f) => `- ${f}`)
            .join("\n")}${feedback?.trim() ? `\n\n${feedback.trim()}` : ""}`,
        );
        break;
      }
      case "review":
        if (work.status !== "planning")
          throw new Error("Shape the plan in the plan chat first");
        if (!work.plan.trim())
          throw new Error("The planner has not written a plan yet");
        requireReadyRepository(store, work, "review");
        enqueue(store, "plan_review", work);
        break;
      case "implement":
        // The owner's instructions are the approved scope; verification, review and acceptance still apply.
        if (work.status !== "draft")
          throw new Error("Only a draft can be implemented directly");
        if (work.productionChange)
          throw new Error("Production changes need a reviewed plan");
        requireReadyRepository(store, work, "implementation");
        work = store.put("workItems", {
          ...work,
          plan: "",
          planApprovedAt: now(),
          status: "queued",
        });
        enqueue(store, "implementation", work);
        break;
      case "answer": {
        if (!work.question) throw new Error("No question is pending");
        if (!feedback?.trim()) throw new Error("The answer cannot be empty");
        const asked = workRuns(store, id).at(-1);
        if (!asked || !["planning", "implementation"].includes(asked.role))
          throw new Error("No question is pending");
        // Planning questions are part of the plan chat now.
        if (asked.role === "planning") {
          planTurn(store, work, feedback);
          break;
        }
        work = store.put("workItems", {
          ...work,
          feedback: `Owner's answer to your question "${work.question}":\n${feedback.trim()}`,
          question: undefined,
          resumeStatus: undefined,
        });
        enqueue(store, asked.role, work);
        break;
      }
      case "approve": {
        const review = currentPlanReview(store, work);
        if (
          !review ||
          !(
            work.status === "awaiting_approval" ||
            (["paused", "failed"].includes(work.status) &&
              workRuns(store, id).at(-1)?.id === review.id)
          )
        )
          throw new Error(
            "Independent plan review must run on this plan first",
          );
        const findings = reviewFindings(review);
        if (findings.length && !options.acknowledgeFindings)
          throw new Error(
            "The review raised findings. Acknowledge them to approve anyway, or ask the planner to address them",
          );
        if (work.productionChange && !work.productionApprovedAt)
          throw new Error("Approve the production change explicitly first");
        work = store.put("workItems", {
          ...work,
          planApprovedAt: now(),
          planReviewRunId: review.id,
          findingsAcknowledgedAt: findings.length ? now() : undefined,
          // The implementer should know what the owner knowingly accepted.
          feedback: findings.length
            ? `The owner approved this plan as written after the independent review raised these findings. They do not change the approved scope, but keep them in mind:\n${findings
                .map((f) => `- ${f}`)
                .join("\n")}`
            : undefined,
          status: "queued",
        });
        enqueue(store, "implementation", work);
        break;
      }
      case "approve_production":
        if (
          !["awaiting_approval", "paused"].includes(work.status) ||
          !work.productionChange ||
          !currentPlanReview(store, work)
        )
          throw new Error("No production approval is pending");
        store.put("workItems", { ...work, productionApprovedAt: now() });
        break;
      case "feedback":
        if (work.status === "awaiting_approval") {
          if (!feedback?.trim()) throw new Error("Feedback cannot be empty");
          planTurn(store, work, feedback);
          break;
        }
        if (work.status !== "awaiting_acceptance" || !feedback?.trim())
          throw new Error(
            "Feedback is available at a review gate and cannot be empty",
          );
        work = store.put("workItems", {
          ...work,
          feedback,
          acceptedAt: undefined,
          verifiedCommit: undefined,
          reviewedCommit: undefined,
        });
        enqueue(store, "implementation", work);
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
        if (work.question) throw new Error("Answer the agent's question first");
        const run = workRuns(store, id).at(-1);
        // A plan review with findings goes to the owner, never back to the planner.
        if (
          run?.status === "succeeded" &&
          run.role === "plan_review" &&
          run.reviewPassed !== true
        ) {
          const chat = ensurePlanConversation(store, work);
          store.put("workItems", {
            ...chat.work,
            status: "awaiting_approval",
            planReviewRunId: run.id,
            resumeStatus: undefined,
          });
          break;
        }
        if (
          run?.status === "succeeded" &&
          run.role === "code_review" &&
          run.reviewPassed !== true
        ) {
          enqueue(store, "implementation", work);
          break;
        }
        if (!run || !["paused", "failed"].includes(run.status))
          throw new Error("No resumable run");
        // Reuse the run id: the worker reconciles its named container and durable result before execution.
        store.put("runs", {
          ...run,
          status: "queued",
          retryAt: undefined,
          stopReason: undefined,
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
  }
}
type WorkInput = Partial<
  Pick<
    WorkItem,
    | "projectId"
    | "title"
    | "description"
    | "repositoryId"
    | "documentIds"
    | "dependsOn"
    | "productionChange"
    | "nextMilestone"
  >
> & { sources?: SourceInput[]; start?: "plan" | "implement" };
/** A short title from the first line of a description. */
function provisionalTitle(description: string) {
  const line = description
    .trim()
    .split("\n")[0]
    .replace(/^#+\s*/, "")
    .trim();
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}
/**
 * Creates a draft, optionally from captured sources, and optionally starts it.
 * Runs inside the caller's transaction. A start that cannot happen yet leaves
 * the draft in place and explains why in `notice`.
 */
export function createWorkItem(store: Store, input: WorkInput) {
  const sources = input.sources || [];
  const captured = captureSources(store, input.projectId, sources);
  const projectId = input.projectId || captured[0]?.projectId;
  if (!projectId) throw new Error("Choose a project");
  const primary = captured[0]?.ref;
  // A failure's fix is created once; later clicks return the open item.
  if (primary && !input.title) {
    const existing = store
      .list("workItems")
      .find(
        (w) =>
          w.projectId === projectId &&
          w.status !== "delivered" &&
          sameSource(w.sources, sources[0]),
      );
    if (existing) return { workItem: existing, created: false };
  }
  if (!input.description?.trim() && !primary)
    throw new Error("Describe the work item");
  const productionChange =
    input.productionChange ?? captured.some((c) => c.productionChange);
  const work: WorkItem = {
    ...entity(),
    projectId,
    // The planner proposes a better title once it understands the work.
    title:
      input.title ||
      (primary
        ? `Fix: ${primary.title}`.slice(0, 200)
        : provisionalTitle(input.description!)),
    description:
      input.description?.trim() ||
      `Fix the failure described in the attached source "${primary!.title}". Find the cause from the evidence, fix it within this project's scope, and add a regression check where practical.${productionChange ? " Do not change production without explicit approval." : ""}`,
    status: "draft",
    plan: "",
    repositoryId:
      input.repositoryId ||
      captured.find((c) => c.repositoryId)?.repositoryId ||
      soleReadyRepository(store, projectId),
    documentIds: input.documentIds || [],
    dependsOn: input.dependsOn || [],
    productionChange,
    nextMilestone: input.nextMilestone,
    sources: captured.length ? captured.map((c) => c.ref) : undefined,
  };
  validateScope(store, work);
  store.put("workItems", work);
  let notice: string | undefined;
  if (input.start)
    try {
      applyWorkAction(store, work.id, input.start);
    } catch (error) {
      notice = `Saved as a draft: ${(error as Error).message}`;
    }
  return {
    workItem: store.require("workItems", work.id),
    created: true,
    notice,
  };
}
const investigation =
  "Investigate this using the attached source evidence. Explain the likely cause, distinguish facts from guesses, and propose the next concrete fix.";
/** Starts a project conversation, optionally about captured sources. */
export function startConversation(
  store: Store,
  input: {
    projectId?: string;
    title?: string;
    repositoryId?: string;
    sources?: SourceInput[];
    message?: string;
  },
): Conversation {
  const sources = input.sources || [];
  const captured = captureSources(store, input.projectId, sources);
  const projectId = input.projectId || captured[0]?.projectId;
  if (!projectId) throw new Error("Choose a project");
  store.require("projects", projectId);
  const primary = captured[0]?.ref;
  if (primary) {
    const existing = store
      .list("conversations")
      .find(
        (conv) =>
          !conv.wrappedAt &&
          (sameSource(conv.sources, sources[0]) ||
            (sources[0].kind === "run" &&
              conv.diagnosticRunId === sources[0].id)),
      );
    if (existing) return existing;
  }
  if (!input.title && !primary)
    throw new Error("Give the conversation a title");
  if (input.repositoryId) {
    const repository = store.require("repositories", input.repositoryId);
    if (
      repository.projectId !== projectId ||
      (repository.setupStatus && repository.setupStatus !== "ready")
    )
      throw new Error("Select a ready repository in this project");
  }
  const sourceRepository = captured.find((c) => c.repositoryId)?.repositoryId;
  const readySource =
    sourceRepository &&
    [undefined, "ready"].includes(
      store.require("repositories", sourceRepository).setupStatus,
    )
      ? sourceRepository
      : undefined;
  const conv = store.put("conversations", {
    ...entity(),
    projectId,
    title: input.title || `Investigate: ${primary!.title}`.slice(0, 200),
    repositoryId:
      input.repositoryId ||
      readySource ||
      soleReadyRepository(store, projectId),
    diagnosticRunId: captured.find((c) => c.runId)?.runId,
    sources: captured.length ? captured.map((c) => c.ref) : undefined,
  });
  const message = input.message?.trim() || (primary ? investigation : "");
  if (message) {
    store.put("messages", {
      ...entity(),
      conversationId: conv.id,
      role: "user",
      content: message,
    });
    if (store.require("settings", "settings").roles.conversation.model.trim())
      enqueue(store, "conversation", undefined, conv.id);
  }
  return conv;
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
  // Planning and its review see the plan chat, where the owner's decisions live.
  const planChat =
    !conversation &&
    work?.conversationId &&
    ["planning", "plan_review"].includes(run.role)
      ? store.require("conversations", work.conversationId)
      : undefined;
  const chat = conversation || planChat;
  const messages = chat
    ? store
        .list("messages")
        .filter((m) => m.conversationId === chat.id)
        .map(({ id, role, content, createdAt, questions }) => ({
          id,
          role,
          content,
          createdAt,
          questions,
        }))
    : [];
  // Planning may propose dependencies and documents from this project only.
  const planning = run.role === "planning" && work;
  const projectDocuments = planning
    ? store
        .list("documents")
        .filter((doc) => doc.projectId === work.projectId)
        .map(({ id, title }) => ({ id, title }))
    : undefined;
  const projectWorkItems = planning
    ? store
        .list("workItems")
        .filter(
          (item) =>
            item.projectId === work.projectId &&
            item.id !== work.id &&
            item.status !== "delivered",
        )
        .map(({ id, title, status }) => ({ id, title, status }))
    : undefined;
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
    sources: work?.sources || conversation?.sources || [],
    ...(projectDocuments ? { projectDocuments, projectWorkItems } : {}),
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
        const interrupted = store.put("runs", {
          ...run,
          status: "paused",
          stopReason: "interrupted",
          output: `${run.output}\nWorker interrupted. Resume reconciles the existing container before proceeding.`,
        });
        if (run.repositoryId)
          repositoryAttention(
            store,
            run.repositoryId,
            "Repository setup was interrupted. Resume to continue from its saved checkout.",
          );
        if (run.workItemId) {
          const work = store.put("workItems", {
            ...store.require("workItems", run.workItemId),
            status: "paused",
            resumeStatus: store.require("workItems", run.workItemId).status,
          });
          blockerAttention(store, work, [
            ...workRuns(store, work.id).filter((r) => r.id !== run.id),
            interrupted,
          ]);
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
      progress: undefined,
      stopReason: undefined,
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
  /** Set when an implementation agent stopped to ask the owner. */
  question?: string;
  stopReason?: StopReason;
  /** A planning turn's plan file, inferred details and questions. */
  plan?: string;
  details?: unknown;
  questions?: PlanQuestion[];
}
/** Tells the owner, in plain terms, why this work stopped. */
function blockerAttention(store: Store, work: WorkItem, runs: Run[]) {
  const blocker = workBlocker(work, runs);
  if (!blocker) return;
  attention(
    store,
    work,
    "run",
    `${blocker.title}: ${work.title}`,
    [
      blocker.detail,
      blocker.findings?.map((f) => `- ${f}`).join("\n"),
      blocker.evidence,
    ]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 1500),
  );
}
const planDetailsSchema = z.object({
  title: z.string().trim().min(1).max(200).optional().catch(undefined),
  productionChange: z.boolean().optional().catch(undefined),
  dependsOn: z.array(z.string().max(100)).max(20).optional().catch(undefined),
  documentIds: z.array(z.string().max(100)).max(20).optional().catch(undefined),
  nextMilestone: z.string().trim().max(20_000).optional().catch(undefined),
});
/**
 * Applies what the planner inferred about the work item. The planner can mark
 * a production change or add a prerequisite, but never remove either: those
 * are safety gates only the owner lowers.
 */
export function applyPlanDetails(
  store: Store,
  work: WorkItem,
  details: unknown,
): WorkItem {
  const parsed = planDetailsSchema.safeParse(details);
  if (!parsed.success) return work;
  const input = parsed.data;
  const inProject = <K extends "documents" | "workItems">(
    kind: K,
    id: string,
  ) => store.get(kind, id)?.projectId === work.projectId;
  const next: WorkItem = {
    ...work,
    title: input.title || work.title,
    productionChange: work.productionChange || input.productionChange === true,
    documentIds: input.documentIds
      ? [...new Set(input.documentIds)].filter((id) =>
          inProject("documents", id),
        )
      : work.documentIds,
    dependsOn: [
      ...new Set([
        ...work.dependsOn,
        ...(input.dependsOn || []).filter(
          (id) => id !== work.id && inProject("workItems", id),
        ),
      ]),
    ],
    nextMilestone:
      input.nextMilestone === undefined
        ? work.nextMilestone
        : input.nextMilestone || undefined,
  };
  try {
    validateScope(store, next);
    return next;
  } catch {
    // A proposed prerequisite that would create a cycle is ignored.
    return { ...next, dependsOn: work.dependsOn };
  }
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
    const { question, plan, details, questions, ...outcome } = result;
    const asked =
      !!question?.trim() && !!run.workItemId && run.role === "implementation";
    const completed = store.put("runs", {
      ...run,
      ...outcome,
      // Asking is a completed turn; the answer starts a new run with it as handover.
      status: asked ? "succeeded" : outcome.status,
      output: result.output.slice(-200_000),
      finishedAt: now(),
      leaseUntil: undefined,
      // The streamed reply and live plan are superseded by the result.
      progress: run.progress && {
        steps: run.progress.steps,
        total: run.progress.total,
        updatedAt: run.progress.updatedAt,
      },
    });
    if (run.repositoryId) {
      const repo = store.require("repositories", run.repositoryId);
      if (result.status === "succeeded") {
        const setup = repositorySetupSchema.parse(result.repositorySetup);
        store.put("repositories", {
          ...repo,
          path: setup.path,
          defaultBranch: setup.defaultBranch,
          verification: [],
          setupSummary: undefined,
          setupQuestion: undefined,
          setupStatus: "ready",
        });
        resolveRepositoryAttention(store, repo.id);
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
        else {
          const conv = store.require("conversations", run.conversationId);
          const blocks = extractActionBlocks(result.output, ["work-item"]);
          const workItemIds: string[] = [];
          const problems: string[] = [];
          // A rejected action must not lose the reply that requested it.
          for (const draft of blocks["work-item"])
            try {
              workItemIds.push(
                createWorkItem(store, {
                  ...draft,
                  projectId: conv.projectId,
                  repositoryId: conv.repositoryId,
                  sources: [{ kind: "conversation", id: conv.id }],
                }).workItem.id,
              );
            } catch (error) {
              problems.push(
                `Could not create work item "${draft.title}": ${(error as Error).message}`,
              );
            }
          store.put("messages", {
            ...entity(`reply-${run.id}`),
            conversationId: run.conversationId,
            role: "assistant",
            content: blocks["work-item"].length
              ? [blocks.text, ...problems].filter(Boolean).join("\n\n")
              : result.output,
            runId: run.id,
            workItemIds: workItemIds.length ? workItemIds : undefined,
          });
        }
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
    if (asked) {
      store.put("workItems", {
        ...work,
        status: "paused",
        resumeStatus: work.status,
        question: question!.trim(),
      });
      attention(store, work, "run", `Question: ${work.title}`, question!);
      return completed;
    }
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
      work = store.put("workItems", {
        ...work,
        status: result.status,
        resumeStatus: work.status,
      });
      blockerAttention(store, work, workRuns(store, work.id));
      return completed;
    }
    const rounds = store
      .list("runs")
      .filter(
        (r) =>
          r.workItemId === work.id && r.role === run.role && !r.supersededBy,
      ).length;
    // Code review repairs automatically within the approved plan, up to a limit.
    const retryCodeReview = () => {
      if (rounds >= store.require("settings", "settings").maxReviewAttempts) {
        work = store.put("workItems", {
          ...work,
          status: "paused",
          feedback: result.output,
        });
        blockerAttention(store, work, workRuns(store, work.id));
      } else
        enqueue(
          store,
          "implementation",
          store.put("workItems", { ...work, feedback: result.output }),
        );
    };
    switch (run.role) {
      case "planning": {
        const chat = ensurePlanConversation(store, work);
        work = applyPlanDetails(store, chat.work, details);
        const changed = !!plan?.trim() && plan.trim() !== work.plan.trim();
        if (changed)
          work = {
            ...work,
            plan: plan!.trim(),
            planRevision: (work.planRevision || 0) + 1,
            planReviewRunId: undefined,
          };
        work = store.put("workItems", {
          ...work,
          status: "planning",
          feedback: undefined,
        });
        const reply =
          outcome.output.trim() ||
          (questions?.length ? "" : changed ? "I updated the plan." : "");
        store.put("messages", {
          ...entity(`reply-${run.id}`),
          conversationId: chat.conversation.id,
          role: "assistant",
          content: reply,
          runId: run.id,
          questions,
          planRevision: changed ? work.planRevision : undefined,
        });
        const firstLine = reply.split("\n").find((line) => line.trim()) || "";
        attention(
          store,
          work,
          "reply",
          `Waiting for you: ${work.title}`,
          [
            questions?.length
              ? `${questions.length} ${questions.length === 1 ? "question" : "questions"}: ${questions[0].question}`
              : "",
            changed ? `Plan updated (revision ${work.planRevision}).` : "",
            questions?.length ? "" : firstLine,
          ]
            .filter(Boolean)
            .join(" ")
            .slice(0, 500),
        );
        break;
      }
      case "plan_review": {
        const chat = ensurePlanConversation(store, work);
        work = store.put("workItems", {
          ...chat.work,
          status: "awaiting_approval",
          planReviewRunId: run.id,
        });
        const findings = reviewFindings(completed);
        store.put("messages", {
          ...entity(`reply-${run.id}`),
          conversationId: chat.conversation.id,
          role: "assistant",
          content: reviewSummary(completed),
          runId: run.id,
        });
        attention(
          store,
          work,
          "approval",
          findings.length
            ? `Review raised ${findings.length} ${findings.length === 1 ? "finding" : "findings"}: ${work.title}`
            : `Approve plan: ${work.title}`,
          [reviewSummary(completed), ...findings.map((f) => `- ${f}`)]
            .join("\n")
            .slice(0, 1500),
        );
        break;
      }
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
        if (result.reviewPassed !== true) retryCodeReview();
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
            applyWorkAction(store, next.id, "plan");
          }
        }
        break;
    }
    return completed;
  });
}
