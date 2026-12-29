import type { ProjectReadTool } from "../protocol.ts";
import { may, effectiveOrigin } from "../authority.ts";
import { DomainError } from "../../contract/errors.ts";
import { z } from "zod";
import { ensure, redact, redactArtifact, type Domain } from "../domain.ts";
import {
  logsQuerySchema,
  queueQuerySchema,
  readRequestSchema,
} from "../connections/index.ts";
import { matchRepositories } from "../../shared/repositories.ts";
import { describe as integration } from "../../integrations/index.ts";
import { describedOperations } from "../../contract/integration.ts";
import {
  platformReads,
  type PlatformRead,
} from "../../contract/profiles/platform.ts";
import { contextSummary } from "../../shared/usage.ts";
import {
  idSchema,
  type Execution,
  type Origin,
  type Session,
} from "../../shared/types.ts";
import {
  clip,
  projectInput,
  projectSummary,
  redactDeep,
  sessionInput,
  sessionSummary,
  sourcesOf,
  type WorkspaceHelpers,
} from "./shared.ts";

/**
 * GitHub Actions on the latest commit a session delivered, as read tools show
 * it. Already bounded and redacted by the worker; still untrusted CI output.
 */
const ciView = (ci?: ReturnType<Domain["latestCi"]>) =>
  ci ? { ci: { untrustedCiOutput: true, ...ci } } : {};

// Text collected from production is untrusted, whichever read returns it.
/** Whose work a read is, by the access it may run under. */
const readPrincipal = (projectId: string, o?: Origin) => ({
  projectId,
  ...(o?.kind === "automation" && { automationId: o.automationId }),
});

