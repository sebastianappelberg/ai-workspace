// First-run setup of a hosted installation, entirely in the browser. Until an
// owner exists the workbench serves only this flow. Whoever holds the setup
// code the host wrote creates the owner's GitHub sign-in app through GitHub's
// manifest flow and signs in with it, which makes that login the owner.
// Hostnames appear in certificate transparency logs within minutes, so the
// first visitor must never become the owner without the code.
import { randomBytes, randomInt } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import type { Context, Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import { Store, entity } from "./store.ts";
import {
  digest,
  readOwner,
  secureEqual,
  writeOwner,
  type AppEnv,
  type Config,
} from "./auth.ts";

export const setupCodeFile = (dataDir: string) =>
  resolve(dataDir, "setup-code");
const alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const normalized = (code: string) =>
  code.toUpperCase().replace(/[^A-Z0-9]/g, "");
/**
 * Writes the setup code once, readable only by the application's account
 * and root, and returns where it is. It is never logged.
 */
export function ensureSetupCode(dataDir: string) {
  const file = setupCodeFile(dataDir);
  if (!existsSync(file)) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const characters = Array.from(
      { length: 24 },
      () => alphabet[randomInt(alphabet.length)],
    ).join("");
    writeFileSync(file, `${characters.match(/.{4}/g)!.join("-")}\n`, {
      mode: 0o600,
      flag: "wx",
    });
  }
  return file;
}
function setupCode(dataDir: string) {
  try {
    return normalized(readFileSync(setupCodeFile(dataDir), "utf8"));
  } catch {
    return undefined;
  }
}

const sessionLifetime = 3600_000;
const cookieName = "workspace_setup";
/** GitHub App names are unique on GitHub and at most 34 characters long. */
export function appName(origin: string) {
  return `Workspace ${new URL(origin).hostname}`.slice(0, 34);
}
/**
 * A private app that only signs the owner in: no permissions, no webhook and
 * no installation. Repository access stays with Connect GitHub.
 */
export function appManifest(origin: string) {
  return {
    name: appName(origin),
    url: origin,
    redirect_url: `${origin}/auth/setup/github`,
    callback_urls: [`${origin}/auth/callback`],
    public: false,
    request_oauth_on_install: false,
    default_permissions: {},
    hook_attributes: { url: `${origin}/`, active: false },
  };
}

