import {
  randomBytes,
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { Store, entity } from "./store.ts";

export type AppEnv = { Variables: { owner: string } };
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
/**
 * Previews run untrusted code on sibling or nested hostnames, which may set
 * cookies for a shared parent domain. Browsers refuse a `__Host-` name set
 * that way, so over HTTPS only the host itself can have set one. Plain HTTP
 * keeps the bare name, since browsers differ on the prefix there.
 */
export const hostCookieName = (origin: string, name: string) =>
  new URL(origin).protocol === "https:" ? `__Host-${name}` : name;
/** A sign-in cookie of this installation, read and written under one name. */
export function signInCookie(origin: string, baseName: string) {
  const name = hostCookieName(origin, baseName);
  const options = {
    httpOnly: true,
    secure: new URL(origin).protocol === "https:",
    sameSite: "Lax" as const,
    path: "/",
  };
  return {
    read: (c: Context) => getCookie(c, name),
    /** `maxAge` is in seconds. */
    write: (c: Context, value: string, maxAge: number) =>
      setCookie(c, name, value, { ...options, maxAge }),
    clear: (c: Context) => void deleteCookie(c, name, options),
  };
}
export const sessionCookie = (config: Config) =>
  signInCookie(config.origin, "workspace_session");
/** Lifetime of a one-time local sign-in code; the launcher opens it at once. */
const signInCodeLifetime = 120_000;
/** Hosted logins expire after thirty days without foreground use. */
export const ownerSessionLifetime = 30 * 86400_000;
const ownerSessionSchema = z.object({
  login: z.string(),
  expires: z.number().finite(),
});
type Authentication =
  | { owner: string; reason?: never }
  | {
      owner?: never;
      reason:
        | "cookie_missing"
        | "session_invalid"
        | "session_expired"
        | "owner_changed";
    };
/**
 * Header the preview gateway and doors send with each request from the
 * workbench owner. Its value is the session's WORKBENCH_OWNER_TOKEN, so an
 * application in a preview can recognise its owner without a login of its own.
 */
export const ownerHeader = "x-workbench-owner";
export const previewOwnerToken = (workerToken: string, sessionId: string) =>
  createHmac("sha256", workerToken)
    .update(`preview-owner:${sessionId}`)
    .digest("hex");
export const localHostname = (hostname: string) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ||
  hostname.endsWith(".localhost");
export interface Config {
  origin: string;
  previewOrigin?: string;
  devAuth: boolean;
  /**
   * No owner yet: the workbench serves only the browser setup that creates
   * the owner's GitHub sign-in app and signs them in (server/setup.ts).
   */
  setup?: boolean;
  githubClientId?: string;
  githubClientSecret?: string;
  allowedLogin?: string;
  workerToken?: string;
  /** Lets the operations runner claim its work, and nothing else. */
  runnerToken?: string;
  dataDir: string;
  /**
   * Inside a workbench preview, the value of the owner header that the
   * enclosing workbench sends for its owner (development only).
   */
  previewOwner?: string;
  /** Host where a remote engine publishes preview ports. */
  publishHost?: string;
  /**
   * What keeps this installation current, so the owner can ask it to run:
   * deploy/update.sh on a host, or the local launcher.
   */
  hostUpdates?: "updater" | "launcher";
  /** The local profile turns updates off (AUTO_UPDATE=false). */
  hostUpdatesPaused?: boolean;
  /** The revision of the release this application runs, on a host. */
  hostRevision?: string;
  /** Where a host's release names its tag; by default beside the code. */
  hostVersionFile?: string;
}
// The owner's GitHub sign-in app and login, once set up in the browser.
// Environment variables, when all set, take precedence. Deleting the file
// returns the installation to setup with a new setup code.
const ownerSchema = z.object({
  version: z.literal(1),
  githubClientId: z.string().min(1).max(200),
  githubClientSecret: z.string().min(1).max(500),
  allowedLogin: z
    .string()
    .regex(/^[a-z\d](?:[a-z\d-]{0,38})$/i)
    .optional(),
  githubApp: z
    .object({
      id: z.number().int(),
      slug: z.string().max(100),
      url: z.string().url().max(300),
    })
    .optional(),
});
export type OwnerConfig = z.infer<typeof ownerSchema>;
export const ownerFile = (dataDir: string) => resolve(dataDir, "owner.json");
export function readOwner(dataDir: string): OwnerConfig | undefined {
  const file = ownerFile(dataDir);
  if (!existsSync(file)) return;
  try {
    return ownerSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new Error(
      `${file} is unreadable. Restore it from a backup, or delete it to set up the owner again.`,
    );
  }
}
export function writeOwner(dataDir: string, value: OwnerConfig) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = ownerFile(dataDir),
    temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(ownerSchema.parse(value)), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const origin = env.APP_ORIGIN || "http://localhost:5173";
  if (!["http:", "https:"].includes(new URL(origin).protocol))
    throw new Error("Application origin must use HTTP or HTTPS");
  const devAuth = env.DEV_AUTH === "true";
  if (
    devAuth &&
    (env.NODE_ENV === "production" || !localHostname(new URL(origin).hostname))
  )
    throw new Error("Development authentication is only available locally");
  const dataDir = env.DATA_DIR || "./data";
  const fromEnv = [
    env.GITHUB_CLIENT_ID,
    env.GITHUB_CLIENT_SECRET,
    env.GITHUB_ALLOWED_LOGIN,
  ];
  if (!devAuth && fromEnv.some(Boolean) && !fromEnv.every(Boolean))
    throw new Error(
      "Set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITHUB_ALLOWED_LOGIN together, or none of them to set up the owner in the browser",
    );
  const owner =
    devAuth || fromEnv.every(Boolean) ? undefined : readOwner(dataDir);
  const github = fromEnv.every(Boolean)
    ? {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
        login: env.GITHUB_ALLOWED_LOGIN,
      }
    : {
        clientId: owner?.githubClientId,
        clientSecret: owner?.githubClientSecret,
        login: owner?.allowedLogin,
      };
  const setup = !devAuth && !github.login;
  // The setup code and the sign-in app's secret must not cross the network in the clear.
  if (
    setup &&
    new URL(origin).protocol !== "https:" &&
    !localHostname(new URL(origin).hostname)
  )
    throw new Error(
      "Set up the owner over HTTPS: APP_ORIGIN must use https:// outside localhost",
    );
  const previewOrigin = env.PREVIEW_ORIGIN;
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
    setup,
    githubClientId: github.clientId,
    githubClientSecret: github.clientSecret,
    allowedLogin: github.login,
    workerToken: env.WORKER_TOKEN,
    runnerToken: env.RUNNER_TOKEN,
    dataDir,
    previewOwner: env.WORKBENCH_OWNER_TOKEN || undefined,
    publishHost: env.PUBLISH_HOST || undefined,
    // Every hosted installation has this variable; deploy/update.sh leaves the
    // release's revision in the working directory.
    ...(env.HOST_NOTICE_FILE && {
      hostUpdates: "updater" as const,
      hostRevision: releaseRevision(),
    }),
    // The local launcher sets this one.
    ...(env.LAUNCHER_UPDATES && {
      hostUpdates: "launcher" as const,
      hostUpdatesPaused: env.LAUNCHER_UPDATES === "paused",
    }),
  };
}
function releaseRevision() {
  try {
    const revision = readFileSync(".revision", "utf8").trim();
    return /^[a-f0-9]{7,64}$/.test(revision) ? revision : undefined;
  } catch {
    return undefined;
  }
}
/** The id the owner's records carry, the same one `authenticated` returns. */
export const installationOwner = (config: Config) =>
  config.devAuth ? "local-owner" : config.allowedLogin?.toLowerCase();