export function createWorkspaceReads(helpers: WorkspaceHelpers) {
  const { store, domain, actions, project } = helpers;

  /**
   * A project's resources whose integration lists reads in its description
   * that are answered here, from what its profiles collect. The rest of what
   * it lists is the resource's catalogue, which its adapter runs.
   */
  const describedResources = (
    owner: string,
    projectId: string,
    resources = actions.operations.overview(owner, projectId).resources,
  ) =>
    resources.flatMap((r) => {
      const description = integration(r.adapter);
      if (!description) return [];
      const operations = describedOperations(description).collected;
      return operations.length
        ? [{ resource: r, description, operations }]
        : [];
    });

  /** A read an integration's description lists, answered from the profile. */
  function describedRead(
    owner: string,
    projectId: string,
    resourceId: string,
    operation: PlatformRead,
    input: Record<string, unknown> = {},
  ) {
    if (operation === "deployments") {
      const b = z
        .object({ limit: z.number().int().min(1).max(50).default(20) })
        .strict()
        .parse(input);
      const { sources, deployments } = actions.platforms.deployments(
        owner,
        projectId,
        { limit: b.limit, resourceId },
      );
      return { status: "done", output: { sources, deployments } };
    }
    const b = z
      .object({ deploymentId: z.string().max(200).optional() })
      .strict()
      .parse(input);
    const { deployments } = actions.platforms.deployments(owner, projectId, {
      limit: 50,
      resourceId,
    });
    // The one named, or the newest failed production build's.
    const wanted =
      deployments.find((d) => d.id === b.deploymentId) ??
      (b.deploymentId
        ? undefined
        : deployments.find(
            (d) => d.environment === "production" && d.status === "failed",
          ));
    if (!wanted)
      return {
        status: "failed",
        error: b.deploymentId
          ? "No such deployment on this resource."
          : "No failed production build to show a log for.",
      };
    const log = wanted.hasLog
      ? actions.platforms.buildLog(owner, projectId, resourceId, wanted.id).log
      : undefined;
    return {
      status: "done",
      output: log
        ? {
            deploymentId: wanted.id,
            error: log.error,
            truncated: log.truncated,
            ...(log.incomplete && { incomplete: true }),
            lines: log.lines.slice(-400).map((l) => ({
              ...l,
              line: clip(l.line, 1_000),
            })),
          }
        : {
            deploymentId: wanted.id,
            missing:
              "No log has been collected for it yet; the owner can fetch it from Deployments.",
          },
    };
  }

  const operationsRead = (owner: string, projectId: string) => {
    const {
      runner,
      resources,
      signals,
      queues,
      batches,
      activity,
      production,
    } = actions.operations.overview(owner, projectId);
    return {
      untrusted: true,
      runner,
      // Where it's served, by what, and what's live: the platforms' own text.
      ...(production && { production }),
      queues,
      batches: batches.map((b) => ({
        id: b.id,
        queue: b.queue,
        status: b.status,
        items: b.items.length,
        createdAt: b.createdAt,
        finishedAt: b.finishedAt,
      })),
      activity: activity.slice(0, 10),
      resources: resources.map((c) => ({
        id: c.id,
        name: c.name,
        adapter: c.adapter,
        type: c.type,
        origin: c.origin,
        baseUrl: c.baseUrl,
        status: c.status,
        lastSuccessAt: c.lastSuccessAt,
        lastError: c.lastError,
        contract: c.contract,
        sessionId: c.sessionId,
      })),
      signals,
    };
  };

  function catalogue(
    owner: string,
    b: { projectId: string; resourceId?: string },
    collected = describedResources(owner, b.projectId),
  ) {
    const catalogues = actions.operations
      .catalogues(owner, b.projectId)
      .map(({ sealKey: _s, described: _d, ...c }) => c);

    const resources = [
      ...catalogues.map((c) => {
        const more = collected.find((x) => x.resource.id === c.resourceId);
        if (!more) return c;
        const operations = [...more.operations, ...c.operations];
        return {
          ...c,
          integration: more.description.name,
          count: operations.length,
          operations,
        };
      }),
      ...collected
        .filter((x) => !catalogues.some((c) => c.resourceId === x.resource.id))
        .map((x) => ({
          resourceId: x.resource.id,
          name: x.resource.name,
          integration: x.description.name,
          state: "ok" as const,
          count: x.operations.length,
          operations: x.operations,
        })),
    ];
    return {
      untrusted: true,
      resources: resources.filter(
        (c) => !b.resourceId || c.resourceId === b.resourceId,
      ),
    };
  }

  const reads: Record<
    string,
    (owner: string, input: unknown) => unknown | Promise<unknown>
  > = {
    snippets(owner, input) {
      z.object({}).strict().parse(input);
      return { snippets: actions.snippets.list(owner) };
    },
    automations(owner, input) {
      const b = z
        .object({ projectId: idSchema.optional() })
        .strict()
        .parse(input);
      if (b.projectId) domain.project(b.projectId, owner);
      return {
        automations: actions.automations.list(owner, b.projectId),
        runs: actions.automations.runs(owner, b.projectId, 30),
      };
    },
    state(owner, input) {
      const b = z
        .object({ archived: z.boolean().optional() })
        .strict()
        .parse(input);
      const state = actions.state(owner);
      return {
        projects: (b.archived
          ? store.list("projects", { ownerId: owner, archived: true })
          : state.projects
        ).map(projectSummary),
        sessions: (b.archived
          ? store.list("sessions", { ownerId: owner, archived: true })
          : state.sessions
        ).map(sessionSummary),
        settings: {
          providers: state.settings.providers,
          review: state.settings.review,
          automation: state.settings.automation,
          defaultProvider: state.settings.defaultProvider,
          balanceProviders: !!state.settings.balanceProviders,
          capacity: state.settings.capacity,
        },
        models: state.harnesses.map((h) => ({
          harness: h.harness,
          models: h.models.map((m) => ({
            id: m.id,
            name: m.name,
            efforts: m.efforts,
          })),
        })),
        worker: { status: state.worker.status, seenAt: state.worker.seenAt },
        authNotices: state.authNotices,
        automationsAttention: state.automationsAttention,
        quotas: state.quotas.map((q) => ({
          provider: q.provider,
          buckets: q.buckets,
          checkedAt: q.checkedAt,
          error: q.error,
        })),
      };
    },
    project(owner, input) {
      const p = domain.project(projectInput.parse(input).projectId, owner);
      return {
        ...projectSummary(p),
        instructions: clip(p.instructions, 20_000),
        documents: p.documents.map((d) => ({
          id: d.id,
          name: d.name,
          version: d.version,
          content: clip(d.content, 20_000),
        })),
        sources: sourcesOf(p),
        definition: redactDeep(p.definition),
      };
    },
    project_diagnostics: (owner, input) =>
      domain.diagnostics(projectInput.parse(input).projectId, owner),
    metrics: (owner, input) =>
      domain.metrics(
        owner,
        z
          .object({
            projectId: idSchema.optional(),
            since: z
              .string()
              .datetime()
              .transform((at) => new Date(at).toISOString())
              .optional(),
            offset: z.number().int().min(0).optional(),
            limit: z.number().int().min(1).max(100).optional(),
          })
          .strict()
          .parse(input),
      ),
    session(owner, input) {
      const id = sessionInput.parse(input).sessionId;
      const v = domain.view(id, owner),
        s = v.session,
        e = v.environment,
        d = v.delivery,
        p = store.require("projects", s.projectId);
      return {
        session: {
          ...sessionSummary(s),
          sourceId: s.sourceId,
          contextDocumentIds: s.contextDocumentIds,
        },
        project: { id: p.id, name: p.name },
        environment: {
          status: e.status,
          error: e.error && redact(e.error),
          preview: e.preview && {
            ...e.preview,
            error: e.preview.error && redact(e.preview.error),
          },
          revision: e.revision,
          baseRevision: e.baseRevision,
          ports: e.services.map((x) => x.port),
          definition: redactDeep(e.definition),
        },
        delivery: d && {
          id: d.id,
          mode: d.mode,
          status: d.status,
          prUrl: d.prUrl,
          error: d.error,
          findings: d.findings,
          checks: d.checks,
        },
        ...ciView(domain.latestCi(s.id)),
        executions: v.executions.slice(-10).map((x) => ({
          id: x.id,
          kind: x.kind,
          status: x.status,
          harness: x.harness,
          model: x.model,
          progress: redact(x.progress),
          error: x.error && redact(x.error),
          createdAt: x.createdAt,
          activityCount: x.activityCount ?? 0,
          usage: x.usage,
          context: contextSummary(x.context),
        })),
        messageCount: v.messageOffset + v.messages.length,
        messages: v.messages.slice(-30).map((m) => ({
          id: m.id,
          role: m.role,
          intent: m.intent,
          state: m.state,
          createdAt: m.createdAt,
          content: clip(m.content, 4000),
          ...(m.origin?.kind === "workspace" && {
            fromWorkspaceSession: m.origin.sessionId,
          }),
        })),
        artifacts: v.artifacts.slice(-30).map((a) => ({
          id: a.id,
          kind: a.kind,
          name: a.name,
          version: a.version,
          mime: a.mime,
          createdAt: a.createdAt,
        })),
        summary: v.summary && clip(v.summary.content, 8000),
      };
    },
    session_diagnostics(owner, input) {
      const id = sessionInput.parse(input).sessionId;
      return {
        ...domain.sessionDiagnostics(id, owner),
        ...ciView(domain.latestCi(id)),
      };
    },
    messages(owner, input) {
      const b = z
        .object({
          sessionId: idSchema,
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .strict()
        .parse(input);
      const s = domain.session(b.sessionId, owner);
      return store
        .list("messages", {
          sessionId: s.id,
          offset: b.offset ?? Math.max(0, store.count("messages", s.id) - 50),
          limit: b.limit ?? 50,
        })
        .map((m) => ({
          id: m.id,
          role: m.role,
          intent: m.intent,
          state: m.state,
          createdAt: m.createdAt,
          content: clip(m.content, 20_000),
          ...(m.origin?.kind === "workspace" && {
            fromWorkspaceSession: m.origin.sessionId,
          }),
        }));
    },
    activity(owner, input) {
      const b = z
        .object({
          sessionId: idSchema,
          executionId: idSchema.optional(),
          after: z.number().int().min(0).optional(),
        })
        .strict()
        .parse(input);
      const s = domain.session(b.sessionId, owner);
      const e = b.executionId
        ? store.get("executions", b.executionId)
        : store.recent("executions", s.id, 1)[0];
      ensure(e && e.sessionId === s.id, "Execution not found", 404);
      return {
        executionId: e.id,
        total: e.activityCount ?? 0,
        entries: store
          .list("activity", {
            sessionId: s.id,
            executionId: e.id,
            offset: b.after ?? Math.max(0, (e.activityCount ?? 0) - 200),
            limit: 200,
          })
          .map((a) => ({
            seq: a.seq,
            kind: a.kind,
            title: a.title,
            ...(a.detail && { detail: clip(a.detail, 4000) }),
          })),
      };
    },
    artifact(owner, input) {
      const b = z
        .object({
          artifactId: idSchema,
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(100_000).default(50_000),
        })
        .strict()
        .parse(input);
      const a = store.get("artifacts", b.artifactId);
      ensure(a, "Artifact not found", 404);
      domain.session(a.sessionId, owner);
      const binary = a.kind === "attachment" || a.kind === "screenshot";
      // Redacted before it is cut, so a chunk can't end inside a secret.
      const text = binary ? "" : redactArtifact(a);
      return {
        id: a.id,
        artifactId: a.artifactId,
        sessionId: a.sessionId,
        kind: a.kind,
        name: a.name,
        mime: a.mime,
        version: a.version,
        revision: a.revision,
        content: binary
          ? "[binary content omitted]"
          : text.slice(b.offset, b.offset + b.limit),
        contentLength: text.length,
        ...(b.offset + b.limit < text.length && {
          nextOffset: b.offset + b.limit,
        }),
      };
    },
    async logs(owner, input) {
      const s = domain.session(sessionInput.parse(input).sessionId, owner);
      const value = await actions.call(s, "logs");
      return redactDeep(value, 50_000);
    },
    async diff(owner, input) {
      const s = domain.session(sessionInput.parse(input).sessionId, owner);
      const value = await actions.diff(s);
      return {
        ...value,
        content: redact(clip(String(value?.content ?? ""), 100_000)),
      };
    },
    // A project's resources on its connections, their signals and the runner.
    connections(owner, input) {
      const b = projectInput.parse(input);
      return operationsRead(owner, b.projectId);
    },
    // Production text, so marked untrusted; long lines are cut to fit a turn.
    connection_logs(owner, input) {
      const { projectId, ...query } = logsQuerySchema
        .omit({ after: true })
        .extend({
          projectId: idSchema,
          limit: z.number().int().min(1).max(200).default(50),
        })
        .strict()
        .parse(input);
      const page = actions.operations.logs(owner, projectId, query);
      return {
        untrusted: true,
        sources: actions.operations.overview(owner, projectId).logs,
        more: page.more,
        lines: page.lines.map((line) => ({
          ...line,
          body: clip(line.body, 2_000),
        })),
      };
    },
    // What each app's queues hold: production text, so marked untrusted.
    connection_queue(owner, input) {
      const { projectId, ...query } = queueQuerySchema
        .extend({
          projectId: idSchema,
          limit: z.number().int().min(1).max(200).default(50),
        })
        .strict()
        .parse(input);
      const page = actions.operations.queueItems(owner, projectId, query);
      return {
        untrusted: true,
        sources: actions.operations.overview(owner, projectId).queues,
        more: page.more,
        items: page.items,
      };
    },
    // Platforms the owner connected, and what each token was seen to read.
    connections_list(owner, input) {
      z.object({})
        .strict()
        .parse(input ?? {});
      const { connections, resources } = actions.platforms.connections(owner);
      return {
        untrusted: true,
        connections: connections.map((a) => ({
          id: a.id,
          adapter: a.adapter,
          name: a.name,
          status: a.status,
          accounts: a.accounts.map((x) => x.name),
          proven: a.proven,
          missing: a.missing,
          checkedAt: a.checkedAt,
          lastError: a.lastError,
        })),
        resources,
      };
    },
    // Batches proposed and applied, with each decision's outcome.
    connection_history(owner, input) {
      const b = projectInput.parse(input);
      return {
        untrusted: true,
        batches: actions.batches.history(owner, b.projectId, 30),
        reads: actions.reads.history(owner, b.projectId, 30),
      };
    },
    // What each resource offers to be done, whatever its integration: an
    // app's own catalogue, or what its integration's description lists, both
    // the reads answered from what's collected and what its adapter runs.
    connection_catalogue(owner, input) {
      const b = z
        .object({ projectId: idSchema, resourceId: idSchema.optional() })
        .strict()
        .parse(input);
      return catalogue(owner, b);
    },
    async github_repositories(owner, input) {
      const b = z
        .object({
          query: z.string().max(200).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .strict()
        .parse(input);
      const { login, repositories } = await actions.githubRepositories();
      const projects = store
        .list("projects", { ownerId: owner, limit: 500 })
        .filter((p) => !p.scope);
      const matches = matchRepositories(repositories, b.query ?? "");
      return {
        login,
        total: repositories.length,
        matches: matches.length,
        repositories: matches.slice(0, b.limit ?? 50).map((r) => ({
          ...r,
          description: r.description && clip(r.description, 300),
          projects: projects
            .filter((p) => p.sources.some((x) => x.remote === r.remote))
            .map((p) => ({ id: p.id, name: p.name })),
        })),
      };
    },
  };

  // Running a read on an app: it changes nothing there, so any turn may,
  // and it's recorded as this session's. Its output is untrusted data.
  async function connectionRead(ws: Session, e: Execution, input: unknown) {
    const b = z
      .union([
        readRequestSchema.extend({ projectId: idSchema }).strict(),
        z.object({ readId: idSchema }).strict(),
      ])
      .parse(input ?? {});
    // A read the resource's integration describes is answered here.
    if (!("readId" in b)) {
      const p = project(ws.ownerId, b.projectId);
      const found = describedResources(ws.ownerId, p.id).find(
        (x) =>
          (!b.resourceId || x.resource.id === b.resourceId) &&
          x.operations.some((o) => o.id === b.operation),
      );
      if (found) {
        actions.access.forRead(
          ws.ownerId,
          found.resource,
          b.operation,
          readPrincipal(p.id, e.origin),
          platformReads[b.operation as PlatformRead],
        );
        return redactDeep({
          untrusted: true,
          resourceId: found.resource.id,
          operation: b.operation,
          ...describedRead(
            ws.ownerId,
            p.id,
            found.resource.id,
            b.operation as PlatformRead,
            b.input as Record<string, unknown> | undefined,
          ),
        });
      }
    }
    const asked =
      "readId" in b
        ? b
        : {
            readId: actions.reads.request(
              ws.ownerId,
              project(ws.ownerId, b.projectId).id,
              {
                resourceId: b.resourceId,
                operation: b.operation,
                input: b.input,
              },
              { kind: "workspace", sessionId: ws.id, executionId: e.id },
              readPrincipal(b.projectId, e.origin),
            ).id,
          };
    const r = await actions.reads.settle(ws.ownerId, asked.readId);
    return redactDeep({
      untrusted: true,
      ...r,
      ...(r.status !== "done" &&
        r.status !== "failed" && {
          note: "Still running. Ask again with connection_read {readId}.",
        }),
    });
  }

  // Project sessions have no Workspace authority. Derive their target and
  // principal from the leased execution, even when resuming a pending read.
  async function projectRead(id: string, lease: string, tool: ProjectReadTool) {
    const e = domain.leased(id, lease);
    const session = store.require("sessions", e.sessionId);
    const { ownerId: owner, projectId } = session;
    const origin = effectiveOrigin(store, e.origin);
    ensure(
      e.kind !== "review" && may(e, origin, "connection_read") === true,
      "This turn cannot read operations",
      403,
    );
    const principal = readPrincipal(projectId, origin);
    function available(resourceId?: string) {
      const p = project(owner, projectId);
      ensure(!p.archivedAt, "Restore this project first", 409);
      const linked = actions.operations.overview(owner, projectId).resources;
      const collected = describedResources(owner, projectId, linked);
      return catalogue(
        owner,
        { projectId, resourceId },
        collected,
      ).resources.flatMap((c) => {
        const resource = linked.find((r) => r.id === c.resourceId);
        if (!resource) return [];
        const local = collected.find((x) => x.resource.id === c.resourceId);
        const operations = c.operations.filter((op) => {
          if (op.kind !== "read" || op.unavailable) return false;
          const cached = local?.operations.some((o) => o.id === op.id);
          if (!cached && resource.status !== "connected") return false;
          try {
            actions.access.forRead(
              owner,
              resource,
              op.id,
              principal,
              cached ? platformReads[op.id as PlatformRead] : op.id,
            );
            return true;
          } catch (error) {
            if (error instanceof DomainError && error.status === 403)
              return false;
            throw error;
          }
        });
        return operations.length
          ? [
              {
                resourceId: c.resourceId,
                name: c.name,
                operations,
                local: local?.operations,
              },
            ]
          : [];
      });
    }
    if (tool.operation === "connection_catalogue")
      return redactDeep({
        untrusted: true,
        resources: available(tool.resourceId).map(
          ({ local: _local, ...c }) => c,
        ),
      });
    function authorize(resourceId: string, operation: string) {
      const resource = available(resourceId).find((c) =>
        c.operations.some((o) => o.id === operation),
      );
      ensure(resource, "Read unavailable or access denied", 403);
      return resource.local?.some((o) => o.id === operation);
    }
    function check(readId: string) {
      const r = store.get("opsReads", readId);
      ensure(
        r &&
          r.ownerId === owner &&
          r.projectId === projectId &&
          r.requestedBy.kind === "session" &&
          r.requestedBy.sessionId === session.id,
        "Read not found",
        404,
      );
      authorize(r.resourceId, r.operation);
    }
    const b = tool.input;
    let readId: string;
    if ("readId" in b) {
      readId = b.readId;
      check(readId);
    } else {
      if (authorize(b.resourceId, b.operation))
        return redactDeep({
          untrusted: true,
          resourceId: b.resourceId,
          operation: b.operation,
          ...describedRead(
            owner,
            projectId,
            b.resourceId,
            b.operation as PlatformRead,
            b.input,
          ),
        });
      readId = actions.reads.request(
        owner,
        projectId,
        b,
        { kind: "session", sessionId: session.id, executionId: id },
        principal,
      ).id;
    }
    const result = await actions.reads.settle(owner, readId);
    domain.leased(id, lease);
    check(readId);
    return redactDeep({
      untrusted: true,
      ...result,
      ...(result.status !== "done" &&
        result.status !== "failed" && {
          note: "Still running. Poll connection_read with input {readId}.",
        }),
    });
  }

  return { reads, connectionRead, projectRead };
}
