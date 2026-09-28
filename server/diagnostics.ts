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
  const byId = new Map(workItems.map((item) => [item.id, item]));
  const byConversation = new Map<string, (typeof workItems)[number]>();
  for (const item of workItems)
    if (
      item.conversationId &&
      (!byConversation.has(item.conversationId) || item.archivedAt)
    )
      byConversation.set(item.conversationId, item);
  const archivedAt = (run: NonNullable<typeof selected>) =>
    (run.workItemId
      ? byId.get(run.workItemId)
      : run.conversationId
        ? byConversation.get(run.conversationId) ||
          byId.get(
            store.get("conversations", run.conversationId)?.workItemId || "",
          )
        : undefined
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
  const monitors = store
    .list("monitors")
    .filter((m) => m.projectId === projectId);
  const monitorIds = new Set(monitors.map((m) => m.id));
  return {
    generatedAt: now(),
    project: { id: project.id, name: project.name },
    source: `/api/projects/${encodeURIComponent(projectId)}/diagnostics`,
    selectedRun: selected ? describeRun(selected) : undefined,
    // Archived runs remain available through an explicit selection.
    failedRuns: store
      .list("runs")
      .filter(
        (r) =>
          r.projectId === projectId &&
          ["failed", "paused"].includes(r.status) &&
          !archivedAt(r),
      )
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
    monitors: monitors.slice(-20).map((m) => ({
      id: m.id,
      name: m.name,
      kind: m.kind,
      status: m.status,
      lastObservedAt: m.lastObservedAt,
    })),
    observations: store
      .list("observations")
      .filter((o) => monitorIds.has(o.monitorId))
      .slice(-10)
      .map((o) => ({
        id: o.id,
        monitorId: o.monitorId,
        event: o.event,
        createdAt: o.createdAt,
        output: redactDiagnostics(o.output).slice(-2000),
      })),
  };
}