export function installSetup(
  app: Hono<AppEnv>,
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
  const key = (token: string) => `setup:${digest(token)}`;
  /** This browser's setup session, while setup lasts. */
  const current = (c: Context) => {
    const token = getCookie(c, cookieName);
    const record = config.setup && token && store.get("meta", key(token));
    if (!record) return;
    const value = JSON.parse(record.value) as {
      expires: number;
      state?: string;
    };
    return value.expires > Date.now() ? { token: token!, value } : undefined;
  };
  // Guessing the code is hopeless; this keeps scripted attempts cheap to ignore.
  let failures: number[] = [];
  const sameOrigin = (c: Context) => c.req.header("origin") === config.origin;

  app.get("/api/setup", (c) => {
    if (!config.setup) return c.json({ setup: false });
    const owner = readOwner(config.dataDir);
    return c.json({
      setup: true,
      claimed: !!current(c),
      app: config.githubClientId
        ? { slug: owner?.githubApp?.slug, url: owner?.githubApp?.url }
        : undefined,
      appName: appName(config.origin),
    });
  });
  app.post("/api/setup/claim", async (c) => {
    if (!config.setup)
      return c.json({ error: "This workspace is already set up" }, 409);
    if (!sameOrigin(c)) return c.json({ error: "Invalid origin" }, 403);
    failures = failures.filter((at) => at > Date.now() - 600_000);
    if (failures.length >= 10)
      return c.json(
        { error: "Too many incorrect codes. Wait a few minutes and retry." },
        429,
      );
    const { code } = z
      .object({ code: z.string().max(200) })
      .parse(await c.req.json());
    const expected = setupCode(config.dataDir);
    if (!expected || !secureEqual(normalized(code), expected)) {
      failures.push(Date.now());
      return c.json({ error: "That setup code is not correct" }, 403);
    }
    const token = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(key(token)),
      value: JSON.stringify({ expires: Date.now() + sessionLifetime }),
    });
    setCookie(c, cookieName, token, {
      ...cookie,
      maxAge: sessionLifetime / 1000,
    });
    return c.json({ ok: true });
  });
  // The browser posts the manifest to GitHub itself; GitHub returns to
  // /auth/setup/github with a code for the new app's credentials.
  app.post("/api/setup/github-app", async (c) => {
    const session = current(c);
    if (!session) return c.json({ error: "Enter the setup code first" }, 401);
    if (!sameOrigin(c)) return c.json({ error: "Invalid origin" }, 403);
    const { organization } = z
      .object({
        organization: z
          .string()
          .trim()
          .regex(/^[a-z\d](?:[a-z\d-]{0,38})$/i)
          .optional()
          .or(z.literal("").transform(() => undefined)),
      })
      .parse(await c.req.json());
    const state = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(key(session.token)),
      value: JSON.stringify({ ...session.value, state }),
    });
    const base = organization
      ? `https://github.com/organizations/${organization}/settings/apps/new`
      : "https://github.com/settings/apps/new";
    return c.json({
      action: `${base}?state=${state}`,
      manifest: JSON.stringify(appManifest(config.origin)),
    });
  });
  app.get("/auth/setup/github", async (c) => {
    const session = current(c);
    const state = c.req.query("state"),
      code = c.req.query("code");
    if (
      !session?.value.state ||
      !state ||
      !secureEqual(state, session.value.state)
    )
      return c.redirect("/setup?error=expired");
    store.put("meta", {
      ...entity(key(session.token)),
      value: JSON.stringify({ expires: session.value.expires }),
    });
    if (!code || !/^[\w-]{1,100}$/.test(code))
      return c.redirect("/setup?error=github-app");
    let created: {
      id?: number;
      slug?: string;
      html_url?: string;
      client_id?: string;
      client_secret?: string;
    };
    try {
      const response = await fetcher(
        `https://api.github.com/app-manifests/${code}/conversions`,
        {
          method: "POST",
          headers: { Accept: "application/vnd.github+json" },
          signal: AbortSignal.timeout(15_000),
        },
      );
      created = response.ok ? await response.json() : {};
    } catch {
      created = {};
    }
    if (
      typeof created.client_id !== "string" ||
      typeof created.client_secret !== "string" ||
      typeof created.id !== "number" ||
      typeof created.slug !== "string" ||
      typeof created.html_url !== "string"
    )
      return c.redirect("/setup?error=github-app");
    // The app's private key and webhook secret are not needed and not kept.
    writeOwner(config.dataDir, {
      version: 1,
      githubClientId: created.client_id,
      githubClientSecret: created.client_secret,
      githubApp: { id: created.id, slug: created.slug, url: created.html_url },
    });
    config.githubClientId = created.client_id;
    config.githubClientSecret = created.client_secret;
    return c.redirect("/auth/github");
  });
  /** Completes setup when this browser's setup session signs in. */
  return function claim(c: Context, login: string) {
    if (!current(c) || !config.githubClientId || !config.githubClientSecret)
      return false;
    const owner = readOwner(config.dataDir);
    writeOwner(config.dataDir, {
      ...owner,
      version: 1,
      githubClientId: config.githubClientId,
      githubClientSecret: config.githubClientSecret,
      allowedLogin: login.toLowerCase(),
    });
    config.allowedLogin = login.toLowerCase();
    config.setup = false;
    rmSync(setupCodeFile(config.dataDir), { force: true });
    store.db
      .prepare("DELETE FROM records WHERE kind='meta' AND id LIKE 'setup:%'")
      .run();
    deleteCookie(c, cookieName, { path: "/" });
    return true;
  };
}
