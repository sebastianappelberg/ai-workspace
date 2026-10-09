import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context, Hono } from "hono";
import { Store, entity } from "./store.ts";
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const secureEqual = (a: string, b: string) =>
  timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
// Development authentication trusts a cookie, never the request hostname:
// containers reach the local listener with any Host header they choose. The
// name includes the port because browsers share cookies across a host's ports.
export const localOwnerCookie = (origin: string) =>
  `workbench_local_${new URL(origin).port || "80"}`;
export const localOwnerKey = (workerToken: string) =>
  digest(`local-owner:${workerToken}`);
export const localSignIn = (origin: string, workerToken: string) =>
  `${new URL(origin).origin}/auth/local?key=${localOwnerKey(workerToken)}`;
export const localHostname = (hostname: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ||
  hostname.endsWith(".localhost");
export interface Config {
  origin: string;
  previewOrigin?: string;
  devAuth: boolean;
  githubClientId?: string;
  githubClientSecret?: string;
  allowedLogin?: string;
  workerToken?: string;
  dataDir: string;
  /** Host where a remote engine publishes preview ports. */
  publishHost?: string;
}
export function readConfig(): Config {
  const origin = process.env.APP_ORIGIN || "http://localhost:5173";
  if (!["http:", "https:"].includes(new URL(origin).protocol))
    throw new Error("Application origin must use HTTP or HTTPS");
  const devAuth = process.env.DEV_AUTH === "true";
  if (
    devAuth &&
    (process.env.NODE_ENV === "production" ||
      !localHostname(new URL(origin).hostname))
  )
    throw new Error("Development authentication is only available locally");
  if (
    !devAuth &&
    (!process.env.GITHUB_CLIENT_ID ||
      !process.env.GITHUB_CLIENT_SECRET ||
      !process.env.GITHUB_ALLOWED_LOGIN)
  )
    throw new Error(
      "Configure GitHub authentication or explicitly set DEV_AUTH=true for local development",
    );
  const previewOrigin = process.env.PREVIEW_ORIGIN;
  if (
    previewOrigin &&
    (!["http:", "https:"].includes(new URL(previewOrigin).protocol) ||
      new URL(previewOrigin).hostname === new URL(origin).hostname)
  )
    throw new Error("Previews require a separate hostname using HTTP or HTTPS");
  return {
    origin: new URL(origin).origin,
    previewOrigin,
    devAuth,
    githubClientId: process.env.GITHUB_CLIENT_ID,
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET,
    allowedLogin: process.env.GITHUB_ALLOWED_LOGIN,
    workerToken: process.env.WORKER_TOKEN,
    dataDir: process.env.DATA_DIR || "./data",
    publishHost: process.env.PUBLISH_HOST || undefined,
  };
}
export function authenticated(
  c: Context,
  store: Store,
  config: Config,
): string | undefined {
  if (config.devAuth) {
    const key = getCookie(c, localOwnerCookie(config.origin));
    return key &&
      config.workerToken &&
      secureEqual(key, localOwnerKey(config.workerToken))
      ? "local-owner"
      : undefined;
  }
  const token = getCookie(c, "workspace_session");
  if (!token) return;
  const session = store.get("meta", `session:${digest(token)}`);
  if (!session) return;
  const value = JSON.parse(session.value);
  if (
    value.expires < Date.now() ||
    value.login !== config.allowedLogin?.toLowerCase()
  )
    return;
  return value.login;
}
export function installAuth(
  app: Hono<any>,
  store: Store,
  config: Config,
  fetcher = fetch,
) {
  const cookie = {
    httpOnly: true,
    secure: config.origin.startsWith("https:"),
    sameSite: "Lax" as const,
    path: "/",
  };
  const localHint =
    "Open the sign-in link printed by the local launcher (npm run local).";
  app.get("/auth/local", (c) => {
    const key = c.req.query("key");
    if (
      !config.devAuth ||
      !config.workerToken ||
      !key ||
      !secureEqual(key, localOwnerKey(config.workerToken))
    )
      return c.text(localHint, 403);
    setCookie(c, localOwnerCookie(config.origin), key, {
      ...cookie,
      maxAge: 400 * 86400,
    });
    return c.redirect("/");
  });
  app.get("/auth/github", (c) => {
    if (config.devAuth) return c.text(localHint, 401);
    const state = randomBytes(32).toString("hex");
    const verifier = randomBytes(32).toString("base64url");
    store.put("meta", {
      ...entity(`oauth:${digest(state)}`),
      value: JSON.stringify({ verifier, expires: Date.now() + 600_000 }),
    });
    setCookie(c, "workspace_oauth", state, { ...cookie, maxAge: 600 });
    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: config.githubClientId!,
      redirect_uri: `${config.origin}/auth/callback`,
      scope: "read:user",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      allow_signup: "false",
    }).toString();
    return c.redirect(url.toString());
  });
  app.get("/auth/callback", async (c) => {
    const state = c.req.query("state");
    const code = c.req.query("code");
    const saved = getCookie(c, "workspace_oauth");
    if (!state || !saved || !code || !secureEqual(state, saved))
      return c.json({ error: "Invalid OAuth state" }, 403);
    const record = store.get("meta", `oauth:${digest(state)}`);
    store.remove("meta", `oauth:${digest(state)}`);
    deleteCookie(c, "workspace_oauth", { path: "/" });
    if (!record || JSON.parse(record.value).expires < Date.now())
      return c.json({ error: "OAuth session expired" }, 403);
    const response = await fetcher(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: config.githubClientId,
          client_secret: config.githubClientSecret,
          code,
          redirect_uri: `${config.origin}/auth/callback`,
          code_verifier: JSON.parse(record.value).verifier,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const token = (await response.json()) as { access_token?: string };
    if (!response.ok || !token.access_token)
      return c.json({ error: "GitHub authorization failed" }, 403);
    const profile = await fetcher("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        Accept: "application/vnd.github+json",
      },
      signal: AbortSignal.timeout(15_000),
    });
    const user = (await profile.json()) as { login?: string };
    if (
      !profile.ok ||
      !user.login ||
      user.login.toLowerCase() !== config.allowedLogin?.toLowerCase()
    )
      return c.json({ error: "This workspace is private" }, 403);
    const session = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(`session:${digest(session)}`),
      value: JSON.stringify({
        login: user.login.toLowerCase(),
        expires: Date.now() + 7 * 86400_000,
      }),
    });
    setCookie(c, "workspace_session", session, {
      ...cookie,
      maxAge: 7 * 86400,
    });
    return c.redirect(config.origin);
  });
  app.post("/auth/logout", (c) => {
    if (c.req.header("origin") !== config.origin)
      return c.json({ error: "Invalid origin" }, 403);
    const token = getCookie(c, "workspace_session");
    if (token) store.remove("meta", `session:${digest(token)}`);
    deleteCookie(c, "workspace_session", { path: "/" });
    return c.json({ ok: true });
  });
}
