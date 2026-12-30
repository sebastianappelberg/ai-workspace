import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bodyLimit } from "hono/body-limit";
import { setCookie } from "hono/cookie";
import { z } from "zod";
import type { Store } from "./store.ts";
import { Domain, DomainError, redact } from "./domain.ts";
import { createActions } from "./actions.ts";
import type { OperationsData } from "./connections/index.ts";
import { createWorkspace } from "./workspace.ts";
import { createSubSessions } from "./sub-sessions.ts";
import { createApprovals } from "./approvals.ts";
import { createHostNotices } from "./update-fix.ts";
import { followsReleases } from "./host-update.ts";
import {
  authentication,
  renewOwnerSession,
  installationOwner,
  validOwnerOrigin,
  installAuth,
  secureEqual,
  type AppEnv,
  type Config,
} from "./auth.ts";
import { installSetup } from "./setup.ts";
import { createLimitNotices } from "./limit-notices.ts";
import { createPush } from "./push.ts";
import { WorkerGateway, type Gateway } from "./gateway.ts";
import type { GitHubConnection } from "./github.ts";
import { createPreviews } from "./preview-use.ts";
import {
  previewCookie,
  previewExchange,
  previewSession,
} from "./preview-grants.ts";
import { attachmentBytes, mediaType, registerRoutes } from "./routes/index.ts";

export {
  previewHost,
  previewSession,
  previewGrant,
  previewAccess,
  previewExchange,
  previewTarget,
  type PreviewRole,
} from "./preview-grants.ts";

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
  /** Shared with the gateway and doors, which see most of the use. */
  previews = createPreviews(store, gateway),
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
        setCookie(c, previewCookie(config), grant.cookie, {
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
  const actions = createActions(
    store,
    domain,
    gateway,
    github,
    operationsData,
    config,
  );
  const workspace = createWorkspace(store, domain, actions);
  const subSessions = createSubSessions(store, domain);
  const approvals = createApprovals([workspace.approvals, actions.approvals]);
  const push = createPush(store, domain, config, fetcher);
  const limitNotices = createLimitNotices(store, domain, push.queue);
  registerRoutes(app, {
    store,
    config,
    domain,
    gateway,
    github,
    doorOpen,
    actions,
    workspace,
    subSessions,
    approvals,
    push,
    previews,
  });
  // Updates of the installation itself (server/index.ts relays them).
  const hostNotice = createHostNotices(
    store,
    () => installationOwner(config),
    () => followsReleases(config),
  );
  // The server's recovery runs on this Domain: automations installed the
  // schedule tick on it (server/recovery.ts).
  return Object.assign(app, { hostNotice, domain, limitNotices });
}
