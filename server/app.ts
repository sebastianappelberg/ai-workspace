import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { getCookie, setCookie } from "hono/cookie";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { quotaReportSchema } from "./quotas.ts";
import { Store, entity, now } from "./store.ts";
import { Domain, DomainError, ensure, redact } from "./domain.ts";
import {
  authenticated,
  validOwnerOrigin,
  installAuth,
  secureEqual,
  digest,
  type Config,
} from "./auth.ts";
import type { Gateway } from "./gateway.ts";
import { WorkerGateway } from "./gateway.ts";
import type { GitHubConnection } from "./github.ts";
import {
  previewStateSchema,
  startupTimingSchema,
  definitionSchema,
  projectPatch,
  modelSchema,
  idSchema,
} from "./validation.ts";
import type { Session, Environment, Artifact } from "../shared/types.ts";
export function previewHost(config: Config, sessionId: string, port: number) {
  const base = new URL(config.previewOrigin!);
  base.hostname = `s-${sessionId}-p-${port}.${base.hostname}`;
  return base;
}
export function previewSession(host: string, config: Config) {
  if (!config.previewOrigin) return;
  const base = new URL(config.previewOrigin).host;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^s-([a-zA-Z0-9-]+)-p-(\\d+)\\.${escaped}$`).exec(host);
}
/**
 * Owners reach a session's preview with short-lived grants the workbench
 * mints for them; visitors with a share link. Only owner requests carry the
 * owner header to the application.
 */
export type PreviewRole = "owner" | "visitor";
export function previewGrant(
  store: Store,
  sessionId: string,
  port: number,
  role: PreviewRole,
  lifetime: number,
  /** Exchanged once for a cookie, so the address cannot be reused. */
  once = false,
) {
  const token = randomBytes(32).toString("hex");
  store.put("meta", {
    ...entity(`preview:${digest(token)}`),
    value: JSON.stringify({
      sessionId,
      port,
      role,
      once,
      expires: Date.now() + lifetime,
    }),
  });
  return token;
}
export function previewAccess(
  store: Store,
  sessionId: string,
  port: number,
  token?: string,
): PreviewRole | false {
  if (!token) return false;
  const record = store.get("meta", `preview:${digest(token)}`);
  if (!record) return false;
  const v = JSON.parse(record.value);
  return v.sessionId === sessionId && v.port === port && v.expires > Date.now()
    ? (v.role ?? "owner")
    : false;
}
/** Turns a grant into the cookie value that keeps a browser in the preview. */
export function previewExchange(
  store: Store,
  sessionId: string,
  port: number,
  token?: string,
) {
  const role = previewAccess(store, sessionId, port, token);
  if (!role) return;
  const record = JSON.parse(
    store.require("meta", `preview:${digest(token!)}`).value,
  );
  if (!record.once)
    return {
      role,
      cookie: token!,
      maxAge: Math.floor((record.expires - Date.now()) / 1000),
    };
  store.remove("meta", `preview:${digest(token!)}`);
  return {
    role,
    cookie: previewGrant(store, sessionId, port, role, ownerVisit),
    maxAge: ownerVisit / 1000,
  };
}
/** How long an owner stays in a preview before the workbench is asked again. */
const ownerVisit = 12 * 3600_000;
export const shareLifetime = 7 * 86400_000;
// The gateway proxies only to ports the worker published: on loopback, or on
// the configured host of a remote engine.
export function previewTarget(target: string, config: Config) {
  const match = /^http:\/\/([\w.-]+):(\d+)$/.exec(target);
  return (
    !!match &&
    (match[1] === "127.0.0.1" ||
      (!!config.publishHost && match[1] === config.publishHost))
  );
}
const savedData = z.object({
  snapshot: z.string().regex(/^[a-z0-9]{1,40}$/),
  volumes: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/)).max(16),
  savedAt: z.string().max(100),
  savedFrom: idSchema,
});
const deliveryLease = 120_000;
export function createApp(
  store: Store,
  config: Config,
  gateway: Gateway = new WorkerGateway(
    process.env.WORKER_URL || "http://127.0.0.1:3081",
    config.workerToken || "",
  ),
  github?: GitHubConnection,
  /** Whether the door listens on a session address (server/preview.ts). */
  doorOpen: (port: number) => boolean = () => true,
) {
  const app = new Hono<{ Variables: { owner: string } }>();
  const domain = new Domain(store);
  app.use(
    "*",
    bodyLimit({
      maxSize: 8 * 1024 * 1024,
      onError: (c) => c.json({ error: "Request is too large" }, 413),
    }),
  );
  app.onError((e, c) => {
    if (e instanceof z.ZodError)
      return c.json(
        {
          error: e.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; "),
        },
        400,
      );
    return c.json(
      { error: redact(e.message) },
      (e instanceof DomainError ? e.status : 500) as any,
    );
  });
  app.get("/api/health", (c) =>
    c.json({ ok: true, product: "Hosted Agent Workbench" }),
  );
  // Preview origins never enter owner authentication, even in development mode.
  app.use("*", async (c, next) => {
    const match = previewSession(new URL(c.req.url).host, config);
    if (match) {
      const id = match[1],
        port = Number(match[2]);
      const env = store.get("environments", id);
      if (!env || !env.services.some((s) => s.port === port))
        return c.text("Preview unavailable", 404);
      if (c.req.path === "/__auth") {
        const grant = previewExchange(store, id, port, c.req.query("token"));
        if (!grant) return c.text("Preview access denied", 403);
        setCookie(c, "workbench_preview", grant.cookie, {
          httpOnly: true,
          // Previews are embedded across origins. Partitioning confines the
          // capability to this workspace's top-level browser site.
          sameSite: "None",
          secure: true,
          partitioned: true,
          path: "/",
          maxAge: grant.maxAge,
        });
        return c.redirect("/");
      }
      return c.text("Preview connection requires the HTTP gateway", 502);
    }
    if (
      config.previewOrigin &&
      new URL(c.req.url).hostname.endsWith(
        new URL(config.previewOrigin).hostname,
      )
    )
      return c.text("Preview access denied", 403);
    await next();
  });
  installAuth(app, store, config);
  app.use("/api/worker/*", async (c, next) => {
    const bearer = c.req.header("Authorization");
    if (
      !config.workerToken ||
      !bearer ||
      !secureEqual(bearer, `Bearer ${config.workerToken}`)
    )
      return c.json({ error: "Worker authorization required" }, 401);
    await next();
  });
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/health" || c.req.path.startsWith("/api/worker/"))
      return next();
    const owner = authenticated(c, store, config);
    if (!owner)
      return c.json({ error: "Sign in to this private workspace" }, 401);
    c.set("owner", owner);
    if (
      !["GET", "HEAD"].includes(c.req.method) &&
      !validOwnerOrigin(c.req.raw.headers, config)
    )
      return c.json({ error: "Invalid origin" }, 403);
    await next();
  });
  const owner = (c: any) => c.get("owner") as string;
  const session = (c: any) => domain.session(c.req.param("id"), owner(c));
  const env = (s: Session) => store.require("environments", s.id);
  async function call(s: Session, op: string, input: unknown = {}) {
    return gateway.call(op, s, env(s), input);
  }
  function event(s: Session, type: string, data: unknown) {
    store.event(type, data, s.projectId, s.id);
  }
  async function updateEnvironment(
    s: Session,
    op: string,
    input: unknown = {},
  ) {
    const current = env(s);
    if (op === "prepare")
      store.transaction(() => {
        store.put("environments", {
          ...current,
          status: "preparing",
          error: undefined,
        });
        event(s, "environment.preparing", { id: s.id });
      });
    try {
      const value = await call(s, op, input);
      store.transaction(() => {
        store.put("environments", {
          ...env(s),
          ...value,
          id: s.id,
          sessionId: s.id,
          projectId: s.projectId,
          lastUsedAt: now(),
          error: undefined,
        });
        event(s, "environment.updated", { id: s.id, status: value.status });
      });
      return env(s);
    } catch (e) {
      store.transaction(() => {
        store.put("environments", {
          ...env(s),
          status: "failed",
          error: redact(String(e)),
        });
        event(s, "environment.failed", { id: s.id });
      });
      throw e;
    }
  }
  app.get("/api/state", (c) => {
    const o = owner(c);
    let worker: any = store.get("meta", "worker:status")
      ? JSON.parse(store.require("meta", "worker:status").value)
      : { status: "offline" };
    if (worker.seenAt && Date.now() - Date.parse(worker.seenAt) > 45_000)
      worker = { ...worker, status: "offline" };
    const failed = store
      .list("executions", { status: "failed", limit: 500 })
      .filter((e) => store.get("projects", e.projectId)?.ownerId === o);
    const succeeded = store.list("executions", {
      status: "succeeded",
      limit: 500,
    });
    const authNotices = [
      ...new Set(
        failed
          .filter(
            (e) =>
              /authenticat|unauthoriz|expired.*token|refresh.*token/i.test(
                e.error || "",
              ) &&
              !succeeded.some(
                (ok) => ok.harness === e.harness && ok.updatedAt > e.updatedAt,
              ),
          )
          .map((e) => e.harness),
      ),
    ].map((provider) => ({
      provider,
      message: `${provider} subscription access needs attention. Sign in again, then retry affected sessions.`,
    }));
    return c.json({
      projects: store.list("projects", {
        ownerId: o,
        archived: false,
        limit: 100,
      }),
      sessions: store.list("sessions", {
        ownerId: o,
        archived: false,
        projectArchived: false,
        limit: 100,
      }),
      cursor: store.cursor(),
      settings: store.require("settings", "settings"),
      harnesses: store.list("harnesses"),
      quotas: store.list("quotas"),
      github: github?.status() ?? { status: "disconnected" },
      worker,
      authNotices,
      hostUpdate: store.get("meta", "host:update")
        ? JSON.parse(store.require("meta", "host:update").value)
        : undefined,
    });
  });
  app.get("/api/projects", (c) =>
    c.json(
      store.list("projects", {
        ownerId: owner(c),
        limit: page(c).limit,
        offset: page(c).offset,
      }),
    ),
  );
  app.get("/api/projects/archived", (c) =>
    c.json(
      store.list("projects", { ownerId: owner(c), archived: true, ...page(c) }),
    ),
  );
  app.post("/api/projects/:id/archive", (c) =>
    c.json(domain.archiveProject(c.req.param("id"), owner(c), true)),
  );
  app.delete("/api/projects/:id/archive", (c) =>
    c.json(domain.archiveProject(c.req.param("id"), owner(c), false)),
  );
  app.post("/api/projects", async (c) => {
    const b = z
      .object({ name: z.string().trim().min(1).max(100) })
      .parse(await c.req.json());
    return c.json(domain.createProject(owner(c), b.name), 201);
  });
  app.patch("/api/projects/:id", async (c) => {
    const p = domain.project(c.req.param("id"), owner(c)),
      b = projectPatch.parse(await c.req.json());
    return c.json(
      store.transaction(() => {
        if (b.documents) {
          ensure(
            new Set(b.documents.map((d) => d.id)).size === b.documents.length,
            "Document identifiers must be unique",
          );
          b.documents = b.documents.map((d) => {
            const previous = p.documents.find((x) => x.id === d.id);
            const changed =
              !previous ||
              previous.content !== d.content ||
              previous.name !== d.name;
            const version = changed
              ? (previous?.version ?? 0) + 1
              : previous!.version;
            if (changed)
              store.put("documentRevisions", {
                ...entity(),
                projectId: p.id,
                documentId: d.id,
                name: d.name,
                content: d.content,
                version,
              });
            return { ...d, version };
          });
        }
        const value = store.put("projects", {
          ...p,
          ...b,
          data: b.data ? { ...p.data, ...b.data } : p.data,
          lastInteractionAt: now(),
        });
        store.event("project.updated", { id: p.id }, p.id);
        return value;
      }),
    );
  });
  app.get("/api/projects/:id/documents/:document/revisions", (c) => {
    domain.project(c.req.param("id"), owner(c));
    return c.json(
      store.list("documentRevisions", {
        projectId: c.req.param("id"),
        documentId: c.req.param("document"),
        ...page(c),
      }),
    );
  });
  app.get("/api/projects/:id/diagnostics", (c) =>
    c.json(domain.diagnostics(c.req.param("id"), owner(c))),
  );
  app.get("/api/projects/:id/sessions", (c) => {
    domain.project(c.req.param("id"), owner(c));
    return c.json(
      store.list("sessions", {
        projectId: c.req.param("id"),
        ownerId: owner(c),
        ...page(c),
      }),
    );
  });
  app.get("/api/sessions/archived", (c) =>
    c.json(
      store.list("sessions", {
        ownerId: owner(c),
        archived: true,
        projectArchived: false,
        ...page(c),
      }),
    ),
  );
  app.post("/api/sessions", async (c) => {
    const b = z
      .object({
        projectId: idSchema,
        repositoryId: idSchema.optional(),
        prompt: z.string().trim().min(1).max(100_000),
        model: modelSchema.optional(),
        readOnly: z.boolean().optional(),
        mode: z.enum(["plan", "build"]).optional(),
        requestId: z.string().min(1).max(100),
      })
      .parse(await c.req.json());
    return c.json(domain.createSession(owner(c), b), 201);
  });
  app.get("/api/sessions/:id", (c) =>
    c.json(domain.view(c.req.param("id"), owner(c))),
  );
  // Entries arrive in order; `after` is the number of entries the reader already holds.
  app.get("/api/sessions/:id/executions/:execution/activity", (c) => {
    const s = domain.session(c.req.param("id"), owner(c));
    const e = store.get("executions", c.req.param("execution"));
    ensure(e && e.sessionId === s.id, "Execution not found", 404);
    return c.json(
      store.list("activity", {
        sessionId: s.id,
        executionId: e.id,
        offset: Math.max(0, Number(c.req.query("after")) || 0),
        limit: 500,
      }),
    );
  });
  app.patch("/api/sessions/:id", async (c) => {
    const s = session(c),
      b = z
        .object({
          title: z.string().trim().min(1).max(100).optional(),
          model: modelSchema.optional(),
          readOnly: z.boolean().optional(),
          contextDocumentIds: z.array(idSchema).max(100).optional(),
        })
        .parse(await c.req.json());
    ensure(
      !s.activeExecutionId && s.writer !== "delivery",
      "Interrupt the current turn before changing session permissions or model",
      409,
    );
    if (b.contextDocumentIds) {
      const p = domain.project(s.projectId, owner(c));
      ensure(
        b.contextDocumentIds.every((id) =>
          p.documents.some((d) => d.id === id),
        ),
        "Document does not belong to this project",
      );
    }
    return c.json(
      store.transaction(() => {
        const value = store.put("sessions", {
          ...s,
          ...b,
          // The owner's name is final; a title still being generated is dropped.
          ...(b.title && { titlePending: undefined }),
          lastInteractionAt: now(),
        });
        event(s, "session.updated", { id: s.id });
        return value;
      }),
    );
  });
  app.get("/api/sessions/:id/messages", (c) => {
    const s = session(c);
    return c.json(store.list("messages", { sessionId: s.id, ...page(c) }));
  });
  app.post("/api/sessions/:id/messages", async (c) => {
    const s = session(c),
      b = z
        .object({
          content: z.string().trim().min(1).max(100_000),
          attachments: z.array(idSchema).max(10).default([]),
          requestId: z.string().min(1).max(100),
          intent: z
            .enum([
              "discuss",
              "edit",
              "review",
              "review_fix",
              "deliver",
              "merge",
            ])
            .optional(),
          mode: z.enum(["plan", "build"]).optional(),
        })
        .parse(await c.req.json());
    return c.json(domain.message(s.id, owner(c), b), 201);
  });
  app.post("/api/sessions/:id/archive", (c) =>
    c.json(domain.archive(c.req.param("id"), owner(c), true)),
  );
  app.delete("/api/sessions/:id/archive", (c) =>
    c.json(domain.archive(c.req.param("id"), owner(c), false)),
  );
  app.post("/api/sessions/:id/interrupt", (c) =>
    c.json(domain.interrupt(c.req.param("id"), owner(c))),
  );
  app.post("/api/sessions/:id/resume", (c) =>
    c.json(domain.resume(c.req.param("id"), owner(c))),
  );
  app.get("/api/sessions/:id/diagnostics", (c) => {
    const s = session(c);
    const d = domain.diagnostics(s.projectId, owner(c));
    return c.json({
      ...d,
      sessions: d.sessions.filter((x) => x.id === s.id),
      environments: d.environments.filter((x) => x.id === s.id),
      executions: d.executions.filter((x) => x.sessionId === s.id),
      evidence: d.evidence.filter((x) => x.sessionId === s.id),
    });
  });
  app.patch("/api/sessions/:id/environment", async (c) => {
    const s = session(c);
    ensure(
      !s.activeExecutionId && s.writer !== "delivery" && s.writer !== "handoff",
      "Stop active work before changing environment configuration",
      409,
    );
    const b = z
      .object({
        definition: definitionSchema,
        saveProject: z.boolean().optional(),
      })
      .parse(await c.req.json());
    const r = await call(s, "configure", { definition: b.definition });
    return c.json(
      store.transaction(() => {
        const value = store.put("environments", {
          ...env(s),
          ...r,
          definition: b.definition,
        });
        if (b.saveProject) {
          const p = domain.project(s.projectId, owner(c));
          store.put("projects", { ...p, definition: b.definition });
        }
        domain.invalidate(s);
        event(s, "environment.configured", { id: s.id });
        return value;
      }),
    );
  });
  app.get("/api/sessions/:id/environment", (c) => c.json(env(session(c))));
  app.post("/api/sessions/:id/environment/refresh", async (c) => {
    const s = session(c);
    ensure(
      !s.activeExecutionId && (!s.writer || s.writer === "owner"),
      "Stop active work before rebuilding preview",
      409,
    );
    const value = await call(s, "refresh", { force: true });
    return c.json(
      store.transaction(() => {
        const updated = store.put("environments", {
          ...env(s),
          ...value,
          lastUsedAt: now(),
        });
        event(s, "environment.preview.updated", { id: s.id });
        return updated;
      }),
    );
  });
  app.post("/api/sessions/:id/environment/:action", async (c) => {
    const s = session(c),
      action = z
        .enum(["prepare", "sleep", "reset-data"])
        .parse(c.req.param("action"));
    if (action === "prepare")
      ensure(
        !s.activeExecutionId && s.writer !== "agent" && s.writer !== "delivery",
        "Stop active work before preparing the environment",
        409,
      );
    else
      ensure(
        !s.activeExecutionId && !s.writer,
        "Pause active work and release manual control first",
        409,
      );
    return c.json(
      await updateEnvironment(
        s,
        action,
        action === "prepare"
          ? { project: domain.project(s.projectId, owner(c)) }
          : {},
      ),
    );
  });
  // Project data is the owner's: agents have no tool to save or reset it.
  app.post("/api/sessions/:id/data/save-default", async (c) => {
    const s = session(c);
    const saved = savedData.parse(await call(s, "save-data"));
    return c.json(
      store.transaction(() => {
        const p = domain.project(s.projectId, owner(c));
        const value = store.put("projects", {
          ...p,
          data: { ...p.data, ...saved },
        });
        store.event("project.updated", { id: p.id }, p.id);
        return value;
      }),
    );
  });
  app.post("/api/sessions/:id/data/reset", async (c) => {
    const s = session(c);
    ensure(
      !s.activeExecutionId && !s.writer,
      "Pause active work and release manual control first",
      409,
    );
    await updateEnvironment(s, "reset-data");
    return c.json(
      await updateEnvironment(s, "prepare", {
        project: domain.project(s.projectId, owner(c)),
      }),
    );
  });
  // A session's checkout exists only once its environment was first prepared.
  const prepared = (s: Session) => {
    const e = env(s);
    ensure(
      e.status !== "new" && !(e.status === "preparing" && !e.revision),
      e.status === "new"
        ? "This session is not prepared yet. Its files appear once its first turn starts."
        : "Files appear once the environment is prepared.",
      409,
    );
    return s;
  };
  app.get("/api/sessions/:id/files", async (c) =>
    c.json(
      await call(prepared(session(c)), "files", {
        includeIgnored: c.req.query("includeIgnored") === "true",
      }),
    ),
  );
  app.get("/api/sessions/:id/file", async (c) =>
    c.json(
      await call(prepared(session(c)), "read", {
        path: z.string().min(1).max(1000).parse(c.req.query("path")),
      }),
    ),
  );
  app.put("/api/sessions/:id/file", async (c) => {
    const s = session(c);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before editing",
      409,
    );
    const b = z
      .object({
        path: z.string().min(1).max(1000),
        content: z.string().max(1_000_000),
        version: z.string().max(100),
      })
      .parse(await c.req.json());
    const r = await call(s, "write", b);
    store.transaction(() => {
      if (r.version !== b.version) domain.invalidate(s);
      event(s, "files.changed", { path: b.path });
    });
    if (env(s).definition.refresh && r.version !== b.version) {
      const value = await call(s, "refresh");
      store.transaction(() => {
        store.put("environments", { ...env(s), ...value });
        event(s, "environment.preview.updated", { id: s.id });
      });
    }
    return c.json(r);
  });
  app.post("/api/sessions/:id/control", async (c) => {
    let s = session(c);
    ensure(
      !s.readOnly,
      "Disable the read-only lock before taking manual control",
      409,
    );
    if (s.writer === "owner") return c.json(s);
    domain.interrupt(s.id, owner(c), true);
    await call(s, "interrupt");
    s = store.require("sessions", s.id);
    ensure(
      !s.activeExecutionId,
      "Agent is stopping; retry manual control once it pauses",
      409,
    );
    const checkpoint = await call(s, "checkpoint", {
      label: "Before manual editing",
    });
    return c.json(
      store.transaction(() => {
        domain.checkpoint(s, checkpoint);
        if (checkpoint.revision !== env(s).revision) domain.invalidate(s);
        store.put("environments", { ...env(s), revision: checkpoint.revision });
        s = store.put("sessions", { ...s, writer: "owner", status: "paused" });
        event(s, "control.granted", { id: s.id });
        return s;
      }),
    );
  });
  app.delete("/api/sessions/:id/control", async (c) => {
    const s = session(c);
    ensure(
      s.writer === "owner" || s.writer === "handoff",
      "Manual control is not held",
      409,
    );
    await call(s, "terminal-close");
    const priorRevision = env(s).revision;
    const checkpoint = await call(s, "checkpoint", {
      label: "After manual editing",
    });
    if (env(s).status === "ready" && env(s).definition.refresh)
      try {
        const value = await call(s, "refresh");
        store.transaction(() => {
          store.put("environments", { ...env(s), ...value });
          event(s, "environment.preview.updated", { id: s.id });
        });
      } catch (e) {
        // Conflicts and busy sessions still stop the release. A failed
        // rebuild must not trap the session in manual control: the
        // environment reports it, so the next turn can repair it.
        if (e instanceof DomainError && e.status === 409) throw e;
        store.transaction(() => {
          store.put("environments", {
            ...env(s),
            status: "failed",
            error: redact(String(e)),
          });
          event(s, "environment.failed", { id: s.id });
        });
      }
    return c.json(
      store.transaction(() => {
        domain.checkpoint(s, checkpoint);
        if (checkpoint.revision !== priorRevision) domain.invalidate(s);
        store.put("environments", { ...env(s), revision: checkpoint.revision });
        return domain.releaseControl(s.id, owner(c));
      }),
    );
  });
  app.post("/api/sessions/:id/commands", async (c) => {
    const s = session(c);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before running commands",
      409,
    );
    const b = z
      .object({ command: z.string().min(1).max(20_000) })
      .parse(await c.req.json());
    const r = await call(s, "command", { script: b.command });
    domain.artifact(s, {
      kind: "test",
      name: b.command.slice(0, 100),
      content: r.output,
      mime: "text/plain",
    });
    domain.invalidate(s);
    return c.json(r);
  });
  app.get("/api/sessions/:id/diff", async (c) =>
    c.json(await call(session(c), "diff")),
  );
  app.get("/api/sessions/:id/logs", async (c) =>
    c.json(await call(session(c), "logs")),
  );
  app.post("/api/sessions/:id/checkpoints", async (c) => {
    const s = session(c);
    ensure(
      !s.activeExecutionId && s.writer !== "delivery",
      "Wait for the active writer to stop",
      409,
    );
    const b = z
        .object({ label: z.string().min(1).max(100) })
        .parse(await c.req.json()),
      r = await call(s, "checkpoint", b);
    return c.json(domain.checkpoint(s, r));
  });
  app.post("/api/sessions/:id/checkpoints/:checkpoint/restore", async (c) => {
    const s = session(c);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before restoring code",
      409,
    );
    const cp = store.get("checkpoints", c.req.param("checkpoint"));
    ensure(cp?.sessionId === s.id, "Checkpoint not found", 404);
    await call(s, "checkpoint", { label: "Before restoring code" });
    const r = await call(s, "restore", { revision: cp.revision });
    store.transaction(() => {
      store.put("environments", { ...env(s), revision: r.revision });
      domain.invalidate(s);
      event(s, "checkpoint.restored", { id: cp.id });
    });
    return c.json({ ok: true });
  });
  app.get("/api/sessions/:id/artifacts", (c) => {
    const s = session(c);
    return c.json(store.list("artifacts", { sessionId: s.id, ...page(c) }));
  });
  app.post("/api/sessions/:id/attachments", async (c) => {
    const s = session(c);
    const b = z
      .object({
        name: z.string().min(1).max(200),
        mime: z
          .string()
          .regex(
            /^(text\/plain|text\/markdown|application\/pdf|image\/(png|jpeg|webp))$/,
          ),
        content: z.string().max(6_000_000),
      })
      .parse(await c.req.json());
    return c.json(domain.artifact(s, { ...b, kind: "attachment" }), 201);
  });
  app.get("/api/artifacts/:id", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    domain.session(a.sessionId, owner(c));
    return c.json(a);
  });
  app.post("/api/sessions/:id/delivery", (c) =>
    c.json(domain.requestDelivery(c.req.param("id"), owner(c)), 201),
  );
  app.post("/api/sessions/:id/merge", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(100) })
      .parse(await c.req.json());
    return c.json(
      domain.requestMerge(c.req.param("id"), owner(c), b.requestId),
      201,
    );
  });
  app.post("/api/sessions/:id/delivery/description", async (c) => {
    const s = session(c);
    const b = z
      .object({
        summary: z.string().trim().min(1).max(12000),
        validation: z.array(z.string().max(5000)).max(30).optional(),
        requestId: z.string().min(1).max(200),
      })
      .parse(await c.req.json());
    return c.json(
      store.dedupe(`delivery-description:${s.id}`, b.requestId, () => {
        const d = store
          .list("deliveries", { sessionId: s.id, limit: 500 })
          .at(-1);
        ensure(
          d?.prNumber &&
            d.requestedBy === s.ownerId &&
            ["draft", "checks", "owner_review", "blocked"].includes(d.status),
          "No requested open PR",
          409,
        );
        const review = store
          .recent("artifacts", s.id, 500)
          .find(
            (a) =>
              a.kind === "review" &&
              a.revision === d.revision &&
              a.executionId === d.reviewExecutionId,
          );
        let evidence: string[] | undefined = d.validation;
        try {
          const verdict = JSON.parse(review?.content || "{}");
          evidence ??=
            verdict.validation ??
            verdict.notes?.filter((note: string) =>
              /^(checks|validation|tests)\b/i.test(note),
            );
        } catch {}
        const value = store.put("deliveries", {
          ...d,
          summary: redact(b.summary),
          validation: (b.validation ?? evidence)?.map(redact),
          descriptionUpdateRequested: true,
          descriptionError: undefined,
        });
        event(s, "delivery.updated", value);
        return value;
      }),
    );
  });
  app.post("/api/sessions/:id/review-fix", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    return c.json(
      domain.requestReviewFix(c.req.param("id"), owner(c), b.requestId),
      201,
    );
  });
  app.post("/api/sessions/:id/delivery/review", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    return c.json(
      domain.retryDeliveryReview(c.req.param("id"), owner(c), b.requestId),
    );
  });
  app.post("/api/sessions/:id/preview", async (c) => {
    const s = session(c);
    ensure(config.previewOrigin, "Configure a separate preview origin");
    const port = z
      .number()
      .int()
      .parse((await c.req.json()).port);
    const e = env(s);
    ensure(
      e.status === "ready" &&
        (!e.preview || e.preview.status === "ready") &&
        e.services.some((x) => x.port === port),
      "Preview service is unavailable",
      409,
    );
    // One visit: the address sits in the page, but only the cookie it
    // becomes, confined to the workspace's own pages, keeps the preview open.
    const token = previewGrant(store, s.id, port, "owner", 600_000, true);
    const url = previewHost(config, s.id, port);
    url.pathname = "/__auth";
    url.searchParams.set("token", token);
    store.put("environments", { ...e, lastUsedAt: now() });
    return c.json({ url: url.toString() });
  });
  // Every owner visit to a session's own address passes through here: the
  // door sends a browser without access, and Open in tab links here, so the
  // owner never handles a sign-in link.
  app.get("/api/sessions/:id/preview/open", (c) => {
    const s = session(c);
    const port = z.coerce.number().int().parse(c.req.query("port"));
    const e = env(s);
    const service = e.services.find((x) => x.port === port);
    ensure(
      e.status === "ready" && service && (service.url || config.previewOrigin),
      "This preview is not running. Start the session's environment first.",
      409,
    );
    store.put("environments", { ...e, lastUsedAt: now() });
    const token = () => previewGrant(store, s.id, port, "owner", 120_000, true);
    // Without a local address (a remote engine), the tab uses the gateway.
    if (!service.url) {
      const gateway = previewHost(config, s.id, port);
      gateway.pathname = "/__auth";
      gateway.searchParams.set("token", token());
      return c.redirect(gateway.href);
    }
    const home = new URL(service.url);
    const to = new URL(c.req.query("to") || home.href);
    ensure(
      to.protocol === home.protocol &&
        to.port === home.port &&
        (to.hostname === home.hostname ||
          to.hostname.endsWith(`.${home.hostname}`)),
      "That address is not this session's preview",
    );
    // A runtime started before the door still holds its address until the
    // session next wakes, and serves it directly.
    if (!doorOpen(Number(home.port))) return c.redirect(to.href);
    return c.redirect(
      `${to.origin}/__auth?token=${token()}&to=${encodeURIComponent(to.pathname + to.search)}`,
    );
  });
  // A link anyone can open for a week to view the preview, without the
  // owner's identity.
  app.post("/api/sessions/:id/preview/share", async (c) => {
    const s = session(c);
    const port = z
      .number()
      .int()
      .parse((await c.req.json()).port);
    const e = env(s);
    const service = e.services.find((x) => x.port === port);
    ensure(
      e.status === "ready" && service && (service.url || config.previewOrigin),
      "This preview cannot be shared",
      409,
    );
    const token = previewGrant(store, s.id, port, "visitor", shareLifetime);
    const url = service.url
      ? new URL(service.url)
      : previewHost(config, s.id, port);
    url.pathname = "/__auth";
    url.searchParams.set("token", token);
    return c.json({
      url: url.toString(),
      expiresAt: new Date(Date.now() + shareLifetime).toISOString(),
    });
  });
  app.patch("/api/settings", async (c) => {
    const b = z
      .object({
        providers: z.object({ codex: modelSchema, claude: modelSchema }),
        review: modelSchema,
        defaultProvider: z.enum(["codex", "claude"]).optional(),
        capacity: z.number().int().min(1).max(16),
      })
      .parse(await c.req.json());
    ensure(
      b.providers.codex.harness === "codex" &&
        b.providers.claude.harness === "claude",
      "Provider models must match their provider",
    );
    return c.json(
      store.transaction(() => {
        const value = store.put("settings", {
          ...store.require("settings", "settings"),
          ...b,
        });
        store.event("settings.updated", { id: "settings" });
        return value;
      }),
    );
  });
  app.post("/api/github/connect", (c) => {
    ensure(github, "GitHub connection is unavailable", 503);
    return c.json(github.connect());
  });
  app.delete("/api/github/connect", async (c) => {
    ensure(github, "GitHub connection is unavailable", 503);
    await github.disconnect();
    return c.json({ ok: true });
  });
  app.get("/api/events", (c) => {
    const after = Number(
      c.req.header("Last-Event-ID") || c.req.query("after") || 0,
    );
    ensure(Number.isSafeInteger(after) && after >= 0, "Invalid event cursor");
    const sid = c.req.query("sessionId");
    if (sid) domain.session(sid, owner(c));
    return streamSSE(c, async (stream) => {
      let cursor = after,
        closed = false,
        // Set by every commit, so events committed while a batch is being written are never slept through.
        pending = false;
      const wake = new Set<() => void>();
      const notify = () => {
        pending = true;
        for (const w of wake) w();
        wake.clear();
      };
      store.listeners.add(notify);
      stream.onAbort(() => {
        closed = true;
        notify();
      });
      try {
        while (!closed) {
          pending = false;
          const rows = store.events(cursor, 100, sid);
          for (const e of rows) {
            cursor = e.cursor;
            if (e.projectId) {
              const p = store.get("projects", e.projectId);
              if (p?.ownerId !== owner(c)) continue;
            }
            await stream.writeSSE({
              id: String(e.cursor),
              event: "update",
              data: JSON.stringify(e),
            });
          }
          if (rows.length === 100 || pending) continue;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              wake.delete(done);
              resolve();
            }, 15_000);
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            wake.add(done);
          });
          if (!closed) await stream.write(": heartbeat\n\n");
        }
      } finally {
        store.listeners.delete(notify);
      }
    });
  });
  // Trusted worker operations. Lease and session boundaries remain enforced here.
  app.post("/api/worker/claim", (c) => c.json(domain.claim()));
  app.post("/api/worker/titles", (c) => c.json(domain.pendingTitles()));
  app.post("/api/worker/sessions/:id/title", async (c) => {
    const b = z
      .object({ title: z.string().trim().min(1).max(100).optional() })
      .parse(await c.req.json());
    domain.generatedTitle(c.req.param("id"), b.title);
    return c.json({ ok: true });
  });
  app.post("/api/worker/status", async (c) => {
    const b = z
      .object({
        id: z.string().max(100),
        // A draining worker finishes running turns and starts nothing new
        // before the launcher replaces it with changed code.
        status: z.enum(["ready", "draining", "stopping"]),
        error: z.string().max(2000).optional(),
        // Engine storage figures the worker measures for diagnostics.
        storage: z
          .unknown()
          .refine((v) => JSON.stringify(v ?? null).length <= 20_000)
          .optional(),
      })
      .parse(await c.req.json());
    store.put("meta", {
      ...entity("worker:status"),
      value: JSON.stringify({ ...b, seenAt: now() }),
    });
    store.transaction(() => {
      domain.recover();
      store.event("worker.status", { status: b.status });
    });
    return c.json({ ok: true });
  });
  app.post("/api/worker/executions/:id/heartbeat", async (c) => {
    const b = z
      .object({
        leaseToken: z.string(),
        progress: z.string().max(2000).optional(),
        reply: z.string().max(200_000).optional(),
        activity: z
          .array(
            z.object({
              kind: z.enum([
                "thinking",
                "message",
                "tool",
                "output",
                "error",
                "event",
              ]),
              title: z.string().max(500),
              detail: z.string().max(50_000).optional(),
            }),
          )
          .max(50)
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(
      domain.heartbeat(
        c.req.param("id"),
        b.leaseToken,
        b.progress,
        b.reply,
        b.activity,
      ),
    );
  });
  app.post("/api/worker/executions/:id/complete", async (c) => {
    const b = z
      .object({
        leaseToken: z.string(),
        status: z.enum(["succeeded", "failed", "paused"]),
        output: z.string().max(200_000),
        sessionId: z.string().optional(),
        actualModel: z.string().max(200).optional(),
        error: z.string().max(5000).optional(),
        retryAt: z.string().optional(),
        revision: z
          .string()
          .regex(/^[a-f0-9]{40,64}$/)
          .optional(),
        review: z
          .object({
            passed: z.boolean(),
            findings: z.array(z.string().min(1).max(5000)).max(100),
            notes: z.array(z.string().max(5000)).max(100).optional(),
            summary: z.string().min(1).max(12000).optional(),
            validation: z.array(z.string().max(5000)).max(30).optional(),
          })
          .optional(),
        question: z.boolean().optional(),
        mainRevision: z
          .string()
          .regex(/^[a-f0-9]{40,64}$/)
          .optional(),
        conflictPaths: z.array(z.string().max(1000)).max(1000).optional(),
        reusedReviewId: idSchema.optional(),
      })
      .parse(await c.req.json());
    return c.json(domain.complete(c.req.param("id"), b.leaseToken, b));
  });
  app.post("/api/worker/executions/:id/context", async (c) => {
    const b = z.object({ leaseToken: z.string() }).parse(await c.req.json());
    const e = domain.leased(c.req.param("id"), b.leaseToken);
    const s = store.require("sessions", e.sessionId);
    return c.json({
      diagnostics: domain.sessionDiagnostics(s.id, s.ownerId),
      session: s,
      environment: env(s),
      delivery: e.deliveryId
        ? store.require("deliveries", e.deliveryId)
        : undefined,
    });
  });
  app.post("/api/worker/executions/:id/evidence", async (c) => {
    const b = z
      .object({
        leaseToken: z.string(),
        checkpoint: z
          .object({ revision: z.string(), label: z.string() })
          .optional(),
        artifact: z
          .object({
            kind: z.enum([
              "plan",
              "document",
              "diff",
              "test",
              "review",
              "log",
              "screenshot",
              "summary",
            ]),
            name: z.string().max(200),
            content: z.string().max(6_000_000),
            mime: z.string().max(100),
            revision: z.string().optional(),
          })
          .optional(),
        environment: z
          .object({
            status: z.enum(["new", "preparing", "ready", "sleeping", "failed"]),
            definition: definitionSchema.optional(),
            baseRevision: z.string().optional(),
            revision: z.string().optional(),
            services: z.array(
              z.object({
                port: z.number(),
                target: z
                  .string()
                  .refine((target) => previewTarget(target, config)),
                url: z
                  .string()
                  .regex(/^http:\/\/s-[a-z0-9-]+\.localhost:\d+$/)
                  .optional(),
              }),
            ),
            error: z.string().max(5000).optional(),
            generation: z.number().optional(),
            previewRevision: z.string().optional(),
            preview: previewStateSchema.optional(),
            startup: startupTimingSchema.optional(),
          })
          .optional(),
        integration: z
          .object({
            mainRevision: z.string().regex(/^[a-f0-9]{40,64}$/),
            conflictPaths: z.array(z.string().max(1000)).max(1000),
          })
          .optional(),
      })
      .parse(await c.req.json());
    const e = domain.leased(c.req.param("id"), b.leaseToken),
      s = store.require("sessions", e.sessionId);
    return c.json(
      store.transaction(() => {
        if (b.integration) {
          const d = e.deliveryId && store.get("deliveries", e.deliveryId);
          ensure(
            e.kind === "integration" && d && d.mode === "merge_main",
            "Execution does not integrate main",
            409,
          );
          const value = store.put("deliveries", { ...d, ...b.integration });
          event(s, "delivery.updated", value);
        }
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
          store.put("executions", { ...e, checkpointId: cp.id });
        }
        if (b.artifact)
          domain.artifact(s, { ...b.artifact, executionId: e.id });
        return { ok: true };
      }),
    );
  });
  // An agent's environment definition reaches the project only after the worker
  // has prepared it successfully in the session, and only from a writable turn.
  app.post("/api/worker/executions/:id/project-definition", async (c) => {
    const b = z
      .object({ leaseToken: z.string(), definition: definitionSchema })
      .parse(await c.req.json());
    const e = domain.leased(c.req.param("id"), b.leaseToken),
      s = store.require("sessions", e.sessionId);
    ensure(
      e.editable && !s.readOnly && s.writer === "agent",
      "This execution does not hold a writable session capability",
      409,
    );
    return c.json(
      store.transaction(() => {
        const p = store.require("projects", s.projectId);
        const value = store.put("projects", { ...p, definition: b.definition });
        store.event("project.updated", { id: p.id }, p.id);
        return value.definition;
      }),
    );
  });
  // A merged session's data replaces the default only while the owner opts in.
  app.post("/api/worker/projects/:id/data", async (c) => {
    const saved = savedData.parse(await c.req.json());
    return c.json(
      store.transaction(() => {
        const p = store.require("projects", c.req.param("id"));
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
  });
  app.post("/api/worker/github/token", async (c) =>
    c.json({ token: await github?.token() }),
  );
  app.post("/api/worker/harnesses", async (c) => {
    const rows = z
      .array(
        z.object({
          harness: z.enum(["codex", "claude"]),
          version: z.string(),
          checkedAt: z.string(),
          models: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              efforts: z.array(
                z.enum(["low", "medium", "high", "xhigh", "max"]),
              ),
            }),
          ),
        }),
      )
      .parse(await c.req.json());
    store.transaction(() => {
      for (const row of rows)
        store.put("harnesses", { ...entity(row.harness), ...row });
      store.event("harnesses.updated", {});
      domain.applyCatalogDefaults();
      store.event("settings.updated", { id: "settings" });
    });
    return c.json({ ok: true });
  });
  app.post("/api/worker/quotas", async (c) => {
    const report = quotaReportSchema.parse(await c.req.json());
    return c.json(
      store.transaction(() => {
        const previous = store.get("quotas", report.provider);
        const value = store.put("quotas", {
          ...(previous || entity(report.provider)),
          ...report,
          buckets: report.error && previous ? previous.buckets : report.buckets,
          checkedAt: report.error ? previous?.checkedAt : report.checkedAt,
          error: report.error
            ? "Quota refresh failed. Last reported values may be out of date."
            : undefined,
        });
        store.event("quota.updated", { provider: report.provider });
        return value;
      }),
    );
  });
  app.post("/api/worker/session/:id", (c) => {
    const s = store.require("sessions", c.req.param("id"));
    return c.json({
      session: s,
      environment: env(s),
      project: store.require("projects", s.projectId),
    });
  });
  app.post("/api/worker/environments", (c) =>
    c.json(
      store.list("environments", { limit: 500 }).map((e) => {
        const p = store.require("projects", e.projectId);
        return {
          environment: e,
          session: store.require("sessions", e.sessionId),
          project: {
            archived: !!p.archivedAt,
            allowContainerEngine: !!p.allowContainerEngine,
          },
        };
      }),
    ),
  );
  // Background readiness may outlive a turn; it can update only its own current start.
  app.post("/api/worker/environments/:id/preview", async (c) => {
    const s = store.require("sessions", c.req.param("id"));
    const b = z
      .object({
        generation: z.number().int(),
        preview: previewStateSchema,
        startup: startupTimingSchema.optional(),
      })
      .parse(await c.req.json());
    return c.json(
      store.transaction(() => {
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
      }),
    );
  });
  app.post("/api/worker/environments/:id/sleep", async (c) => {
    const s = store.require("sessions", c.req.param("id"));
    ensure(!s.writer && !s.activeExecutionId, "Environment is busy", 409);
    const b = await c.req.json();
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
    return c.json({ ok: true });
  });
  app.post("/api/worker/deliveries", (c) => {
    const connection = github?.status();
    return c.json(
      store
        .list("deliveries", { limit: 500 })
        .filter(
          (d) =>
            ["ready", "draft", "checks", "owner_review"].includes(d.status) ||
            d.descriptionUpdateRequested === true,
        )
        .map((d) => ({
          delivery: d,
          session: store.require("sessions", d.sessionId),
          project: store.require("projects", d.projectId),
          environment: store.require("environments", d.sessionId),
          ownerLogin:
            connection?.status === "connected" ? connection.login : undefined,
        })),
    );
  });
  app.post("/api/worker/deliveries/:id/feedback", async (c) => {
    const b = z
      .object({
        content: z.string().max(30_000),
        at: z.string().optional(),
        checks: z
          .array(
            z.object({
              name: z.string(),
              status: z.string(),
              conclusion: z.string().optional(),
            }),
          )
          .optional(),
      })
      .parse(await c.req.json());
    return c.json(domain.deliveryFeedback(c.req.param("id"), b));
  });
  app.post("/api/worker/deliveries/:id/claim", (c) => {
    const d = store.require("deliveries", c.req.param("id")),
      s = store.require("sessions", d.sessionId);
    ensure(
      d.status === "ready" &&
        d.reviewedRevision &&
        d.requestedBy === s.ownerId &&
        !s.readOnly &&
        (d.mode !== "merge_main" || d.mainRevision) &&
        (d.mode !== "merge_main" ||
          !store.list("executions", {
            sessionId: s.id,
            status: "queued",
            limit: 1,
          }).length) &&
        !s.writer &&
        !s.activeExecutionId,
      "Delivery is not ready",
      409,
    );
    return c.json(
      store.transaction(() => {
        store.put("sessions", { ...s, writer: "delivery" });
        store.put("meta", {
          ...entity(`delivery-lease:${d.id}`),
          value: JSON.stringify({ expires: Date.now() + deliveryLease }),
        });
        event(s, "delivery.publishing", { id: d.id });
        return {
          delivery: d,
          session: { ...s, writer: "delivery" },
          project: store.require("projects", d.projectId),
          environment: env(s),
        };
      }),
    );
  });
  // Publication renews its lease while it pushes and calls GitHub, so recovery only reclaims a stopped worker.
  app.post("/api/worker/deliveries/:id/heartbeat", (c) =>
    c.json(
      store.transaction(() => {
        const d = store.require("deliveries", c.req.param("id")),
          s = store.require("sessions", d.sessionId),
          lease = store.get("meta", `delivery-lease:${d.id}`);
        ensure(
          lease && d.status === "ready" && s.writer === "delivery",
          "Delivery no longer holds the session writer",
          409,
        );
        store.put("meta", {
          ...lease,
          value: JSON.stringify({ expires: Date.now() + deliveryLease }),
        });
        return { ok: true };
      }),
    ),
  );
  app.post("/api/worker/deliveries/:id", async (c) => {
    const d = store.require("deliveries", c.req.param("id")),
      s = store.require("sessions", d.sessionId),
      b = z
        .object({
          status: z
            .enum([
              "integrating",
              "draft",
              "checks",
              "blocked",
              "owner_review",
              "merged",
              "closed",
            ])
            .optional(),
          revision: z.string().optional(),
          mainRevision: z
            .string()
            .regex(/^[a-f0-9]{40,64}$/)
            .optional(),
          commitUrl: z.string().url().optional(),
          prUrl: z.string().url().optional(),
          prNumber: z.number().optional(),
          checks: z
            .array(
              z.object({
                name: z.string(),
                status: z.string(),
                conclusion: z.string().optional(),
              }),
            )
            .optional(),
          error: z.string().max(5000).optional(),
          descriptionUpdateRequested: z.literal(false).optional(),
          descriptionError: z.string().max(5000).optional(),
        })
        .parse(await c.req.json());
    if (
      d.mode === "merge_main" &&
      (b.status === "merged" || b.status === "integrating")
    ) {
      ensure(
        d.status === "ready" &&
          d.requestedBy === s.ownerId &&
          d.reviewedRevision &&
          s.writer === "delivery" &&
          !s.activeExecutionId &&
          !s.readOnly &&
          (b.status !== "merged" || b.revision === d.reviewedRevision),
        "Main delivery revision is no longer approved",
        409,
      );
    }
    ensure(
      b.status !== "integrating" || d.mode === "merge_main",
      "Only a main delivery can reintegrate",
      409,
    );
    if (b.prUrl && !d.prUrl) {
      ensure(
        d.status === "ready" &&
          !!d.reviewedRevision &&
          b.revision === d.reviewedRevision &&
          s.writer === "delivery" &&
          !s.activeExecutionId,
        "Delivery revision is no longer approved",
        409,
      );
    }
    if (!b.status)
      // A PR summary update reports only its own outcome and never changes delivery status or the writer.
      ensure(
        b.descriptionUpdateRequested === false &&
          Object.keys(b).every((k) =>
            ["descriptionUpdateRequested", "descriptionError"].includes(k),
          ),
        "Delivery status is required",
      );
    return c.json(
      store.transaction(() => {
        if (b.status === "integrating") {
          store.remove("meta", `delivery-lease:${d.id}`);
          return domain.reintegrateMain(d.id, b.mainRevision);
        }
        const value = store.put(
          "deliveries",
          b.status
            ? { ...d, ...b }
            : {
                ...d,
                descriptionUpdateRequested: false,
                descriptionError: b.descriptionError,
              },
        );
        if (b.status) {
          if (s.writer === "delivery")
            store.put("sessions", {
              ...s,
              writer: null,
              ...(d.mode === "merge_main" && b.status === "merged"
                ? { status: "idle" as const }
                : {}),
            });
          store.remove("meta", `delivery-lease:${d.id}`);
        }
        event(s, "delivery.updated", value);
        return value;
      }),
    );
  });
  return app;
}
function page(c: any) {
  const n = (name: string, fallback: number, max: number) =>
    z.coerce
      .number()
      .int()
      .min(0)
      .max(max)
      .parse(c.req.query(name) ?? fallback);
  return { limit: n("limit", 100, 500), offset: n("offset", 0, 1_000_000) };
}
