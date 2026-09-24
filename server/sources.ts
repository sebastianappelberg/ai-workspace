import { z } from "zod";
import { redactDiagnostics } from "./diagnostics.ts";
import { Store, now } from "./store.ts";
import type { Run, SourceRef } from "../shared/types.ts";

export const sourceInput = z.object({
  kind: z.enum(["run", "repository", "monitor", "attention", "conversation"]),
  id: z.string().min(1).max(100),
});
export type SourceInput = z.infer<typeof sourceInput>;

export interface CapturedSource {
  projectId: string;
  repositoryId?: string;
  /** The run whose output the evidence describes, if any. */
  runId?: string;
  productionChange: boolean;
  ref: SourceRef;
}

const EVIDENCE_LIMIT = 8_000;
const label = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
const tail = (value: string, size: number) =>
  value.length > size ? `…${value.slice(-size)}` : value;
const bounded = (value: string) =>
  redactDiagnostics(value).slice(0, EVIDENCE_LIMIT);

/** The repository new work should use when its source does not name one. */
export function soleReadyRepository(store: Store, projectId: string) {
  const ready = store
    .list("repositories")
    .filter(
      (repo) =>
        repo.projectId === projectId &&
        (!repo.setupStatus || repo.setupStatus === "ready"),
    );
  return ready.length === 1 ? ready[0].id : undefined;
}

function runOwner(store: Store, run: Run) {
  if (run.workItemId) {
    const work = store.get("workItems", run.workItemId);
    return {
      title: work?.title,
      line: `Work item: ${work?.title || run.workItemId} (${run.workItemId})`,
      repositoryId: work?.repositoryId,
    };
  }
  if (run.conversationId) {
    const conv = store.get("conversations", run.conversationId);
    return {
      title: conv?.title,
      line: `Conversation: ${conv?.title || run.conversationId} (${run.conversationId})`,
      repositoryId: conv?.repositoryId,
    };
  }
  if (run.repositoryId) {
    const repo = store.get("repositories", run.repositoryId);
    return {
      title: repo?.name,
      line: `Repository: ${repo?.name || run.repositoryId} (${run.repositoryId})`,
      repositoryId: run.repositoryId,
    };
  }
  return { title: undefined, line: "", repositoryId: undefined };
}

function describeRun(store: Store, run: Run) {
  const owner = runOwner(store, run);
  return {
    title: `${label(run.role)} ${run.status}${owner.title ? `: ${owner.title}` : ""}`,
    repositoryId: owner.repositoryId,
    runId: run.id,
    evidence: [
      `Run ${run.id}: ${label(run.role)}, ${run.status}, attempt ${run.attempt}`,
      ...(owner.line ? [owner.line] : []),
      `Harness / model: ${run.harness} / ${run.model || "not configured"} (requested); ${run.actualModel || "actual model not reported"}; effort ${run.effort || "default"}`,
      `Started ${run.startedAt || "never"}; finished ${run.finishedAt || "not finished"}`,
      "",
      "Output:",
      tail(run.output || "No output recorded.", 6_000),
    ].join("\n"),
  };
}

/** Latest failed or paused run belonging to an entity, or its latest run. */
function latestRun(store: Store, match: (run: Run) => boolean) {
  const runs = store.list("runs").filter(match);
  return (
    runs.filter((r) => ["failed", "paused"].includes(r.status)).at(-1) ||
    runs.at(-1)
  );
}

