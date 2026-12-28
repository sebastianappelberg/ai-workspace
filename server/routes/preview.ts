import { z } from "zod";
import { previewOpen, type Session } from "../../shared/types.ts";
import { ensure } from "../domain.ts";
import { now } from "../store.ts";
import {
  localPreviewUrl,
  previewGrant,
  previewHost,
  shareLifetime,
} from "../preview-grants.ts";
import { session, type App, type AppDeps } from "./context.ts";

export function registerPreviewRoutes(app: App, deps: AppDeps) {
  const { store, config, doorOpen, actions, previews } = deps;
  const { env } = actions;
  const ensurePreviewSession = (s: Session) =>
    ensure(
      !s.orchestrate,
      "Orchestration sessions have no preview; use a sub-session",
      409,
    );

  // The owner has the preview in view: that counts as use, unless it is
  // stopped, and never starts it. Only an explicit `start` does, or `retry`
  // for one that failed.
  app.post("/api/sessions/:id/preview/use", async (c) => {
    const s = session(deps, c);
    ensurePreviewSession(s);
    const { start, retry } = z
      .object({ start: z.boolean().optional(), retry: z.boolean().optional() })
      .parse(await c.req.json());
    const asked = start || retry;
    if (asked || env(s).preview?.status !== "stopped") previews.use(s.id);
    return c.json(
      asked ? await previews.start(s.id, retry) : { waiting: false },
    );
  });
  app.post("/api/sessions/:id/preview", async (c) => {
    const s = session(deps, c);
    ensurePreviewSession(s);
    ensure(config.previewOrigin, "Configure a separate preview origin");
    const port = z
      .number()
      .int()
      .parse((await c.req.json()).port);
    const e = env(s);
    ensure(
      e.status === "ready" &&
        previewOpen(e) &&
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
    previews.use(s.id);
    return c.json({ url: url.toString() });
  });
  // Every owner visit to a session's own address passes through here: the
  // door sends a browser without access, and Open in tab links here, so the
  // owner never handles a sign-in link.
  app.get("/api/sessions/:id/preview/open", (c) => {
    const s = session(deps, c);
    ensurePreviewSession(s);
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
    const s = session(deps, c);
    ensurePreviewSession(s);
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
}
