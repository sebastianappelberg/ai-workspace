import { randomBytes } from "node:crypto";
import { digest, hostCookieName, localHostname, type Config } from "./auth.ts";
import { entity, type Store } from "./store.ts";

export function previewHost(config: Config, sessionId: string, port: number) {
  const base = new URL(config.previewOrigin!);
  base.hostname = `s-${sessionId}-p-${port}.${base.hostname}`;
  return base;
}

/** The cookie that keeps a browser in a preview, held by that preview's host. */
export const previewCookie = (config: Config) =>
  hostCookieName(config.previewOrigin!, "workbench_preview");

// A local Docker engine also runs on hosted installations. Its loopback
// address is useful only when the browser reaches the workbench locally.
export function localPreviewUrl(
  config: Config,
  requestUrl: string,
  url?: string,
) {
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

/** How long an owner stays in a preview before the workbench is asked again. */
const ownerVisit = 12 * 3600_000;
export const shareLifetime = 7 * 86400_000;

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