function describe(
  store: Store,
  source: SourceInput,
): Omit<CapturedSource, "ref"> & { title: string; evidence: string } {
  switch (source.kind) {
    case "run": {
      const run = store.require("runs", source.id);
      return {
        projectId: run.projectId,
        productionChange: false,
        ...describeRun(store, run),
      };
    }
    case "repository": {
      const repo = store.require("repositories", source.id);
      const run = latestRun(store, (r) => r.repositoryId === repo.id);
      return {
        projectId: repo.projectId,
        repositoryId: repo.id,
        runId: run?.id,
        productionChange: false,
        title: `Repository setup: ${repo.name}`,
        evidence: [
          `Repository ${repo.name} (${repo.id}) ${repo.remote}`,
          `Setup status: ${repo.setupStatus || "ready"}`,
          repo.setupSummary ? `Summary: ${repo.setupSummary}` : "",
          repo.setupQuestion ? `Open question: ${repo.setupQuestion}` : "",
          run ? `\n${describeRun(store, run).evidence}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
    case "monitor": {
      const monitor = store.require("monitors", source.id);
      const observations = store
        .list("observations")
        .filter((o) => o.monitorId === monitor.id)
        .slice(-10)
        .map((o) => `${o.createdAt} ${o.event}\n${tail(o.output, 500)}`)
        .join("\n\n");
      return {
        projectId: monitor.projectId,
        productionChange: true,
        title: `${monitor.name} is ${monitor.status}`,
        evidence: `Monitor ${monitor.name} (${monitor.id})\nObserved status: ${monitor.status}\nEndpoint / schedule: ${monitor.url || monitor.schedule || "heartbeat"}\nTimezone: ${monitor.timezone}\n\nRecent observations:\n${observations || "No observations yet."}`,
      };
    }
    case "attention": {
      const item = store.require("attention", source.id);
      const subject = item.subjectId;
      const inner: SourceInput | undefined = store.get("monitors", subject)
        ? { kind: "monitor", id: subject }
        : store.get("repositories", subject)
          ? { kind: "repository", id: subject }
          : undefined;
      const run = inner
        ? undefined
        : latestRun(
            store,
            (r) => r.workItemId === subject || r.conversationId === subject,
          );
      const nested = inner
        ? describe(store, inner)
        : run
          ? {
              projectId: run.projectId,
              productionChange: false,
              ...describeRun(store, run),
            }
          : undefined;
      if (nested && nested.projectId !== item.projectId)
        throw new Error("Source belongs to another project");
      return {
        projectId: item.projectId,
        repositoryId: nested?.repositoryId,
        runId: nested?.runId,
        productionChange: nested?.productionChange || false,
        title: nested?.title || item.title,
        evidence: `Attention: ${item.title}\n${tail(item.detail, 2_000)}${nested ? `\n\n${nested.evidence}` : ""}`,
      };
    }
    case "conversation": {
      const conv = store.require("conversations", source.id);
      const transcript = store
        .list("messages")
        .filter((m) => m.conversationId === conv.id)
        .slice(-20)
        .map(
          (m) =>
            `${m.role === "user" ? "Owner" : "Agent"} (${m.createdAt}):\n${tail(m.content, 1_500)}`,
        )
        .join("\n\n");
      const earlier = (conv.sources || []).map((s) => `- ${s.title}`);
      return {
        projectId: conv.projectId,
        repositoryId: conv.repositoryId,
        productionChange: false,
        title: conv.title,
        evidence: `Conversation ${conv.title} (${conv.id})${earlier.length ? `\nStarted from:\n${earlier.join("\n")}` : ""}\n\n${transcript || "No messages yet."}`,
      };
    }
  }
}

/** Freezes bounded, redacted evidence about a source for later work. */
export function captureSource(
  store: Store,
  source: SourceInput,
): CapturedSource {
  const described = describe(store, sourceInput.parse(source));
  return {
    projectId: described.projectId,
    repositoryId: described.repositoryId,
    runId: described.runId,
    productionChange: described.productionChange,
    ref: {
      kind: source.kind,
      id: source.id,
      title: redactDiagnostics(described.title).slice(0, 200),
      evidence: bounded(described.evidence),
      capturedAt: now(),
    },
  };
}

/** Captures several sources, all of which must belong to one project. */
export function captureSources(
  store: Store,
  projectId: string | undefined,
  sources: SourceInput[],
) {
  const captured = sources.map((s) => captureSource(store, s));
  for (const item of captured)
    if (projectId && item.projectId !== projectId)
      throw new Error("Source belongs to another project");
  return captured;
}

export function sourceMarkdown(ref: SourceRef) {
  return `## ${ref.title}\n\nSource: ${ref.kind} ${ref.id} (captured ${ref.capturedAt})\n\n\`\`\`text\n${ref.evidence.replaceAll("```", "``​`")}\n\`\`\``;
}

export const sameSource = (a: SourceRef[] | undefined, b: SourceInput) =>
  !!a?.some((s) => s.kind === b.kind && s.id === b.id);
