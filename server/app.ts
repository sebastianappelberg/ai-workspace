import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { harnessIds } from "../shared/harnesses.ts";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { setCookie } from "hono/cookie";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { publicQuotaFailure } from "./quotas.ts";
import { Store, entity, now } from "./store.ts";
import {
  Domain,
  DomainError,
  ensure,
  redact,
  redactArtifact,
} from "./domain.ts";
import {
  createActions,
  projectCreateSchema,
  sessionPatch,
  settingsPatch,
} from "./actions.ts";
import { OperationsData } from "./connections/index.ts";
import {
  runnerClaimSchema,
  runnerJobReportSchema,
  runnerRenewSchema,
} from "../contract/runner-protocol.ts";
import { createWorkspace } from "./workspace.ts";
import { createSubSessions } from "./sub-sessions.ts";
import { createApprovals } from "./approvals.ts";
import { createHostNotices } from "./update-fix.ts";
import { effectiveOrigin, may } from "./authority.ts";
import { signals } from "./signals.ts";
import { signalSchema } from "../shared/signals.ts";
import { hostStatus, requestHostUpdate } from "./host-update.ts";
import { proposalMime } from "../shared/workspace.ts";
import {
  authentication,
  renewOwnerSession,
  installationOwner,
  validOwnerOrigin,
  localHostname,
  installAuth,
  secureEqual,
  type AppEnv,
  digest,
  type Config,
} from "./auth.ts";
import { installSetup } from "./setup.ts";
import { createPush, presenceSchema, pushSubscriptionSchema } from "./push.ts";
import type { Gateway } from "./gateway.ts";
import {
  appCalls,
  savedDataSchema,
  type AppCalls,
  type Output,
  type Parsed,
  repositoryRetrySchema,
  turnStateSchema,
} from "./protocol.ts";
import { WorkerGateway } from "./gateway.ts";
import type { GitHubConnection } from "./github.ts";
import { definitionSchema, projectPatch } from "./validation.ts";
import { canonicalJson } from "../contract/approvals.ts";
import {
  modelSchema,
  idSchema,
  binaryArtifact,
  workspaceVia,
  type HarnessLoginState,
  type Session,
} from "../shared/types.ts";
export function previewHost(config: Config, sessionId: string, port: number) {
  const base = new URL(config.previewOrigin!);
  base.hostname = `s-${sessionId}-p-${port}.${base.hostname}`;
  return base;
}
// A local Docker engine also runs on hosted installations. Its loopback
// address is useful only when the browser reaches the workbench locally.
function localPreviewUrl(config: Config, requestUrl: string, url?: string) {
  return localHostname(new URL(config.origin).hostname) &&
    localHostname(new URL(requestUrl).hostname)
    ? url
    : undefined;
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
const shareLifetime = 7 * 86400_000;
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
/** A request's media type, without parameters; they are case-insensitive. */
const mediaType = (header?: string) =>
  (header ?? "").split(";")[0].trim().toLowerCase();
// An attachment's limit as itself, the composer's; the JSON form keeps its
// own, on base64 text.
const attachmentBytes = 4_000_000;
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
  fetcher: typeof fetch = fetch,
  operationsData?: OperationsData,
) {
  const app = new Hono<AppEnv>();
  const domain = new Domain(store);
  // An attachment sent as itself has its own, smaller limit, applied while
  // it arrives; everything else, the JSON attachment form included, this.
  const requestLimit = bodyLimit({
      maxSize: 8 * 1024 * 1024,
      onError: (c) => c.json({ error: "Request is too large" }, 413),
    }),
    attachmentLimit = bodyLimit({
      maxSize: attachmentBytes,
      onError: (c) => c.json({ error: "Attachment is too large" }, 413),
    });
  app.use("*", (c, next) =>
    (c.req.method === "POST" &&
      /^\/api\/sessions\/[^/]+\/attachments$/.test(c.req.path) &&
      mediaType(c.req.header("content-type")) !== "application/json"
      ? attachmentLimit
      : requestLimit)(c, next),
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
      {
        error: redact(e.message),
        ...(e instanceof DomainError &&
          e.fields && {
            fields: e.fields.map((f) => ({
              ...f,
              message: redact(f.message),
            })),
          }),
      },
      (e instanceof DomainError ? e.status : 500) as ContentfulStatusCode,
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
  installAuth(
    app,
    store,
    config,
    fetcher,
    installSetup(app, store, config, fetcher),
  );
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
  // The operations runner's own routes: its token reaches nothing else.
  app.use("/api/runner/*", async (c, next) => {
    const bearer = c.req.header("Authorization");
    if (
      !config.runnerToken ||
      !bearer ||
      !secureEqual(bearer, `Bearer ${config.runnerToken}`)
    )
      return c.json({ error: "Runner authorization required" }, 401);
    await next();
  });
  app.use("/api/*", async (c, next) => {
    if (
      c.req.path === "/api/health" ||
      c.req.path.startsWith("/api/worker/") ||
      c.req.path.startsWith("/api/runner/")
    )
      return next();
    if (config.setup)
      return c.req.path === "/api/setup" || c.req.path.startsWith("/api/setup/")
        ? next()
        : c.json({ error: "Set up this workspace first: open /setup" }, 503);
    const { owner, reason } = authentication(c, store, config);
    if (!owner)
      return c.json(
        {
          error:
            reason === "session_expired"
              ? "Sign in again: your workspace login expired."
              : "Sign in to this private workspace",
          // Request-local diagnostics contain no cookie, token or stored record.
          auth: { reason },
        },
        401,
      );
    c.set("owner", owner);
    if (
      !["GET", "HEAD"].includes(c.req.method) &&
      !validOwnerOrigin(c.req.raw.headers, config)
    )
      return c.json({ error: "Invalid origin" }, 403);
    await next();
  });
  app.post("/api/auth/renew", (c) => renewOwnerSession(c, store, config));
  const owner = (c: Context<AppEnv>) => c.get("owner");
  const session = (c: Context<AppEnv>) =>
    domain.session(c.req.param("id") ?? "", owner(c));
  const actions = createActions(store, domain, gateway, github, operationsData);
  const { operations, batches, reads, platforms, access, jobs } = actions;
  const workspace = createWorkspace(store, domain, actions);
  const subSessions = createSubSessions(store, domain);
  const approvals = createApprovals([workspace.approvals, actions.approvals]);
  const { env, call, event } = actions;
  const push = createPush(store, config, fetcher);
  // Subscription sign-ins the worker runs, as it last reported them. Prompts
  // hold one-time codes, so they stay in memory and out of events.
  const logins = new Map<string, HarnessLoginState>();
  // Sign-ins whose latest change no event announced yet: one whose write
  // failed is announced by the next worker report or stream heartbeat, so
  // Settings never waits on a prompt it was not told about.
  const unannounced = new Set<string>();
  const announceLogins = () => {
    for (const harness of unannounced) {
      const state = logins.get(harness);
      if (state)
        store.event("subscription.login.updated", {
          harness: state.harness,
          status: state.status,
        });
      unannounced.delete(harness);
    }
  };
  const noteLogin = (state: HarnessLoginState) => {
    logins.set(state.harness, state);
    unannounced.add(state.harness);
  };
  /**
   * Takes a sign-in state the worker sent unless a newer one is already held:
   * replies and reports can arrive out of order, such as a prompt reported
   * before the start call that began it returns. Returns whether it changed.
   */
  const reconcileLogin = (state: HarnessLoginState) => {
    const held = logins.get(state.harness);
    if (
      held?.version !== undefined &&
      state.version !== undefined &&
      state.version <= held.version
    )
      return false;
    noteLogin(state);
    return true;
  };
  // The last worker report whose sign-ins were taken, by worker process.
  let lastLoginReport: { instance: string; sequence: number } | undefined;
  const loginChanged = (state: HarnessLoginState) => {
    reconcileLogin(state);
    announceLogins();
    // An older answer shows what is current instead.
    return logins.get(state.harness) ?? state;
  };
  /** Announces what is still pending; a failure waits for the next try. */
  const retryLogins = () => {
    try {
      announceLogins();
    } catch (error) {
      console.error(`Sign-in announcement: ${redact(String(error))}`);
    }
  };
  // This application process: what clients were told of the worker and the
  // host lives in its memory, so a stream from another process than the one
  // a client's state came from says so, and the client reads the state again.
  const instance = randomBytes(12).toString("hex");
  app.get("/api/state", (c) => {
    const state = actions.state(owner(c));
    // What a read shows is what clients were told: a change it reveals is
    // announced, so its end is announced too.
    observeHealth(owner(c), state.operationsHealth);
    return c.json({
      instance,
      ...state,
      approvalsWaiting: approvals.waiting(owner(c)),
      logins: [...logins.values()],
      host: observeHost(),
    });
  });
  // Only the owner's browser presses this: no agent tool reaches it, so text in
  // a session cannot restart production.
  app.post("/api/host/update", (c) => {
    requestHostUpdate(config);
    checkHost();
    return c.json({ requested: true }, 202);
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
    const b = projectCreateSchema.parse(await c.req.json());
    const p = actions.createProject(owner(c), b);
    return c.json(p, p.repositoryCreation ? 202 : 201);
  });
  app.get("/api/projects/:id/repository-creation", (c) =>
    c.json(domain.project(c.req.param("id"), owner(c))),
  );
  app.post("/api/projects/:id/repository-creation/retry", async (c) =>
    c.json(
      actions.retryRepository(
        owner(c),
        c.req.param("id"),
        repositoryRetrySchema.parse(await c.req.json()),
      ),
      202,
    ),
  );
  app.post("/api/projects/:id/repository-creation/cancel", (c) =>
    c.json(actions.cancelRepository(owner(c), c.req.param("id"))),
  );
  app.patch("/api/projects/:id", async (c) =>
    c.json(
      actions.updateProject(
        owner(c),
        c.req.param("id"),
        projectPatch.parse(await c.req.json()),
      ),
    ),
  );
  app.post("/api/projects/:id/retune", (c) =>
    c.json(actions.retuneProject(owner(c), c.req.param("id"))),
  );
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
  app.get("/api/projects/:id/operations", (c) =>
    c.json(operations.overview(owner(c), c.req.param("id"))),
  );
  app.get("/api/projects/:id/operations/logs", (c) =>
    c.json(operations.logs(owner(c), c.req.param("id"), c.req.query())),
  );
  app.post("/api/projects/:id/operations/probes", async (c) =>
    c.json(
      operations.addProbe(owner(c), c.req.param("id"), await c.req.json()),
      201,
    ),
  );
  app.post("/api/projects/:id/operations/make-operable", async (c) =>
    c.json(
      operations.makeOperable(owner(c), c.req.param("id"), await c.req.json()),
      202,
    ),
  );
  app.get("/api/projects/:id/operations/queues", (c) =>
    c.json(
      operations.queueItems(owner(c), c.req.param("id"), {
        ...c.req.query(),
        itemIds: c.req.queries("itemId"),
      }),
    ),
  );
  app.get("/api/projects/:id/operations/batches", (c) =>
    c.json(batches.history(owner(c), c.req.param("id"))),
  );
  // The owner's own batches; Workspace proposes through its tools. A body
  // naming a queue decides on its items; otherwise it writes to operations.
  app.post("/api/projects/:id/operations/batches", async (c) => {
    const body = await c.req.json();
    return c.json(
      body && typeof body === "object" && "queue" in body
        ? batches.propose(owner(c), c.req.param("id"), body)
        : batches.proposeOperations(owner(c), c.req.param("id"), body),
      201,
    );
  });
  app.get("/api/projects/:id/operations/catalogue", (c) =>
    c.json({ resources: operations.catalogues(owner(c), c.req.param("id")) }),
  );
  app.post("/api/projects/:id/operations/reads", async (c) =>
    c.json(
      reads.request(owner(c), c.req.param("id"), await c.req.json(), {
        kind: "owner",
      }),
      202,
    ),
  );
  app.get("/api/operations/reads/:id", (c) =>
    c.json(reads.get(owner(c), c.req.param("id"))),
  );
  app.get("/api/operations/batches/:id/sealed/:index", (c) =>
    c.json(
      batches.sealed(owner(c), c.req.param("id"), Number(c.req.param("index"))),
    ),
  );
  app.delete("/api/operations/batches/:id/sealed/:index", (c) =>
    c.json(
      batches.forgetSealed(
        owner(c),
        c.req.param("id"),
        Number(c.req.param("index")),
      ),
    ),
  );

  app.get("/api/operations/batches/:id", (c) =>
    c.json(batches.view(owner(c), c.req.param("id"))),
  );
  app.post("/api/operations/batches/:id/apply", async (c) =>
    c.json(batches.apply(owner(c), c.req.param("id"), await c.req.json())),
  );
  app.post("/api/operations/batches/:id/discard", (c) =>
    c.json(batches.discard(owner(c), c.req.param("id"))),
  );
  app.post("/api/resources/:id/queues/refresh", (c) =>
    c.json(operations.refreshQueues(owner(c), c.req.param("id"))),
  );
  // Connections: tokens arrive sealed for the runner, never readable here.
  app.get("/api/connections", (c) => c.json(platforms.connections(owner(c))));
  app.post("/api/connections", async (c) =>
    c.json(platforms.addConnection(owner(c), await c.req.json()), 202),
  );
  app.get("/api/connections/requests/:id", (c) =>
    c.json(platforms.credentialRequest(owner(c), c.req.param("id"))),
  );
  app.post("/api/connections/:id/refresh", (c) =>
    c.json(platforms.refresh(owner(c), c.req.param("id"))),
  );
  app.delete("/api/connections/:id", (c) =>
    c.json(platforms.removeConnection(owner(c), c.req.param("id")), 202),
  );
  // Access grants: signed in the browser with a passkey, checked by the
  // runner. Narrowing and revoking take only the owner's session.
  app.get("/api/access", (c) => c.json(access.overview(owner(c))));
  app.post("/api/connections/:id/access", async (c) =>
    c.json(access.grant(owner(c), c.req.param("id"), await c.req.json()), 202),
  );
  app.get("/api/access/:id", (c) =>
    c.json(access.get(owner(c), c.req.param("id"))),
  );
  app.post("/api/access/:id/narrow", async (c) =>
    c.json(access.narrow(owner(c), c.req.param("id"), await c.req.json())),
  );
  app.post("/api/access/:id/revoke", (c) =>
    c.json(access.revoke(owner(c), c.req.param("id"))),
  );
  app.post("/api/resources/:id/link", async (c) =>
    c.json(
      platforms.link(owner(c), c.req.param("id"), await c.req.json()),
      201,
    ),
  );
  app.get("/api/projects/:id/operations/deployments", (c) =>
    c.json(platforms.deployments(owner(c), c.req.param("id"), c.req.query())),
  );
  app.get(
    "/api/projects/:id/operations/deployments/:connection/:deployment/log",
    (c) =>
      c.json(
        platforms.buildLog(
          owner(c),
          c.req.param("id"),
          c.req.param("connection"),
          c.req.param("deployment"),
        ),
      ),
  );
  app.post(
    "/api/projects/:id/operations/deployments/:connection/:deployment/log",
    (c) =>
      c.json(
        platforms.requestLog(
          owner(c),
          c.req.param("id"),
          c.req.param("connection"),
          c.req.param("deployment"),
        ),
        202,
      ),
  );
  app.put("/api/projects/:id/operations/primary-host", async (c) =>
    c.json(
      platforms.setPrimaryHost(owner(c), c.req.param("id"), await c.req.json()),
    ),
  );
  app.get("/api/passkeys", (c) => c.json(batches.passkeys(owner(c))));
  app.post("/api/passkeys", async (c) =>
    c.json(batches.requestPasskey(owner(c), await c.req.json()), 202),
  );
  app.get("/api/passkeys/requests/:id", (c) =>
    c.json(batches.passkeyRequest(owner(c), c.req.param("id"))),
  );
  app.post("/api/passkeys/requests/:id/approve", async (c) =>
    c.json(
      batches.approvePasskey(owner(c), c.req.param("id"), await c.req.json()),
      202,
    ),
  );
  app.post("/api/passkeys/requests/:id/decline", (c) =>
    c.json(batches.declinePasskey(owner(c), c.req.param("id"))),
  );
  app.post("/api/resources/:id/test", (c) =>
    c.json(operations.test(owner(c), c.req.param("id"))),
  );
  app.put("/api/resources/:id/paused", async (c) =>
    c.json(
      operations.pause(
        owner(c),
        c.req.param("id"),
        z.object({ paused: z.boolean() }).parse(await c.req.json()).paused,
      ),
    ),
  );
  app.put("/api/resources/:id/url", async (c) =>
    c.json(
      operations.setUrl(
        owner(c),
        c.req.param("id"),
        z.object({ url: z.string().max(500) }).parse(await c.req.json()).url,
      ),
    ),
  );
  app.delete("/api/projects/:id/operations/resources/:resourceId", (c) => {
    operations.unlink(owner(c), c.req.param("id"), c.req.param("resourceId"));
    return c.json({ ok: true });
  });
  // The runner's jobs: it waits on a claim until one is ready, then keeps
  // each one's lease and reports its output.
  app.post("/api/runner/claim", async (c) =>
    c.json(
      await jobs.claimWaiting(
        runnerClaimSchema.parse(await c.req.json()),
        c.req.raw.signal,
      ),
    ),
  );
  app.post("/api/runner/jobs/:id/renew", async (c) =>
    c.json(
      jobs.renew(
        c.req.param("id"),
        runnerRenewSchema.parse(await c.req.json()).leaseToken,
      ),
    ),
  );
  app.post("/api/runner/jobs/:id/report", async (c) =>
    c.json(
      jobs.report(
        c.req.param("id"),
        runnerJobReportSchema.parse(await c.req.json()),
      ),
    ),
  );
  app.get("/api/projects/:id/diagnostics", (c) =>
    c.json(domain.diagnostics(c.req.param("id"), owner(c))),
  );
  app.get("/api/projects/:id/sessions", (c) => {
    domain.project(c.req.param("id"), owner(c));
    // Without `archived`, both archived and active sessions are listed.
    const archived = z
      .enum(["true", "false"])
      .optional()
      .parse(c.req.query("archived"));
    return c.json(
      store.list("sessions", {
        projectId: c.req.param("id"),
        ownerId: owner(c),
        ...(archived && { archived: archived === "true" }),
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
        sourceId: idSchema.optional(),
        prompt: z.string().trim().min(1).max(100_000),
        model: modelSchema.optional(),
        reviewModel: modelSchema.optional(),
        readOnly: z.boolean().optional(),
        mode: z.enum(["plan", "build"]).optional(),
        requestId: z.string().min(1).max(100),
      })
      .parse(await c.req.json());
    return c.json(domain.createSession(owner(c), { ...b, typed: true }), 201);
  });
  app.get("/api/sessions/:id", (c) =>
    c.json(domain.view(c.req.param("id"), owner(c))),
  );
  app.get("/api/sessions/:id/live", (c) => {
    const { execution, from, generation } = z
      .object({
        execution: z.string().min(1).max(100),
        from: z.coerce.number().int().min(0).default(0),
        generation: z.coerce.number().int().min(0).optional(),
      })
      .parse(c.req.query());
    return c.json(
      domain.live(c.req.param("id"), owner(c), execution, from, generation),
    );
  });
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
  app.patch("/api/sessions/:id", async (c) =>
    c.json(
      actions.updateSession(
        owner(c),
        c.req.param("id"),
        sessionPatch.parse(await c.req.json()),
      ),
    ),
  );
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
          restore: z.boolean().optional(),
        })
        .parse(await c.req.json());
    return c.json(domain.message(s.id, owner(c), { ...b, typed: true }), 201);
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
    domain.ensureNotProving(s);
    const b = z
      .object({
        definition: definitionSchema,
        saveProject: z.boolean().optional(),
        // Saves to the project without a passing validation, flagged.
        flag: z
          .object({ reason: z.string().trim().max(1000).optional() })
          .optional(),
      })
      .parse(await c.req.json());
    domain.project(s.projectId, owner(c));
    const r = await call(s, "configure", { definition: b.definition });
    const value = store.transaction(() => {
      store.put("environments", {
        ...env(s),
        ...r,
        definition: b.definition,
      });
      domain.markDefinition(s, b.definition, "owner");
      domain.invalidate(s);
      event(s, "environment.configured", { id: s.id });
      return env(s);
    });
    if (!b.saveProject) return c.json(value);
    if (b.flag) {
      const flagged = actions.flagForProject(s, b.flag.reason);
      domain.markDefinition(s, b.definition, "owner");
      return c.json(flagged);
    }
    // The project changes only once the definition proves itself.
    actions.proveForProject(s);
    return c.json(env(s), 202);
  });
  app.get("/api/sessions/:id/environment", (c) => c.json(env(session(c))));
  // Rebuilding, preparing and resetting run in the background as operations;
  // the environment reports their progress and outcome.
  app.post("/api/sessions/:id/environment/refresh", async (c) =>
    c.json(await actions.refreshPreview(owner(c), c.req.param("id")), 202),
  );
  app.post("/api/sessions/:id/environment/:action", async (c) => {
    const action = z
      .enum(["prepare", "sleep", "reset-data"])
      .parse(c.req.param("action"));
    return c.json(
      await actions.environmentAction(owner(c), c.req.param("id"), action),
      action === "sleep" ? 200 : 202,
    );
  });
  // Project data is the owner's: agents have no tool to save or reset it.
  app.post("/api/sessions/:id/data/save-default", async (c) =>
    c.json(await actions.saveData(owner(c), c.req.param("id")), 202),
  );
  app.post("/api/sessions/:id/data/reset", async (c) =>
    c.json(
      await actions.environmentAction(
        owner(c),
        c.req.param("id"),
        "reset-data",
      ),
      202,
    ),
  );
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
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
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
    domain.ensureNotProving(s);
    domain.interrupt(s.id, owner(c), true);
    await call(s, "interrupt");
    s = store.require("sessions", s.id);
    ensure(
      !s.activeExecutionId,
      "Agent is stopping; retry manual control once it pauses",
      409,
    );
    await actions.prepareManual(s);
    const checkpoint = await call(s, "checkpoint", {
      label: "Before manual editing",
    });
    return c.json(
      store.transaction(() => {
        s = store.require("sessions", s.id);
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
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" || s.writer === "handoff",
      "Manual control is not held",
      409,
    );
    await call(s, "terminalClose");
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
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before running commands",
      409,
    );
    const b = z
      .object({ command: z.string().min(1).max(20_000) })
      .parse(await c.req.json());
    const r = await call(s, "command", { script: b.command });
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
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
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
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before restoring code",
      409,
    );
    const cp = store.get("checkpoints", c.req.param("checkpoint"));
    ensure(cp?.sessionId === s.id, "Checkpoint not found", 404);
    await call(s, "checkpoint", { label: "Before restoring code" });
    const r = await call(s, "restore", {
      revision: cp.revision,
      ...(cp.baseRevision && { baseRevision: cp.baseRevision }),
    });
    store.transaction(() => {
      store.put("environments", {
        ...env(s),
        revision: r.revision,
        ...(r.baseRevision && { baseRevision: r.baseRevision }),
      });
      domain.invalidate(s);
      event(s, "checkpoint.restored", { id: cp.id });
    });
    return c.json({ ok: true });
  });
  app.get("/api/sessions/:id/artifacts", (c) => {
    const s = session(c);
    return c.json(store.list("artifacts", { sessionId: s.id, ...page(c) }));
  });
  // An attachment arrives as the file itself, its type and name beside it, or
  // as JSON with base64 content. The answer leaves the content out: the
  // sender has it, and a phone would otherwise download its photo again.
  const attachmentMime =
    /^(text\/plain|text\/markdown|application\/pdf|image\/(png|jpeg|webp))$/;
  app.post("/api/sessions/:id/attachments", async (c) => {
    const s = session(c);
    const type = mediaType(c.req.header("content-type"));
    let b: { name: string; mime: string; content: string };
    if (type === "application/json")
      b = z
        .object({
          name: z.string().min(1).max(200),
          mime: z.string().regex(attachmentMime),
          content: z.string().max(6_000_000),
        })
        .parse(await c.req.json());
    else {
      ensure(attachmentMime.test(type), "Unsupported attachment type", 415);
      const declared = Number(c.req.header("content-length") ?? 0);
      ensure(declared <= attachmentBytes, "Attachment is too large", 413);
      // Counted as it arrives, so an undeclared size stops at the limit.
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = c.req.raw.body?.getReader();
      for (;;) {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) break;
        size += chunk.value.length;
        if (size > attachmentBytes) {
          await reader!.cancel().catch(() => {});
          ensure(false, "Attachment is too large", 413);
        }
        chunks.push(chunk.value);
      }
      const bytes = Buffer.concat(chunks);
      b = {
        name: z.string().min(1).max(200).parse(c.req.query("name")),
        mime: type,
        content: bytes.toString("base64"),
      };
    }
    const { content, ...a } = domain.artifact(s, {
      ...b,
      kind: "attachment",
    });
    return c.json({ ...a, contentLength: content.length }, 201);
  });
  app.get("/api/artifacts/:id", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    domain.session(a.sessionId, owner(c));
    return c.json(a);
  });
  // One version's content as bytes, so images load on demand rather than in
  // the session view, and the browser keeps them: a version never changes.
  // Agent output is untrusted: only raster images render as themselves, and
  // the response can never run as a page of this origin.
  app.get("/api/artifacts/:id/content", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    domain.session(a.sessionId, owner(c));
    const image = /^image\/(png|jpeg|webp|gif|avif)$/.test(a.mime);
    const body = binaryArtifact(a)
      ? Buffer.from(a.content, "base64")
      : Buffer.from(a.content, "utf8");
    return c.body(new Uint8Array(body), 200, {
      "Content-Type": image
        ? a.mime
        : binaryArtifact(a)
          ? "application/octet-stream"
          : "text/plain; charset=utf-8",
      "Content-Length": String(body.length),
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      ...(!image && {
        "Content-Disposition": "attachment",
      }),
    });
  });
  // The owner applied a Workspace proposal through its own route; this only
  // remembers that, so the proposal shows as applied after a reload.
  app.post("/api/artifacts/:id/applied", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    const s = domain.session(a.sessionId, owner(c));
    ensure(
      a.mime === proposalMime && domain.inWorkspace(s),
      "Only Workspace proposals are applied",
      409,
    );
    ensure(
      !store.get("proposals", a.id),
      "Use the atomic Apply action for this proposal",
      409,
    );
    return c.json(
      store.transaction(() => {
        const value = store.put("artifacts", {
          ...a,
          appliedAt: a.appliedAt ?? now(),
        });
        event(s, "artifact.applied", { id: a.id });
        return value;
      }),
    );
  });
  // One inbox over every provider's approvals; each row is applied where it
  // was proposed (Owner Apply on the artifact, a passkey on the batch).
  app.get("/api/approvals", (c) =>
    c.json(approvals.list(owner(c), c.req.query())),
  );
  app.get("/api/approvals/:id", (c) =>
    c.json(approvals.get(owner(c), c.req.param("id"))),
  );
  app.post("/api/approvals/:id/discard", (c) =>
    c.json(approvals.discard(owner(c), c.req.param("id"))),
  );
  app.get("/api/artifacts/:id/proposal", (c) =>
    c.json(workspace.proposalView(owner(c), c.req.param("id"))),
  );
  app.post("/api/artifacts/:id/apply", async (c) =>
    c.json(
      workspace.applyProposal(owner(c), c.req.param("id"), await c.req.json()),
    ),
  );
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
        const [d] = store.list("deliveries", {
          sessionId: s.id,
          newest: true,
          limit: 1,
        });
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
        if (review?.content) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(review.content);
          } catch {
            /* Fall back to delivery validation if the review artifact is not JSON. */
          }
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const verdict = parsed as {
              validation?: unknown;
              notes?: unknown;
            };
            const validStrings = (v: unknown): v is string[] =>
              Array.isArray(v) && v.every((item) => typeof item === "string");
            evidence ??= validStrings(verdict.validation)
              ? verdict.validation
              : validStrings(verdict.notes)
                ? verdict.notes.filter((note) =>
                    /^(checks|validation|tests)\b/i.test(note),
                  )
                : undefined;
          }
        }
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
  app.post("/api/sessions/:id/delivery/cancel", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    return c.json(
      domain.cancelDelivery(c.req.param("id"), owner(c), b.requestId),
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
    const localUrl = localPreviewUrl(config, c.req.url, service.url);
    // Hosted and remotely accessed installations use their HTTPS gateway,
    // even when the engine also reports a local address.
    if (!localUrl) {
      ensure(config.previewOrigin, "Configure a separate preview origin");
      const gateway = previewHost(config, s.id, port);
      gateway.pathname = "/__auth";
      gateway.searchParams.set("token", token());
      return c.redirect(gateway.href);
    }
    const home = new URL(localUrl);
    const to = new URL(c.req.query("to") || home.href);
    ensure(
      to.protocol === home.protocol &&
        to.port === home.port &&
        (to.hostname === home.hostname ||
          to.hostname.endsWith(`.${home.hostname}`)),
      "That address is not this session's preview",
    );
    // A closed door means someone else may hold the port: never hand them a grant.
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
    const localUrl = localPreviewUrl(config, c.req.url, service.url);
    ensure(
      localUrl || config.previewOrigin,
      "Configure a separate preview origin",
    );
    const url = localUrl ? new URL(localUrl) : previewHost(config, s.id, port);
    url.pathname = "/__auth";
    url.searchParams.set("token", token);
    return c.json({
      url: url.toString(),
      expiresAt: new Date(Date.now() + shareLifetime).toISOString(),
    });
  });
  app.patch("/api/settings", async (c) =>
    c.json(actions.updateSettings(settingsPatch.parse(await c.req.json()))),
  );
  // Automations: the owner's, per project, with their runs.
  app.get("/api/automations", (c) =>
    c.json(actions.automations.list(owner(c), c.req.query("projectId"))),
  );
  app.post("/api/automations", async (c) =>
    c.json(actions.automations.create(owner(c), await c.req.json())),
  );
  app.patch("/api/automations/:id", async (c) =>
    c.json(
      actions.automations.update(
        owner(c),
        c.req.param("id"),
        await c.req.json(),
      ),
    ),
  );
  app.delete("/api/automations/:id", (c) =>
    c.json(actions.automations.remove(owner(c), c.req.param("id"))),
  );
  app.post("/api/automations/:id/run", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(100) })
      .parse(await c.req.json());
    return c.json(
      actions.automations.runNow(owner(c), c.req.param("id"), b.requestId),
    );
  });
  app.get("/api/runs", (c) =>
    c.json(actions.automations.runs(owner(c), c.req.query("projectId"))),
  );
  // Snippets: the owner's reusable text, with where each is used.
  app.get("/api/snippets", (c) => c.json(actions.snippets.list(owner(c))));
  app.post("/api/snippets", async (c) =>
    c.json(actions.snippets.create(owner(c), await c.req.json())),
  );
  app.patch("/api/snippets/:id", async (c) =>
    c.json(
      actions.snippets.update(owner(c), c.req.param("id"), await c.req.json()),
    ),
  );
  app.delete("/api/snippets/:id", (c) =>
    c.json(actions.snippets.remove(owner(c), c.req.param("id"))),
  );
  // The owner reverses a Workspace agent's action unless it changed since.
  app.post("/api/actions/:id/undo", (c) =>
    c.json(workspace.undo(owner(c), c.req.param("id"))),
  );
  // Ask Workspace from anywhere, about the session the owner is viewing.
  app.post("/api/workspace/ask", async (c) => {
    const b = z
      .object({
        content: z.string().trim().min(1).max(100_000),
        requestId: z.string().min(1).max(100),
        focusSessionId: idSchema.optional(),
        model: modelSchema.optional(),
        mode: z.enum(["plan", "build"]).optional(),
      })
      .parse(await c.req.json());
    return c.json(workspace.ask(owner(c), b), 201);
  });
  const harnessParam = (c: Context<AppEnv>) =>
    z.enum(harnessIds).parse(c.req.param("harness"));
  const login = (input: Parameters<NonNullable<Gateway["login"]>>[0]) => {
    ensure(gateway.login, "Sign-in needs the agent worker", 503);
    return gateway.login!(input);
  };
  app.post("/api/subscriptions/:harness/login", async (c) => {
    const state = (await login({
      action: "start",
      harness: harnessParam(c),
    })) as HarnessLoginState;
    return c.json(loginChanged(state));
  });
  app.post("/api/subscriptions/:harness/login/code", async (c) => {
    const { code } = z
      .object({ code: z.string().trim().min(1).max(2000) })
      .parse(await c.req.json());
    ensure(
      /^[\x21-\x7e]+$/.test(code),
      "Paste the code exactly as the sign-in page shows it",
      400,
    );
    const state = (await login({
      action: "input",
      harness: harnessParam(c),
      code,
    })) as HarnessLoginState;
    return c.json(loginChanged(state));
  });
  app.delete("/api/subscriptions/:harness/login", async (c) => {
    await login({ action: "cancel", harness: harnessParam(c) });
    return c.json({ ok: true });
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
  // Push notifications to the owner's browsers and installed apps.
  app.get("/api/push", (c) =>
    c.json({
      publicKey: push.publicKey(),
      devices: push.devices(owner(c)),
    }),
  );
  app.post("/api/push/subscriptions", async (c) =>
    c.json({
      id: push.subscribe(
        owner(c),
        pushSubscriptionSchema.parse(await c.req.json()),
        c.req.header("user-agent"),
      ),
    }),
  );
  app.delete("/api/push/subscriptions/:id", (c) => {
    ensure(
      push.unsubscribe(owner(c), c.req.param("id")),
      "Device not found",
      404,
    );
    return c.json({ ok: true });
  });
  app.put("/api/push/subscriptions/:id/presence", async (c) => {
    const report = presenceSchema.parse(await c.req.json());
    ensure(
      push.present(owner(c), c.req.param("id"), report),
      "Device not found",
      404,
    );
    return c.json({ ok: true });
  });
  app.post("/api/push/subscriptions/:id/test", async (c) => {
    const result = await push.test(owner(c), c.req.param("id"));
    ensure(result, "Device not found", 404);
    return c.json(result);
  });
  app.get("/api/github/repositories", async (c) =>
    c.json((await actions.githubRepositories()).repositories),
  );
  // A stream sends a keep-alive after this long without an update.
  const idleInterval = 15_000;
  // While any event stream is open, one check per application, not per
  // stream, notices a worker gone overdue and retries pending sign-in
  // announcements. It only reads unless something changed.
  let watchers = 0,
    liveness: ReturnType<typeof setTimeout> | undefined;
  /**
   * Tracks what clients were shown of something that changes without a
   * write, so clients that no longer reload on a timer still hear of it.
   * State reads and the liveness check observe it through the same record:
   * a change either sees first is announced once. A change whose
   * announcement failed stays pending, even if it changes back before the
   * next look, since a client may have been shown it.
   */
  const announcer = (type: string, label: string) => {
    const shown = new Map<string, { value: string; pending: boolean }>();
    return {
      keys: () => [...shown.keys()],
      observe(key: string, value: string) {
        const last = shown.get(key);
        // The first look is what clients loaded, or the startup baseline.
        if (!last) return void shown.set(key, { value, pending: false });
        if (last.value === value && !last.pending) return;
        try {
          store.event(type, {});
          shown.set(key, { value, pending: false });
        } catch (error) {
          shown.set(key, { value, pending: true });
          console.error(`${label} announcement: ${redact(String(error))}`);
        }
      },
    };
  };
  // The host's update files, which its root service changes without the
  // application: a pause lifted or a requested update started is announced.
  const hostAnnouncer = announcer("host.updated", "Host");
  const observeHost = () => {
    const status = hostStatus(config);
    hostAnnouncer.observe("host", JSON.stringify(status ?? null));
    return status;
  };
  observeHost();
  const checkHost = () => void observeHost();
  // Each owner's production health, which turns stale with time alone once
  // a runner stops reporting: no record changes then, so no event would.
  const healthAnnouncer = announcer("operations.health", "Operations health");
  const observeHealth = (ownerId: string, health: unknown) =>
    healthAnnouncer.observe(ownerId, JSON.stringify(health ?? null));
  const checkHealth = () => {
    for (const ownerId of healthAnnouncer.keys())
      observeHealth(ownerId, actions.operations.health(ownerId));
  };
  const checkLiveness = () => {
    liveness = undefined;
    if (!watchers) return;
    try {
      domain.checkWorker();
    } catch (error) {
      console.error(`Worker announcement: ${redact(String(error))}`);
    }
    try {
      checkHost();
    } catch (error) {
      console.error(`Host announcement: ${redact(String(error))}`);
    }
    try {
      checkHealth();
    } catch (error) {
      console.error(`Operations health: ${redact(String(error))}`);
    }
    retryLogins();
    liveness = setTimeout(checkLiveness, idleInterval);
    liveness.unref?.();
  };
  const watchLiveness = () => {
    watchers++;
    if (!liveness) {
      liveness = setTimeout(checkLiveness, idleInterval);
      liveness.unref?.();
    }
    let watching = true;
    return () => {
      if (!watching) return;
      watching = false;
      if (--watchers === 0) {
        clearTimeout(liveness);
        liveness = undefined;
      }
    };
  };
  app.get("/api/events", (c) => {
    // A reader without a position starts from now; it loads the state itself.
    const position = c.req.header("Last-Event-ID") ?? c.req.query("after");
    const after = position === undefined ? store.cursor() : Number(position);
    ensure(Number.isSafeInteger(after) && after >= 0, "Invalid event cursor");
    const sid = c.req.query("sessionId");
    if (sid) domain.session(sid, owner(c));
    return streamSSE(c, async (stream) => {
      const unwatch = watchLiveness();
      // Without an id, so it never moves the client's replay position.
      await stream.writeSSE({
        event: "hello",
        data: JSON.stringify({ instance }),
      });
      let cursor = after,
        closed = false,
        // When the stream last sent anything, for its keep-alive.
        sentAt = Date.now(),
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
          // The login that opened the stream must still hold for each update,
          // however long a slow reader takes: one that expired, was signed
          // out or changed owner ends the stream.
          const signedIn = () =>
            authentication(c, store, config).owner === owner(c);
          if (!signedIn()) break;
          const rows = store.events(cursor, 100, sid);
          let ended = false;
          for (const e of rows) {
            if (closed || !signedIn()) {
              ended = true;
              break;
            }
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
            sentAt = Date.now();
          }
          if (ended) break;
          if (rows.length === 100 || pending) continue;
          // Waits for a commit or until the stream has been quiet long enough.
          const idle = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(
              () => {
                wake.delete(done);
                resolve(true);
              },
              Math.max(0, idleInterval - (Date.now() - sentAt)),
            );
            const done = () => {
              clearTimeout(timer);
              resolve(false);
            };
            wake.add(done);
          });
          if (closed) break;
          // A named event, unlike an SSE comment, reaches the client, which
          // knows from it that a quiet stream is still connected. Only a
          // stream that sent nothing for the idle interval needs one.
          if (idle || Date.now() - sentAt >= idleInterval) {
            await stream.writeSSE({ event: "ping", data: "{}" });
            sentAt = Date.now();
          }
        }
      } finally {
        store.listeners.delete(notify);
        unwatch();
      }
    });
  });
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
    loginChanged(b);
    return { ok: true };
  });
  worker("status", (b) => {
    // The report carries the worker's latest sign-ins, prompts included, so
    // one whose own report was lost or that this application, restarted,
    // never held, still reaches Settings. They stay in memory, never stored.
    const { logins: reported = [], loginSnapshot: snapshot, ...report } = b;
    // A report delayed behind a newer one from the same worker process says
    // nothing current of its sign-ins.
    const stale =
      !!snapshot &&
      lastLoginReport?.instance === b.id &&
      snapshot.sequence <= lastLoginReport.sequence;
    if (snapshot && !stale)
      lastLoginReport = { instance: b.id, sequence: snapshot.sequence };
    if (!stale) {
      for (const state of reported) reconcileLogin(state);
      // A sign-in the worker no longer runs (it restarted) cannot finish.
      // Only a report sampled after the state was issued can say so; one
      // without its sample's version falls back to the state's age.
      for (const state of logins.values())
        if (
          ["starting", "awaiting_user", "verifying"].includes(state.status) &&
          b.activeLogins &&
          !b.activeLogins.includes(state.harness) &&
          (snapshot
            ? state.version === undefined || state.version <= snapshot.version
            : Date.now() - Date.parse(state.at) > 10_000)
        )
          noteLogin({
            harness: state.harness,
            status: "failed",
            message: "Sign-in was interrupted. Start it again.",
            at: now(),
            // As of the sample that found it gone: anything newer the
            // worker says supersedes it.
            ...((snapshot?.version ?? state.version) !== undefined && {
              version: snapshot?.version ?? state.version,
            }),
          });
    }
    retryLogins();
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
        const value = store.put("deliveries", { ...d, ...b.integration });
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
  worker("environments", () =>
    store.all("environments").map((e) => {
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
  );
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
  worker("sleep", (b, id) => {
    const s = store.require("sessions", id);
    ensure(
      !s.writer && !s.activeExecutionId && !domain.operations.open(s.id),
      "Environment is busy",
      409,
    );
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
  // Updates of the installation itself (server/index.ts relays them).
  const hostNotice = createHostNotices(store, () => installationOwner(config));
  // The server's recovery runs on this Domain: automations installed the
  // schedule tick on it (server/recovery.ts).
  return Object.assign(app, { hostNotice, domain });
}
function page(c: Context) {
  const n = (name: string, fallback: number, max: number) =>
    z.coerce
      .number()
      .int()
      .min(0)
      .max(max)
      .parse(c.req.query(name) ?? fallback);
  return { limit: n("limit", 100, 500), offset: n("offset", 0, 1_000_000) };
}
