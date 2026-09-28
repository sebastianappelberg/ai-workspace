import { randomBytes } from "node:crypto";
import { z } from "zod";
import { projectDiagnostics } from "./diagnostics.ts";
import { Store, entity, now } from "./store.ts";
import { archiveProblem, associatedWorkRuns } from "../shared/work-archive.ts";
import type {
  Conversation,
  ModelChoice,
  ModelChoices,
  PlanQuestion,
  RoleConfig,
  Run,
  RunRole,
  SettingsRole,
  StopReason,
  WorkItem,
  WorkStatus,
} from "../shared/types.ts";
import { parseReport, reviewFindings } from "../shared/reports.ts";
import { settingsRole } from "../shared/models.ts";
import {
  continueProblem,
  outputTail,
  stopReason,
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
export function resolveAttention(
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
/** The harness and model for a run that continues a stopped one. */
export interface RunOverride extends RoleConfig {
  /** The stopped run this one continues. */
  supersedes: string;
}
/** The model choices of the work item or conversation a run belongs to. */
function modelChoices(
  store: Store,
  workItemId?: string,
  conversationId?: string,
): ModelChoices | undefined {
  if (workItemId) return store.get("workItems", workItemId)?.modelChoices;
  if (conversationId)
    return store.get("conversations", conversationId)?.modelChoices;
}
export function enqueue(
  store: Store,
  role: RunRole,
  work?: WorkItem,
  conversationId?: string,
  override?: RunOverride,
): Run {
  if (
    work?.archivedAt ||
    (conversationId && conversationWork(store, conversationId)?.archivedAt)
  )
    throw new Error("Archived work is read-only");
  const settings = store.require("settings", "settings");
  // A model chosen for this item's role outlasts the run it was chosen for.
  const config =
    override ||
    modelChoices(store, work?.id, conversationId)?.[settingsRole(role)] ||
    settings.roles[settingsRole(role)];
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
  // Nothing leaves the sandbox before an independent review of that exact commit.
  if (
    work &&
    role === "delivery" &&
    (!work.headCommit || work.headCommit !== work.reviewedCommit)
  )
    throw new Error("Delivery requires an independent review of the commit");
  // Reviews may use any harness and model; a fresh session gives them fresh eyes.
  // Chat turns continue the same native session, so the agent keeps what it
  // already explored. A missing session falls back to a fresh one. A run that
  // continues a stopped one always starts fresh from the durable context. The
  // turns after it keep its choice and resume its session; a turn back on an
  // older harness starts fresh, as that session never saw the switched turns.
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
  if (work.archivedAt) throw new Error("Archived work is read-only");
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
    const dependency = store.require("workItems", id);
    if (dependency.archivedAt)
      throw new Error("Archived work cannot be a dependency");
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
  if (store.require("repositories", work.repositoryId).setupStatus !== "ready")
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
 * item's checkout and plan carry over. The choice holds for the item's later
 * runs of the same role until the owner clears it.
 */
export function continueWith(store: Store, runId: string, choice: RoleConfig) {
  return store.transaction(() =>
    continueStopped(store, store.require("runs", runId), choice),
  );
}
function continueStopped(
  store: Store,
  run: Run,
  choice: RoleConfig,
  fallback = false,
) {
  const work = run.workItemId
    ? store.require("workItems", run.workItemId)
    : undefined;
  if (
    work?.archivedAt ||
    (run.conversationId &&
      conversationWork(store, run.conversationId)?.archivedAt)
  )
    throw new Error("Archived work is read-only");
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
  const config = {
    harness: choice.harness,
    model: choice.model.trim(),
    effort: choice.effort,
  };
  const queued = enqueue(store, run.role, work, run.conversationId, {
    ...config,
    supersedes: run.id,
  });
  chooseModel(store, run, {
    ...config,
    chosenAt: now(),
    fallback: fallback || undefined,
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
  // The usage limit or sign-in notice has been acted on.
  resolveAttention(store, (work?.id || run.conversationId)!, "run");
  return next;
}
/** Keeps a continued run's choice for the later runs of its role. */
function chooseModel(store: Store, run: Run, choice: ModelChoice) {
  const role = settingsRole(run.role);
  if (run.workItemId) {
    const work = store.require("workItems", run.workItemId);
    store.put("workItems", {
      ...work,
      modelChoices: { ...work.modelChoices, [role]: choice },
    });
  } else if (run.conversationId) {
    const conv = store.require("conversations", run.conversationId);
    store.put("conversations", {
      ...conv,
      modelChoices: { ...conv.modelChoices, [role]: choice },
    });
  }
}
/** Returns a role of a work item or conversation to the model in Settings. */
export function clearModelChoice(
  store: Store,
  kind: "workItems" | "conversations",
  id: string,
  role: SettingsRole,
) {
  return store.transaction(() => {
    const item = store.require(kind, id);
    if (
      (kind === "workItems" && (item as WorkItem).archivedAt) ||
      (kind === "conversations" && conversationWork(store, id)?.archivedAt)
    )
      throw new Error("Archived work is read-only");
    const { [role]: _, ...rest } = item.modelChoices || {};
    return store.put(kind, {
      ...item,
      modelChoices: Object.keys(rest).length ? rest : undefined,
    });
  });
}
/**
 * The role's fallback for a run stopped by a usage limit or expired sign-in,
 * if it could get further than the stopped run did.
 */
function fallbackFor(store: Store, run: Run): RoleConfig | undefined {
  if (run.harness === "system") return;
  const reason = stopReason(run);
  if (reason !== "quota" && reason !== "auth") return;
  const fallback = store.require("settings", "settings").fallbacks?.[
    settingsRole(run.role)
  ];
  if (!fallback?.model.trim()) return;
  // A sign-in belongs to the harness; a usage limit may be per model.
  if (
    fallback.harness === run.harness &&
    (reason === "auth" || fallback.model === run.model)
  )
    return;
  const work = run.workItemId
    ? store.require("workItems", run.workItemId)
    : undefined;
  if (!continueProblem(run, store.list("runs"), work)) return fallback;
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
export function archiveWork(store: Store, id: string) {
  return store.transaction(() => {
    const work = store.require("workItems", id);
    if (work.archivedAt) return work;
    const problem = archiveProblem(
      work,
      store.list("runs"),
      store.list("workItems"),
    );
    if (problem) throw new Error(problem);
    const archived = store.put("workItems", { ...work, archivedAt: now() });
    const exclusiveChat =
      work.conversationId &&
      !!store.get("conversations", work.conversationId) &&
      (!store.require("conversations", work.conversationId).workItemId ||
        store.require("conversations", work.conversationId).workItemId ===
          work.id) &&
      !store
        .list("workItems")
        .some(
          (other) =>
            other.id !== work.id &&
            other.conversationId === work.conversationId,
        );
    for (const item of store.list("attention"))
      if (
        !item.resolvedAt &&
        item.projectId === work.projectId &&
        (item.subjectId === work.id ||
          (exclusiveChat && item.subjectId === work.conversationId))
      )
        store.put("attention", { ...item, resolvedAt: now() });
    return archived;
  });
}
const workRuns = (store: Store, id: string) =>
  store.list("runs").filter((r) => r.workItemId === id);
export const runWork = (store: Store, run: Run) =>
  run.workItemId
    ? store.get("workItems", run.workItemId)
    : run.conversationId
      ? conversationWork(store, run.conversationId)
      : undefined;
export const conversationWork = (store: Store, conversationId: string) =>
  store
    .list("workItems")
    .find(
      (item) => item.conversationId === conversationId && item.archivedAt,
    ) ||
  store.get(
    "workItems",
    store.get("conversations", conversationId)?.workItemId || "",
  ) ||
  store
    .list("workItems")
    .find((item) => item.conversationId === conversationId);
/** The work item's plan chat, which opens with its description. */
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
  store.put("messages", {
    ...entity(),
    conversationId: conversation.id,
    role: "user",
    content: work.description,
  });
  return {
    work: store.put("workItems", { ...work, conversationId: conversation.id }),
    conversation,
  };
}
/** The independent review of the current plan, if there is one. */
export function currentPlanReview(store: Store, work: WorkItem) {
  const review =
    work.planReviewRunId && store.get("runs", work.planReviewRunId);
  return review && review.status === "succeeded" ? review : undefined;
}
/**
 * Instructions for an automatic repair: the findings of a failed check, not
 * the whole agent answer.
 */
function repairFeedback(heading: string, output: string) {
  const report = parseReport(output, true);
  const findings = report?.findings.length
    ? report.findings.map((f) => `- ${f}`).join("\n")
    : outputTail(output, 40, 8000);
  return [heading, findings, report?.summary].filter(Boolean).join("\n\n");
}
/**
 * The owner starts an implementation cycle: automatic repairs get a fresh
 * budget and the checkout is brought up to date with upstream.
 */
const newCycle = {
  repairRounds: 0,
  integrateUpstream: true,
} satisfies Partial<WorkItem>;
/**
 * Sends a change back to the implementer after review findings or failed CI.
 * Automatic repairs draw on one budget per implementation cycle; at the limit
 * the work stops for the owner.
 */
export function repairWork(store: Store, work: WorkItem, feedback: string) {
  const rounds = (work.repairRounds || 0) + 1;
  work = store.put("workItems", {
    ...work,
    feedback,
    reviewedCommit: undefined,
  });
  if (rounds >= store.require("settings", "settings").maxReviewAttempts) {
    work = store.put("workItems", { ...work, status: "paused" });
    blockerAttention(store, work, workRuns(store, work.id));
  } else
    enqueue(
      store,
      "implementation",
      store.put("workItems", { ...work, repairRounds: rounds }),
    );
}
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
/** What the planner receives when the review's findings come back to it. */
function revisionRequest(findings: string[]) {
  return `The independent review raised these findings on the plan. They come to you before the owner is asked to approve:\n\n${findings
    .map((f) => `- ${f}`)
    .join(
      "\n",
    )}\n\nAddress each finding in the plan. If you disagree with a finding, leave that part of the plan as it is and say why in your reply. If a finding needs a decision only the owner can make, such as scope or intent that the context does not settle, ask with a questions block instead of guessing. The revised plan goes back to the review; the owner is asked only to approve it or to answer your questions.`;
}
/** Hands the reviewed plan to the owner, who approves it or replies. */
function awaitPlanApproval(
  store: Store,
  work: WorkItem,
  review: Run,
  note = "",
) {
  work = store.put("workItems", {
    ...work,
    status: "awaiting_approval",
    planReviewRunId: review.id,
  });
  const findings = reviewFindings(review);
  attention(
    store,
    work,
    "approval",
    findings.length
      ? `Review raised ${findings.length} ${findings.length === 1 ? "finding" : "findings"}: ${work.title}`
      : `Approve plan: ${work.title}`,
    [note, reviewSummary(review), ...findings.map((f) => `- ${f}`)]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1500),
  );
  return work;
}
const revisions = (count: number) =>
  `${count} automatic ${count === 1 ? "revision" : "revisions"}`;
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
    planReviewRunId: undefined,
    planRounds: undefined,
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
    if (work.archivedAt) throw new Error("Archived work is read-only");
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
        enqueue(
          store,
          "plan_review",
          store.put("workItems", { ...work, planRounds: undefined }),
        );
        break;
      case "implement":
        // The owner's instructions are the approved scope; review, CI and the owner's merge still apply.
        if (work.status !== "draft")
          throw new Error("Only a draft can be implemented directly");
        requireReadyRepository(store, work, "implementation");
        work = store.put("workItems", {
          ...work,
          ...newCycle,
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
        if (!review || work.status !== "awaiting_approval")
          throw new Error(
            "Independent plan review must run on this plan first",
          );
        const findings = reviewFindings(review);
        if (findings.length && !options.acknowledgeFindings)
          throw new Error(
            "The review raised findings. Acknowledge them to approve anyway, or ask the planner to address them",
          );
        work = store.put("workItems", {
          ...work,
          ...newCycle,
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
      case "feedback":
        if (work.status === "awaiting_approval") {
          if (!feedback?.trim()) throw new Error("Feedback cannot be empty");
          planTurn(store, work, feedback);
          break;
        }
        if (
          !["checking", "in_review"].includes(work.status) ||
          !feedback?.trim()
        )
          throw new Error(
            "Feedback is available at a review gate and cannot be empty",
          );
        work = store.put("workItems", {
          ...work,
          ...newCycle,
          feedback,
          reviewedCommit: undefined,
        });
        enqueue(store, "implementation", work);
        break;
      case "resume": {
        if (!["paused", "failed"].includes(work.status))
          throw new Error("Work is not paused or failed");
        if (work.question) throw new Error("Answer the agent's question first");
        const run = workRuns(store, id).at(-1);
        // Review findings or CI failures stopped at the repair limit.
        if (
          run?.status === "succeeded" &&
          ((run.role === "code_review" && run.reviewPassed !== true) ||
            run.role === "delivery")
        ) {
          // The owner grants another set of automatic repair rounds.
          enqueue(
            store,
            "implementation",
            store.put("workItems", { ...work, repairRounds: 0 }),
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
    resolveAttention(store, id);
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
          !w.archivedAt &&
          w.status !== "delivered" &&
          sameSource(w.sources, sources[0]),
      );
    if (existing) return { workItem: existing, created: false };
  }
  if (!input.description?.trim() && !primary)
    throw new Error("Describe the work item");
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
      `Fix the failure described in the attached source "${primary!.title}". Find the cause from the evidence, fix it within this project's scope, and add a regression check where practical.`,
    status: "draft",
    plan: "",
    repositoryId:
      input.repositoryId ||
      captured.find((c) => c.repositoryId)?.repositoryId ||
      soleReadyRepository(store, projectId),
    documentIds: input.documentIds || [],
    dependsOn: input.dependsOn || [],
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
      repository.setupStatus !== "ready"
    )
      throw new Error("Select a ready repository in this project");
  }
  const sourceRepository = captured.find((c) => c.repositoryId)?.repositoryId;
  const readySource =
    sourceRepository &&
    store.require("repositories", sourceRepository).setupStatus === "ready"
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
            !item.archivedAt &&
            item.id !== work.id &&
            !["delivered", "closed"].includes(item.status),
        )
        .map(({ id, title, status }) => ({ id, title, status }))
    : undefined;
  // A review round first checks that the previous round's findings were
  // addressed. A plan review has previous findings only within one automatic
  // revision loop; an owner turn starts afresh.
  const lastReview =
    work &&
    (run.role === "code_review" ||
      (run.role === "plan_review" && work.planRounds))
      ? workRuns(store, work.id)
          .filter(
            (r) =>
              r.role === run.role &&
              r.status === "succeeded" &&
              r.id !== run.id,
          )
          .at(-1)
      : undefined;
  const previousFindings =
    lastReview && lastReview.reviewPassed !== true
      ? parseReport(lastReview.output, true)?.findings
      : undefined;
  // The pull request description draws on the implementer's summary and the review.
  const delivered =
    run.role === "delivery" && work ? workRuns(store, work.id) : undefined;
  const lastPassedReview = delivered
    ?.filter((r) => r.role === "code_review" && r.reviewPassed === true)
    .at(-1);
  const pullRequestNotes = delivered && {
    // Every round that committed a change, not the turns that asked a question.
    implementation: delivered
      .filter(
        (r) =>
          r.role === "implementation" &&
          r.status === "succeeded" &&
          r.headCommit,
      )
      .map((r) => r.output),
    review:
      lastPassedReview && parseReport(lastPassedReview.output, true)?.summary,
  };
  const readyRepositories = conversation
    ? store
        .list("repositories")
        .filter(
          (repo) =>
            repo.projectId === run.projectId && repo.setupStatus === "ready",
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
    repository,
    sources: work?.sources || conversation?.sources || [],
    ...(projectDocuments ? { projectDocuments, projectWorkItems } : {}),
    ...(previousFindings?.length ? { previousFindings } : {}),
    ...(pullRequestNotes ? { pullRequestNotes } : {}),
    diagnostics: conversation
      ? projectDiagnostics(store, run.projectId, conversation.diagnosticRunId)
      : undefined,
  };
}
export function claimRun(store: Store) {
  return store.transaction(() => {
    const time = Date.now();
    store.put("meta", { ...entity("worker:lastSeen"), value: now() });
    const workItems = store.list("workItems");
    const byId = new Map(workItems.map((work) => [work.id, work]));
    const byConversation = new Map<string, WorkItem>();
    for (const work of workItems)
      if (
        work.conversationId &&
        (!byConversation.has(work.conversationId) || work.archivedAt)
      )
        byConversation.set(work.conversationId, work);
    const conversations = new Map(
      store
        .list("conversations")
        .map((conversation) => [conversation.id, conversation]),
    );
    const workForRun = (run: Run) =>
      run.workItemId
        ? byId.get(run.workItemId)
        : run.conversationId
          ? byConversation.get(run.conversationId) ||
            byId.get(conversations.get(run.conversationId)?.workItemId || "")
          : undefined;
    for (const run of store.list("runs")) {
      if (workForRun(run)?.archivedAt) continue;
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
    const lockedWorkIds = new Map<string | undefined, Set<string>>();
    for (const other of runs) {
      if (!["running", "paused"].includes(other.status)) continue;
      const otherWork = workForRun(other);
      if (!otherWork || (otherWork.archivedAt && !other.startedAt)) continue;
      const ids =
        lockedWorkIds.get(otherWork.repositoryId) || new Set<string>();
      ids.add(otherWork.id);
      lockedWorkIds.set(otherWork.repositoryId, ids);
    }
    const run = runs.find((r) => {
      if (r.status !== "queued") return false;
      const work = workForRun(r);
      if (!work) return true;
      if (work.archivedAt) return false;
      if (
        work.dependsOn.some(
          (id) => store.require("workItems", id).status !== "delivered",
        )
      )
        return false;
      // Paused executions retain their repository lock until reconciled.
      const locked = lockedWorkIds.get(work.repositoryId);
      return !locked || (locked.size === 1 && locked.has(work.id));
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
  pullRequestNumber?: number;
  /** Set when an implementation agent stopped to ask the owner. */
  question?: string;
  stopReason?: StopReason;
  /** A planning turn's plan file, inferred details and questions. */
  plan?: string;
  details?: unknown;
  questions?: PlanQuestion[];
}
/** Tells the owner, in plain terms, why this work stopped. */
export function blockerAttention(store: Store, work: WorkItem, runs: Run[]) {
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
  dependsOn: z.array(z.string().max(100)).max(20).optional().catch(undefined),
  documentIds: z.array(z.string().max(100)).max(20).optional().catch(undefined),
  nextMilestone: z.string().trim().max(20_000).optional().catch(undefined),
});
/**
 * Applies what the planner inferred about the work item. The planner can add
 * a prerequisite but never remove one: that is a safety gate only the owner
 * lowers.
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
  ) =>
    store.get(kind, id)?.projectId === work.projectId &&
    (kind !== "workItems" || !store.get("workItems", id)?.archivedAt);
  const next: WorkItem = {
    ...work,
    title: input.title || work.title,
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
    if (runWork(store, run)?.archivedAt)
      throw new Error("Archived work is read-only");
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
      output: outcome.output.slice(-200_000),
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
          setupStatus: "ready",
        });
        resolveRepositoryAttention(store, repo.id);
      } else repositoryAttention(store, repo.id, result.output);
      return completed;
    }
    // A configured fallback continues at once instead of waiting for the owner.
    const fallback = fallbackFor(store, completed);
    if (fallback) {
      continueStopped(store, completed, fallback, true);
      return store.require("runs", completed.id);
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
    // A run that did not finish, including a check that could not run, stops
    // for the owner. Only a check's verdict sends the implementer to repair.
    if (outcome.status !== "succeeded") {
      work = store.put("workItems", {
        ...work,
        status: outcome.status,
        resumeStatus: work.status,
      });
      blockerAttention(store, work, workRuns(store, work.id));
      return completed;
    }
    const repair = (feedback: string) => {
      work = store.require("workItems", work.id);
      repairWork(store, work, feedback);
    };
    switch (run.role) {
      case "planning": {
        const chat = ensurePlanConversation(store, work);
        // This turn answered the review's findings rather than the owner.
        const revising = !!chat.work.planRounds;
        work = applyPlanDetails(store, chat.work, details);
        const changed = !!plan?.trim() && plan.trim() !== work.plan.trim();
        // A finding can be addressed in the details alone, such as a missing prerequisite.
        const scope = ({
          title,
          dependsOn,
          documentIds,
          nextMilestone,
        }: WorkItem) =>
          JSON.stringify([title, dependsOn, documentIds, nextMilestone || ""]);
        const rescoped = scope(work) !== scope(chat.work);
        if (changed)
          work = {
            ...work,
            plan: plan!.trim(),
            planRevision: (work.planRevision || 0) + 1,
          };
        if (changed || rescoped) work = { ...work, planReviewRunId: undefined };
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
        // The owner is needed for the planner's questions, or before there is a
        // plan. Otherwise the plan goes to independent review on its own.
        let unreviewed = "";
        if (!questions?.length && work.plan.trim()) {
          const review = revising && !changed && currentPlanReview(store, work);
          if (review) {
            // The planner disputed the findings; the owner settles it.
            awaitPlanApproval(
              store,
              work,
              review,
              "The planner left the plan unchanged and explained why in the plan chat.",
            );
            break;
          }
          try {
            enqueue(store, "plan_review", work);
            break;
          } catch (error) {
            // For example, no review model is configured: keep the reply.
            unreviewed = `The plan could not go to review: ${(error as Error).message}.`;
          }
        }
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
            unreviewed,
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
        work = chat.work;
        store.put("messages", {
          ...entity(`reply-${run.id}`),
          conversationId: chat.conversation.id,
          role: "assistant",
          content: reviewSummary(completed),
          runId: run.id,
        });
        // Findings go back to the planner until the review passes or the
        // rounds run out, as code review findings go to the implementer.
        const findings = reviewFindings(completed);
        const rounds = (work.planRounds || 0) + 1;
        let note = work.planRounds
          ? findings.length
            ? `The review still raised findings after ${revisions(work.planRounds)} of the plan.`
            : `The review passed after ${revisions(work.planRounds)} of the plan.`
          : "";
        if (
          findings.length &&
          rounds < store.require("settings", "settings").maxReviewAttempts
        )
          try {
            enqueue(store, "planning", {
              ...work,
              planReviewRunId: run.id,
              planRounds: rounds,
              feedback: revisionRequest(findings),
            });
            break;
          } catch (error) {
            note = `The findings could not go back to the planner: ${(error as Error).message}.`;
          }
        awaitPlanApproval(store, work, completed, note);
        break;
      }
      case "implementation":
        if (!result.headCommit || !result.baseCommit)
          throw new Error("Implementation must identify its commits");
        work = store.put("workItems", {
          ...work,
          headCommit: result.headCommit,
          baseCommit: result.baseCommit,
          reviewedCommit: undefined,
          branch: `workspace/${work.id}`,
          integrateUpstream: undefined,
        });
        // The implementer verifies as it works; CI on the pull request is the gate.
        enqueue(store, "code_review", work);
        break;
      case "code_review":
        if (result.headCommit !== work.headCommit)
          throw new Error("Review commit changed");
        if (outcome.reviewPassed !== true)
          repair(
            repairFeedback(
              "The independent code review raised these findings. Address them within the approved scope:",
              outcome.output,
            ),
          );
        else
          // A reviewed commit may leave the sandbox as a draft pull request.
          enqueue(
            store,
            "delivery",
            store.put("workItems", {
              ...work,
              reviewedCommit: result.headCommit,
            }),
          );
        break;
      case "delivery":
        if (
          !result.pullRequest?.startsWith("https://github.com/") ||
          !result.pullRequestNumber ||
          !result.headCommit ||
          result.headCommit !== work.headCommit
        )
          throw new Error("Delivery requires a pull request for the commit");
        // CI now runs on the draft; the pull request watcher takes it from here.
        store.put("workItems", {
          ...work,
          status: "checking",
          pullRequest: result.pullRequest,
          pullRequestNumber: result.pullRequestNumber,
          pullRequestState: {
            state: "open",
            draft: true,
            headCommit: result.headCommit,
            conflicting: false,
            checks: [],
            pushedAt: now(),
            previewUrl: work.pullRequestState?.previewUrl,
          },
          // The pull request did not exist before this run, so no earlier
          // feedback is missed.
          feedbackCursor: work.feedbackCursor || run.startedAt || now(),
        });
        break;
    }
    return completed;
  });
}
