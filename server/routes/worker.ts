import { canonicalJson } from "../../contract/approvals.ts";
import { signalSchema } from "../../shared/signals.ts";
import {
  binaryArtifact,
  previewInUse,
  workspaceVia,
  type EnvironmentDefinition,
  type Session,
} from "../../shared/types.ts";
import { installationOwner } from "../auth.ts";
import { effectiveOrigin, may } from "../authority.ts";
import { ensure, redact, redactArtifact } from "../domain.ts";
import { previewTarget } from "../preview-grants.ts";
import {
  appCalls,
  artifactContentCall,
  savedDataSchema,
  turnStateSchema,
  type AppCalls,
  type Output,
  type Parsed,
} from "../protocol.ts";
import { publicQuotaFailure } from "../quotas.ts";
import { signals } from "../signals.ts";
import { entity, now } from "../store.ts";
import { definitionImages, engineOf } from "../validation.ts";
import type { App, AppDeps } from "./context.ts";

export function registerWorkerRoutes(app: App, deps: AppDeps) {
  const {
    store,
    config,
    domain,
    github,
    actions,
    workspace,
    subSessions,
    logins,
  } = deps;
  const { operations, env, event } = actions;

  // Trusted worker calls (server/protocol.ts appCalls). Each input is parsed
  // with its schema; lease and session boundaries remain enforced here.
  const worker = <K extends keyof AppCalls>(
    name: K,
    handler: (
      input: Parsed<AppCalls[K]>,
      id: string,
    ) => Output<AppCalls[K]> | Promise<Output<AppCalls[K]>>,
  ) =>
    app.post(`/api/worker${appCalls[name].path}`, async (c) => {
      const text = await c.req.text();
      const input = appCalls[name].input.parse(
        text.trim() ? JSON.parse(text) : {},
      ) as Parsed<AppCalls[K]>;
      return c.json((await handler(input, c.req.param("id") ?? "")) ?? null);
    });

  worker("claim", () => domain.claimWork());
  worker("titles", () => domain.pendingTitles());
  worker("title", (b, id) => {
    domain.generatedTitle(id, b.title, b.usage);
    return { ok: true };
  });
  worker("logins", (b) => {
    logins.changed(b);
    return { ok: true };
  });
  worker("status", (b) => {
    const { logins: _logins, loginSnapshot: _snapshot, ...report } = b;
    logins.applyWorkerStatus(b);
    logins.retry();
    // The report and its announcement commit together.
    domain.reportWorker(report);
    return { ok: true };
  });
  // A turn's heartbeat also shows the worker is alive, reviving one overdue;
  // Domain.heartbeat announces that, whichever caller renews it.
  worker("heartbeat", (b, id) =>
    domain.heartbeat(id, b.leaseToken, b.progress, b.reply, b.activity),
  );
  worker("complete", (b, id) => domain.complete(id, b.leaseToken, b));
  worker("turn", (b, id) => domain.saveTurn(id, b.leaseToken, b.turn));
  worker("context", (b, id) => {
    const e = domain.leased(id, b.leaseToken);
    const s = store.require("sessions", e.sessionId);
    return {
      diagnostics: domain.sessionDiagnostics(s.id, s.ownerId),
      session: s,
      environment: env(s),
      project: store.require("projects", s.projectId),
      delivery: e.deliveryId
        ? store.require("deliveries", e.deliveryId)
        : undefined,
      ...(domain.inWorkspace(s)
        ? { workspace: workspace.context(e, s) }
        : { tree: subSessions.context(s) }),
    };
  });
  // Paged like artifact reads, for what the transcript in context left out.
  worker("messages", (b, id) => {
    const e = domain.leased(id, b.leaseToken);
    const page = store.transcriptPage(
      e.sessionId,
      e.messageId,
      b.offset,
      b.limit,
    );
    return {
      total: page.total,
      items: page.items.map((m) => {
        const content = redact(m.content);
        return {
          id: m.id,
          role: m.role,
          createdAt: m.createdAt,
          content: content.slice(0, 100_000),
          contentLength: content.length,
        };
      }),
      ...(b.offset + b.limit < page.total && {
        nextOffset: b.offset + b.limit,
      }),
    };
  });
  // A Workspace turn's tools: reads in any turn, owner actions in Build turns.
  worker("projectRead", (b, id) =>
    workspace.projectRead(id, b.leaseToken, b.tool),
  );
  worker("workspace", async (b, id) =>
    workspace.run(id, b.leaseToken, b.action, b.input),
  );
  // A project session's turn starts, steers and delivers its sub-sessions.
  worker("sessions", (b, id) =>
    subSessions.run(id, b.leaseToken, b.action, b.input),
  );
  // The agent making an app operable records where it serves the contract.
  worker("operationsUrl", (b, id) => {
    const e = domain.leased(id, b.leaseToken);
    ensure(e.editable, "Only a writable turn records this", 409);
    operations.setContractUrl(e.sessionId, e.projectId, b.url);
    return { ok: true };
  });
  const previewTargets = (report?: { services: { target: string }[] }) =>
    ensure(
      !report ||
        report.services.every((service) =>
          previewTarget(service.target, config),
        ),
      "environment.services.target: Invalid preview target",
    );
  worker("artifacts", (b, id) => {
    const e = domain.leased(id, b.leaseToken);
    const a = b.artifact;
    ensure(
      a.action === "list" || a.action === "read",
      "Use evidence to publish an artifact",
    );
    if (a.action === "list") {
      const items = store.artifactHeads(
        e.sessionId,
        a.kind,
        a.offset,
        a.limit + 1,
      );
      return {
        items: items.slice(0, a.limit),
        ...(items.length > a.limit && { nextOffset: a.offset + a.limit }),
      };
    }
    const record = store.get("artifacts", a.id);
    ensure(
      record && record.sessionId === e.sessionId,
      "Artifact not found in this session",
      404,
    );
    const { content: stored, stream, ...metadata } = record;
    const binary = binaryArtifact(record);
    const content = binary ? "" : redactArtifact(record);
    return {
      ...metadata,
      binary,
      contentLength: content.length,
      content: content.slice(a.offset, a.offset + a.limit),
      ...(a.offset + a.limit < content.length && {
        nextOffset: a.offset + a.limit,
      }),
    };
  });
  app.post(`/api/worker${artifactContentCall.path}`, async (c) => {
    const text = await c.req.text();
    const input = artifactContentCall.input.parse(
      text.trim() ? JSON.parse(text) : {},
    );
    const e = domain.leased(c.req.param("id") ?? "", input.leaseToken);
    const record = store.get("artifacts", input.id);
    ensure(
      record && record.sessionId === e.sessionId,
      "Artifact not found in this session",
      404,
    );
    ensure(binaryArtifact(record), "Artifact is not binary", 400);
    const body = Buffer.from(record.content, "base64");
    return c.body(new Uint8Array(body), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(body.length),
    });
  });
  // The repository remembers its default branch for labels and later merges.
  function learnDefaultBranch(s: Session, branch: string, current: boolean) {
    const p = store.require("projects", s.projectId);
    const repository = p.sources.find((r) => r.id === s.sourceId);
    if (
      !repository ||
      repository.defaultBranch === branch ||
      (repository.defaultBranch && !current)
    )
      return;
    store.put("projects", {
      ...p,
      sources: p.sources.map((r) =>
        r === repository ? { ...r, defaultBranch: branch } : r,
      ),
    });
    store.event("project.updated", { id: p.id }, p.id);
  }
  worker("evidence", (b, id) => {
    const e = domain.leased(id, b.leaseToken),
      s = store.require("sessions", e.sessionId);
    previewTargets(b.environment);
    return store.transaction(() => {
      if (b.integration) {
        const d = e.deliveryId && store.get("deliveries", e.deliveryId);
        ensure(
          e.kind === "integration" && d && d.mode === "merge_main",
          "Execution does not integrate main",
          409,
        );
        const value = store.put("deliveries", {
          ...d,
          ...b.integration,
          // Its turn was for the branch it lands on no longer.
          ...(b.integration.baseBranch &&
            d.baseBranch !== b.integration.baseBranch && {
              landing: undefined,
            }),
        });
        event(s, "delivery.updated", value);
        if (b.integration.baseBranch)
          learnDefaultBranch(s, b.integration.baseBranch, true);
      }
      // A clone's branch only fills in an unknown one; a merge asks the remote.
      if (b.defaultBranch) learnDefaultBranch(s, b.defaultBranch, false);
      if (b.follow) learnDefaultBranch(s, b.follow.branch, true);
      if (b.environment) {
        store.put("environments", {
          ...env(s),
          ...b.environment,
          // A recovered environment must not keep reporting its last failure.
          error:
            b.environment.status === "failed"
              ? (b.environment.error ?? env(s).error)
              : undefined,
          lastUsedAt: now(),
        });
        event(s, "environment.updated", {
          id: s.id,
          status: b.environment.status,
        });
      }
      if (b.checkpoint) {
        const cp = domain.checkpoint(s, {
          ...b.checkpoint,
          executionId: e.id,
        });
        store.put("executions", {
          ...store.require("executions", e.id),
          checkpointId: cp.id,
        });
      }
      // The turn's notice commits with the baseline its follow report moves.
      if (b.turn) {
        const current = store.require("executions", e.id);
        store.put("executions", {
          ...current,
          turn: turnStateSchema.parse({
            ...domain.turnOf(current),
            ...b.turn,
          }),
        });
      }
      // After the environment report, so the base the follow moved stays.
      if (b.follow) domain.applyFollow(s, b.follow, e.id);
      if (b.systemArtifact) {
        const { stream, ...content } = b.systemArtifact;
        domain.systemArtifact(s, stream, { ...content, executionId: e.id });
      }
      return {
        ok: true,
        ...(b.artifact && {
          artifact: domain.publishArtifact(e.id, b.leaseToken, b.artifact),
        }),
      };
    });
  });
  // An agent's environment definition reaches the project only after the worker
  // has prepared it successfully in the session, and only from a writable turn.
  worker("projectDefinition", (b, id) => {
    const e = domain.leased(id, b.leaseToken),
      s = store.require("sessions", e.sessionId);
    ensure(
      e.editable && !s.readOnly && s.writer === "agent",
      "This execution does not hold a writable session capability",
      409,
    );
    ensure(
      !domain.inWorkspace(s),
      "Workspace sessions have no environment to change",
      409,
    );
    // Work a Workspace agent delegated, for the owner or for an automation's
    // run, keeps its definition in the session and proposes it in that
    // Workspace session; the owner's own work, and automations' own runs
    // allowed to build, save it to the project.
    const from = effectiveOrigin(
      store,
      e.origin ?? store.get("messages", e.messageId)?.origin,
    );
    const promote = may(e, from, "promote_definition");
    ensure(promote === true || !!workspaceVia(from), promote as string, 403);
    if (promote !== true) {
      if (
        canonicalJson(store.require("projects", s.projectId).definition) ===
        canonicalJson(b.definition)
      )
        return b.definition;
      ensure(
        domain.proposeDefinition,
        "Workspace proposal handler is unavailable",
        503,
      );
      return {
        savedToProject: false as const,
        proposal: domain.proposeDefinition(e, b.definition),
      };
    }
    return store.transaction(() => {
      const p = store.require("projects", s.projectId);
      const value = store.put("projects", {
        ...p,
        definition: b.definition,
        tuned: {
          by: "agent",
          at: now(),
          sessionId: s.id,
          ...(b.revision && { revision: b.revision }),
          ...(b.validation && {
            validation: {
              ...b.validation,
              output: b.validation.output && redact(b.validation.output),
            },
          }),
        },
      });
      store.event("project.updated", { id: p.id }, p.id);
      // The session's save status follows, replacing an owner's failed save.
      domain.markDefinition(
        s,
        b.definition,
        "agent",
        value.tuned?.validation ? { validation: value.tuned.validation } : {},
      );
      return value.definition;
    });
  });
  worker("operationHeartbeat", (b, id) =>
    domain.operations.heartbeat(id, b.leaseToken),
  );
  worker("operationComplete", (b, id) => {
    previewTargets(b.environment);
    const { leaseToken, follow, ...outcome } = b;
    if (
      outcome.status === "succeeded" &&
      store.get("operations", id)?.kind === "save-data"
    )
      outcome.result = savedDataSchema.parse(outcome.result);
    return store.transaction(() => {
      const result = domain.operations.complete(id, leaseToken, outcome);
      const op = store.get("operations", id);
      const s = op && store.get("sessions", op.sessionId);
      if (follow && s) {
        learnDefaultBranch(s, follow.branch, true);
        domain.applyFollow(s, follow);
      }
      return result;
    });
  });
  // A merged session's data replaces the default only while the owner opts in.
  worker("projectData", (saved, id) =>
    store.transaction(() => {
      const p = store.require("projects", id);
      ensure(
        p.data?.promoteOnMerge,
        "Project data does not follow merges",
        409,
      );
      ensure(
        store.get("sessions", saved.savedFrom)?.projectId === p.id,
        "Session does not belong to this project",
        409,
      );
      const value = store.put("projects", {
        ...p,
        data: { ...p.data, ...saved },
      });
      store.event("project.updated", { id: p.id }, p.id);
      return value.data;
    }),
  );
  // Today every source is a repository that Connect GitHub's token reaches.
  worker("sourceAccess", async (b, projectId) => {
    const p = store.get("projects", projectId);
    ensure(
      p?.sources.some((r) => r.id === b.sourceId),
      "The project has no such source",
      404,
    );
    return { token: await github?.token() };
  });
  worker("repositoryCredentials", async (b, id) => {
    const op = domain.repositoryCreations.leased(id, b.leaseToken);
    ensure(
      github?.status().status === "connected" &&
        github.status().login === op.owner,
      `Connect GitHub as ${op.owner} before retrying repository setup`,
      409,
    );
    const token = await github!.token();
    domain.repositoryCreations.leased(id, b.leaseToken);
    ensure(
      token &&
        github?.status().status === "connected" &&
        github.status().login === op.owner,
      "The GitHub connection changed during repository setup. Retry with the original account.",
      409,
    );
    return { token };
  });
  worker("repositoryHeartbeat", (b, id) =>
    domain.repositoryCreations.heartbeat(id, b.leaseToken),
  );
  worker("repositoryProgress", (b, id) =>
    domain.repositoryCreations.progress(id, b.leaseToken, b.step, b.repository),
  );
  worker("repositoryComplete", (b, id) => {
    const result = domain.repositoryCreations.complete(
      id,
      b.leaseToken,
      b.status,
      b.error,
    );
    if (b.status === "succeeded") github?.refreshRepositories();
    return result;
  });
  worker("harnesses", (rows) => {
    store.transaction(() => {
      for (const row of rows)
        store.put("harnesses", { ...entity(row.harness), ...row });
      store.event("harnesses.updated", {});
      domain.applyCatalogDefaults();
      store.event("settings.updated", { id: "settings" });
    });
    return { ok: true };
  });
  worker("quotas", (report) =>
    store.transaction(() => {
      const previous = store.get("quotas", report.provider);
      const value = store.put("quotas", {
        ...(previous || entity(report.provider)),
        ...report,
        buckets: report.error && previous ? previous.buckets : report.buckets,
        checkedAt: report.error ? previous?.checkedAt : report.checkedAt,
        error: report.error ? publicQuotaFailure(report.error) : undefined,
      });
      store.event("quota.updated", { provider: report.provider });
      return value;
    }),
  );
  // Terminal connections check the session's writer at the worker.
  worker("session", (_, id) => {
    const s = store.require("sessions", id);
    return {
      session: s,
      environment: env(s),
      project: store.require("projects", s.projectId),
    };
  });
  worker("retention", (b, id) => domain.retention(id, b.executions));
  /** Work on the session, which may rely on its environment and preview. */
  const busy = (s: Session) =>
    !!s.writer || !!s.activeExecutionId || !!domain.operations.open(s.id);
  worker("environments", () =>
    store.all("environments").map((e) => {
      const p = store.require("projects", e.projectId);
      return {
        environment: e,
        session: store.require("sessions", e.sessionId),
        project: {
          archived: !!p.archivedAt,
          allowContainerEngine: !!p.allowContainerEngine,
          lastInteractionAt: p.lastInteractionAt,
        },
      };
    }),
  );
  worker("imagesInUse", () => {
    const images = new Set<string>();
    const add = (d: EnvironmentDefinition, archived: boolean) => {
      for (const image of [
        ...(archived ? [] : definitionImages(d)),
        ...(engineOf(d)?.preload ?? []),
      ])
        images.add(image);
    };
    for (const p of store.all("projects")) add(p.definition, !!p.archivedAt);
    for (const e of store.all("environments"))
      add(
        e.definition,
        !!store.require("sessions", e.sessionId).archivedAt ||
          !!store.require("projects", e.projectId).archivedAt,
      );
    return [...images];
  });
  // Background readiness may outlive a turn; it can update only its own current start.
  worker("preview", (b, id) => {
    const s = store.require("sessions", id);
    return store.transaction(() => {
      const environment = env(s);
      if (
        environment.status !== "ready" ||
        environment.generation !== b.generation ||
        !b.preview.attempt ||
        environment.preview?.attempt !== b.preview.attempt
      )
        return { updated: false };
      store.put("environments", {
        ...environment,
        preview: {
          ...b.preview,
          error: b.preview.error && redact(b.preview.error),
        },
        startup: b.startup ?? environment.startup,
      });
      event(s, "environment.preview.updated", { id: s.id });
      return { updated: true };
    });
  });
  worker("previewStop", (b, id) => {
    const s = store.require("sessions", id);
    return store.transaction(() => {
      const environment = env(s);
      const own = b.work && domain.leased(b.work.id, b.work.leaseToken);
      ensure(
        !own || (own.sessionId === s.id && own.kind === "test"),
        "Only the session's own pre-merge step may stop its preview",
        403,
      );
      if (
        environment.status !== "ready" ||
        environment.generation !== b.generation ||
        environment.preview?.status !== "ready" ||
        environment.preview.attempt !== b.attempt ||
        (!own && busy(s)) ||
        previewInUse(environment)
      )
        return { stop: false };
      store.put("environments", {
        ...environment,
        preview: { status: "stopped", attempt: b.attempt },
      });
      event(s, "environment.preview.updated", { id: s.id });
      return { stop: true };
    });
  });
  worker("sleep", (b, id) => {
    const s = store.require("sessions", id);
    ensure(!busy(s), "Environment is busy", 409);
    store.transaction(() => {
      store.put("environments", {
        ...env(s),
        status: "sleeping",
        services: [],
        preview: { status: "none" },
        generation: b.generation ?? env(s).generation,
      });
      event(s, "environment.sleeping", { id: s.id });
    });
    return { ok: true };
  });
  const ownerLogin = () => {
    const connection = github?.status();
    return connection?.status === "connected" ? connection.login : undefined;
  };
  worker("deliveries", () => domain.deliveryTargets(ownerLogin()));
  worker("deliveryFeedback", (b, id) => domain.deliveryFeedback(id, b));
  worker("deliveryClaim", (_, id) => domain.claimDelivery(id, ownerLogin()));
  worker("deliveryHeartbeat", (b, id) =>
    domain.renewDelivery(id, b.leaseToken),
  );
  worker("deliverySquash", (b, id) =>
    domain.recordSquash(id, b.leaseToken, b.squash),
  );
  worker("deliveryCi", (b, id) => domain.recordCi(id, b.report));
  // Facts from outside raise their signal once, however often reported.
  worker("signal", (b) => {
    const projectId = b.signal.projectId;
    const ownerId =
      typeof projectId === "string"
        ? store.get("projects", projectId)?.ownerId
        : installationOwner(config);
    ensure(ownerId, "No owner for this signal", 409);
    const signal = signalSchema.parse({ ...b.signal, ownerId });
    let raised = false;
    store.dedupe("signal", signal.dedupeKey, () => {
      signals(store).emit(signal);
      raised = true;
      return { ok: true };
    });
    return { ok: true, duplicate: !raised };
  });
  worker("deliveryUpdate", (b, id) => domain.updateDelivery(id, b));
}