export function authentication(
  c: Context,
  store: Store,
  config: Config,
): Authentication {
  if (config.devAuth) {
    const key = getCookie(c, localOwnerCookie(config.origin));
    // An enclosing workbench vouches for its owner; it strips this header
    // from everyone else's requests.
    const vouched = c.req.header(ownerHeader);
    return (key &&
      config.workerToken &&
      secureEqual(key, localOwnerKey(config.workerToken))) ||
      (vouched &&
        config.previewOwner &&
        secureEqual(vouched, config.previewOwner))
      ? { owner: "local-owner" }
      : { reason: key ? "session_invalid" : "cookie_missing" };
  }
  const token = sessionCookie(config).read(c);
  if (!token) return { reason: "cookie_missing" };
  const session = store.get("meta", `session:${digest(token)}`);
  if (!session) return { reason: "session_invalid" };
  let value: z.infer<typeof ownerSessionSchema>;
  try {
    value = ownerSessionSchema.parse(JSON.parse(session.value));
  } catch {
    return { reason: "session_invalid" };
  }
  if (value.expires <= Date.now()) return { reason: "session_expired" };
  if (value.login !== config.allowedLogin?.toLowerCase())
    return { reason: "owner_changed" };
  return { owner: value.login };
}
function authenticated(c: Context, store: Store, config: Config) {
  return authentication(c, store, config).owner;
}
/** Only called after owner authentication and the API's origin check. */
export function renewOwnerSession(c: Context, store: Store, config: Config) {
  if (config.devAuth) return c.json({ ok: true });
  const cookie = sessionCookie(config),
    token = cookie.read(c)!;
  const record = store.require("meta", `session:${digest(token)}`);
  const value = ownerSessionSchema.parse(JSON.parse(record.value));
  // Bound writes during frequent activity; ordinary polling never reaches this route.
  if (value.expires - Date.now() <= ownerSessionLifetime - 5 * 60_000) {
    value.expires = Date.now() + ownerSessionLifetime;
    store.put("meta", { ...record, value: JSON.stringify(value) });
  }
  cookie.write(c, token, Math.floor((value.expires - Date.now()) / 1000));
  return c.json({ ok: true });
}
/** OAuth returns only to this installation, never a supplied external URL. */
function returnPath(value?: string) {
  if (
    !value ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\u0000-\u001f\u007f]/.test(value)
  )
    return "/";
  const url = new URL(value, "https://workbench.invalid");
  return url.origin === "https://workbench.invalid"
    ? url.pathname + url.search + url.hash
    : "/";
}
/** Authenticates a request outside routing, such as a WebSocket upgrade. */
export function authenticatedRequest(
  raw: Request,
  store: Store,
  config: Config,
) {
  const req = {
    raw,
    url: raw.url,
    header: (name: string) => raw.headers.get(name) ?? undefined,
  };
  return authenticated({ req } as unknown as Context, store, config);
}
/** A verified preview proxy supplies the browser's public origin. */
export function validOwnerOrigin(headers: Headers, config: Config) {
  const origin = headers.get("origin");
  if (origin === config.origin) return true;
  const vouched = headers.get(ownerHeader);
  return !!(
    config.devAuth &&
    config.previewOwner &&
    vouched &&
    secureEqual(vouched, config.previewOwner) &&
    origin &&
    origin ===
      `${headers.get("x-forwarded-proto")}://${headers.get("x-forwarded-host")}`
  );
}
export function installAuth(
  app: Hono<AppEnv>,
  store: Store,
  config: Config,
  fetcher = fetch,
  /**
   * During setup, whether this browser holds a valid setup session; if so,
   * the GitHub login it signs in with becomes the owner.
   */
  claim?: (c: Context, login: string) => boolean,
) {
  const loginCookie = sessionCookie(config),
    oauthCookie = signInCookie(config.origin, "workspace_oauth");
  const localHint =
    "Open the workspace with npm run local:open; it signs this browser in.";
  // The launcher asks for a one-time code and opens the browser with it, so
  // the owner key never appears in a link, a terminal or a process list.
  app.post("/auth/local/code", (c) => {
    if (!config.devAuth || !authenticated(c, store, config))
      return c.json({ error: "Owner authentication required" }, 401);
    if (c.req.header("origin") !== config.origin)
      return c.json({ error: "Invalid origin" }, 403);
    const code = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(`sign-in:${digest(code)}`),
      value: JSON.stringify({ expires: Date.now() + signInCodeLifetime }),
    });
    return c.json({ url: `${config.origin}/auth/local?code=${code}` });
  });
  app.get("/auth/local", (c) => {
    const code = c.req.query("code");
    const record = code && store.get("meta", `sign-in:${digest(code)}`);
    if (record) store.remove("meta", `sign-in:${digest(code)}`);
    if (
      !config.devAuth ||
      !config.workerToken ||
      !record ||
      JSON.parse(record.value).expires < Date.now()
    )
      return c.text(localHint, 403);
    setCookie(
      c,
      localOwnerCookie(config.origin),
      localOwnerKey(config.workerToken),
      {
        httpOnly: true,
        secure: config.origin.startsWith("https:"),
        sameSite: "Lax",
        path: "/",
        maxAge: 400 * 86400,
      },
    );
    return c.redirect("/");
  });
  app.get("/auth/github", (c) => {
    if (config.devAuth) return c.text(localHint, 401);
    if (!config.githubClientId) return c.redirect("/setup");
    const state = randomBytes(32).toString("hex");
    const verifier = randomBytes(32).toString("base64url");
    store.put("meta", {
      ...entity(`oauth:${digest(state)}`),
      value: JSON.stringify({
        verifier,
        expires: Date.now() + 600_000,
        returnTo: returnPath(c.req.query("returnTo")),
      }),
    });
    oauthCookie.write(c, state, 600);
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
    const saved = oauthCookie.read(c);
    if (!state || !saved || !code || !secureEqual(state, saved))
      return c.json({ error: "Invalid OAuth state" }, 403);
    const record = store.get("meta", `oauth:${digest(state)}`);
    store.remove("meta", `oauth:${digest(state)}`);
    oauthCookie.clear(c);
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
      (user.login.toLowerCase() !== config.allowedLogin?.toLowerCase() &&
        !(!config.allowedLogin && claim?.(c, user.login)))
    )
      return c.json({ error: "This workspace is private" }, 403);
    const session = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(`session:${digest(session)}`),
      value: JSON.stringify({
        login: user.login.toLowerCase(),
        expires: Date.now() + ownerSessionLifetime,
      }),
    });
    loginCookie.write(c, session, ownerSessionLifetime / 1000);
    return c.redirect(
      config.origin + returnPath(JSON.parse(record.value).returnTo),
    );
  });
  app.post("/auth/logout", (c) => {
    if (c.req.header("origin") !== config.origin)
      return c.json({ error: "Invalid origin" }, 403);
    const token = loginCookie.read(c);
    if (token) store.remove("meta", `session:${digest(token)}`);
    loginCookie.clear(c);
    return c.json({ ok: true });
  });
}
