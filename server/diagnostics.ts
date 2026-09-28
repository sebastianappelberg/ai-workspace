import { Store, now } from "./store.ts";

export function redactDiagnostics(value: string) {
  return value
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{12,})/g,
      "[redacted]",
    )
    .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9_+/=.:-]+/gi, "$1[redacted]")
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, "https://[redacted]@")
    .replace(
      /(["']?(?:access_token|refresh_token|client_secret|password|[A-Z_]*(?:TOKEN|API_KEY|SECRET))["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      '$1"[redacted]"',
    );
}

export function projectDiagnostics(
  store: Store,
  projectId: string,
  selectedRunId?: string,
) {
  const project = store.require("projects", projectId);
  const selected = selectedRunId
    ? store.require("runs", selectedRunId)
    : undefined;
  if (selected && selected.projectId !== projectId)
    throw new Error("Diagnostic run belongs to another project");
  const workItems = store.list("workItems");
  const archivedAt = (run: NonNullable<typeof selected>) =>
    (run.workItemId
      ? store.get("workItems", run.workItemId)
      : store.get(
          "workItems",
          store.get("conversations", run.conversationId || "")?.workItemId ||
            "",
        ) ||
        (run.conversationId
          ? workItems.find((item) => item.conversationId === run.conversationId)
          : undefined)
    )?.archivedAt;
  const describeRun = (run: NonNullable<typeof selected>) => ({
    id: run.id,
    role: run.role,
    status: run.status,
    repositoryId: run.repositoryId,
    workItemId: run.workItemId,
    archivedAt: archivedAt(run),
    conversationId: run.conversationId,
    harness: run.harness,
    requestedModel: run.model,
    actualModel: run.actualModel,
    agentStarted: run.agentStarted,
    attempt: run.attempt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    updatedAt: run.updatedAt,
    output: redactDiagnostics(run.output).slice(-12_000),
  });
  return {
    generatedAt: now(),
    project: { id: project.id, name: project.name },
    source: `/api/projects/${encodeURIComponent(projectId)}/diagnostics`,
    selectedRun: selected ? describeRun(selected) : undefined,
    failedRuns: store
      .list("runs")
      .filter(
        (r) =>
          r.projectId === projectId && ["failed", "paused"].includes(r.status),
        // Archived runs remain available through an explicit selection.
      )
      .filter((r) => !archivedAt(r))
      .slice(-10)
      .map(describeRun),
    repositories: store
      .list("repositories")
      .filter((r) => r.projectId === projectId)
      .slice(-20)
      .map((r) => ({
        id: r.id,
        name: r.name,
        remote: r.remote,
        defaultBranch: r.defaultBranch,
        setupStatus: r.setupStatus,
      })),
    attention: store
      .list("attention")
      .filter((a) => a.projectId === projectId && !a.resolvedAt)
      .slice(-10)
      .map((a) => ({
        id: a.id,
        kind: a.kind,
        subjectId: a.subjectId,
        title: redactDiagnostics(a.title),
        detail: redactDiagnostics(a.detail).slice(-2000),
      })),
  };
}
