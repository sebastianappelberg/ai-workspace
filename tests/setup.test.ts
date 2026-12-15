import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  statSync,
  mkdtempDisposableSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { ownerFile, readConfig, writeOwner } from "../server/auth.ts";
import {
  appManifest,
  appName,
  ensureSetupCode,
  setupCodeFile,
} from "../server/setup.ts";
import type { Gateway } from "../server/gateway.ts";

const origin = "https://work.example.com";
const gateway: Gateway = { call: async () => ({ ok: true }) };
function hosted(dataDir: string, env: NodeJS.ProcessEnv = {}) {
  return readConfig({
    APP_ORIGIN: origin,
    PREVIEW_ORIGIN: "https://preview.example.com",
    DATA_DIR: dataDir,
    WORKER_TOKEN: "worker-test-secret",
    NODE_ENV: "production",
    ...env,
  });
}
/**
 * A browser: keeps the cookies the workbench sets, and sends any others, such
 * as ones a preview set on a shared parent domain, before them.
 */
function browser(app: ReturnType<typeof createApp>, others: string[] = []) {
  const jar = new Map<string, string>();
  return async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const sent = [
      ...others,
      ...[...jar].map(([name, value]) => `${name}=${value}`),
    ];
    if (sent.length) headers.set("cookie", sent.join("; "));
    if (init.method && init.method !== "GET") headers.set("origin", origin);
    const response = await app.request(`${origin}${path}`, {
      ...init,
      headers,
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(";");
      const [name, value] = pair.split("=");
      if (attributes.some((a) => /max-age=0\b/i.test(a.trim())) || !value)
        jar.delete(name.trim());
      else jar.set(name.trim(), value);
    }
    return response;
  };
}
const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
/** GitHub's manifest conversion, token exchange and profile. */
function github(login = "Owner-Login") {
  const calls: string[] = [];
  const fetcher = (async (url: string | URL) => {
    const href = String(url);
    calls.push(href);
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (
      href === "https://api.github.com/app-manifests/manifest-code/conversions"
    )
      return json({
        id: 42,
        slug: "workspace-work-example-com",
        html_url: "https://github.com/apps/workspace-work-example-com",
        client_id: "Iv23fixture",
        client_secret: "fixture-client-secret",
        pem: "fixture-private-key",
        webhook_secret: null,
      });
    if (href === "https://github.com/login/oauth/access_token")
      return json({ access_token: "fixture-user-token" });
    if (href === "https://api.github.com/user") return json({ login });
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  return { fetcher, calls };
}

test("a hosted installation without an owner starts in setup, over HTTPS only", () => {
  using dataDirDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-setup-"),
  );
  const dataDir = dataDirDir.path;
  const config = hosted(dataDir);
  assert.equal(config.setup, true);
  assert.equal(config.allowedLogin, undefined);
  assert.throws(
    () => hosted(dataDir, { APP_ORIGIN: "http://work.example.com" }),
    /HTTPS/,
  );
  assert.equal(
    hosted(dataDir, { APP_ORIGIN: "http://localhost:3000" }).setup,
    true,
  );
  assert.throws(
    () => hosted(dataDir, { GITHUB_CLIENT_ID: "only-one" }),
    /together/,
  );
  const fromEnv = hosted(dataDir, {
    GITHUB_CLIENT_ID: "id",
    GITHUB_CLIENT_SECRET: "secret",
    GITHUB_ALLOWED_LOGIN: "someone",
  });
  assert.equal(fromEnv.setup, false);
  assert.equal(fromEnv.allowedLogin, "someone");
  writeOwner(dataDir, {
    version: 1,
    githubClientId: "stored-id",
    githubClientSecret: "stored-secret",
    allowedLogin: "owner",
  });
  const stored = hosted(dataDir);
  assert.equal(stored.setup, false);
  assert.equal(stored.githubClientId, "stored-id");
  assert.equal(stored.allowedLogin, "owner");
  assert.equal(statSync(ownerFile(dataDir)).mode & 0o777, 0o600);
  assert.equal(
    readConfig({ DEV_AUTH: "true", DATA_DIR: dataDir }).setup,
    false,
  );
});

test("the setup code holder creates the sign-in app on GitHub and becomes the owner by signing in", async () => {
  using dataDirDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-setup-"),
  );
  const dataDir = dataDirDir.path;
  const config = hosted(dataDir);
  const code = readFileSync(ensureSetupCode(dataDir), "utf8").trim();
  assert.match(code, /^([A-Z2-9]{4}-){5}[A-Z2-9]{4}$/);
  assert.equal(statSync(setupCodeFile(dataDir)).mode & 0o777, 0o600);
  // A second start keeps the code the installer already showed.
  ensureSetupCode(dataDir);
  assert.equal(readFileSync(setupCodeFile(dataDir), "utf8").trim(), code);
  const { fetcher, calls } = github();
  const app = createApp(
    new Store(),
    config,
    gateway,
    undefined,
    undefined,
    fetcher,
  );
  const owner = browser(app),
    stranger = browser(app);

  // Nothing but setup is served, and nobody is signed in.
  assert.equal((await owner("/api/state")).status, 503);
  assert.deepEqual(await (await owner("/api/setup")).json(), {
    setup: true,
    claimed: false,
    appName: appName(origin),
  });
  assert.equal((await owner("/api/setup/github-app", post({}))).status, 401);
  assert.equal(
    (await owner("/api/setup/claim", post({ code: "WRONG-CODE" }))).status,
    403,
  );
  // Codes are accepted however they are typed.
  const typed = code.toLowerCase().replaceAll("-", " ");
  assert.equal(
    (await owner("/api/setup/claim", post({ code: typed }))).status,
    200,
  );
  assert.equal((await (await owner("/api/setup")).json()).claimed, true);
  assert.equal((await (await stranger("/api/setup")).json()).claimed, false);

  // The browser posts a permissionless private app manifest to GitHub.
  const created = await (
    await owner("/api/setup/github-app", post({ organization: "" }))
  ).json();
  const state = new URL(created.action).searchParams.get("state");
  assert.match(
    created.action,
    /^https:\/\/github\.com\/settings\/apps\/new\?state=[a-f0-9]{64}$/,
  );
  assert.deepEqual(JSON.parse(created.manifest), appManifest(origin));
  assert.deepEqual(JSON.parse(created.manifest).default_permissions, {});
  assert.equal(JSON.parse(created.manifest).public, false);
  const org = await (
    await owner("/api/setup/github-app", post({ organization: "my-org" }))
  ).json();
  assert.match(
    org.action,
    /^https:\/\/github\.com\/organizations\/my-org\/settings\/apps\/new\?state=/,
  );
  // Only the latest request's state is accepted, once.
  const latest = new URL(org.action).searchParams.get("state");
  assert.equal(
    (
      await owner(`/auth/setup/github?code=manifest-code&state=${state}`)
    ).headers.get("location"),
    "/setup?error=expired",
  );
  const again = await (await owner("/api/setup/github-app", post({}))).json();
  const fresh = new URL(again.action).searchParams.get("state");
  assert.notEqual(fresh, latest);
  const returned = await owner(
    `/auth/setup/github?code=manifest-code&state=${fresh}`,
  );
  assert.equal(returned.status, 302);
  assert.equal(returned.headers.get("location"), "/auth/github");
  const saved = JSON.parse(readFileSync(ownerFile(dataDir), "utf8"));
  assert.equal(saved.githubClientId, "Iv23fixture");
  assert.equal(saved.githubClientSecret, "fixture-client-secret");
  assert.equal(saved.allowedLogin, undefined);
  assert.ok(!JSON.stringify(saved).includes("fixture-private-key"));
  assert.equal(
    (await (await owner("/api/setup")).json()).app.slug,
    "workspace-work-example-com",
  );

  // Someone without the setup session cannot take the workspace by signing in first.
  const sign = async (who: typeof owner) => {
    const start = await who("/auth/github");
    const authorize = new URL(start.headers.get("location")!);
    assert.equal(
      authorize.origin + authorize.pathname,
      "https://github.com/login/oauth/authorize",
    );
    assert.equal(authorize.searchParams.get("client_id"), "Iv23fixture");
    return who(
      `/auth/callback?code=user-code&state=${authorize.searchParams.get("state")}`,
    );
  };
  assert.equal((await sign(stranger)).status, 403);
  assert.equal(config.setup, true);

  const signedIn = await sign(owner);
  assert.equal(signedIn.status, 302);
  assert.equal(config.setup, false);
  assert.equal(config.allowedLogin, "owner-login");
  assert.equal(
    JSON.parse(readFileSync(ownerFile(dataDir), "utf8")).allowedLogin,
    "owner-login",
  );
  assert.ok(!existsSync(setupCodeFile(dataDir)));
  assert.equal((await owner("/api/state")).status, 200);
  assert.equal((await stranger("/api/state")).status, 401);
  assert.deepEqual(await (await owner("/api/setup")).json(), {
    setup: false,
  });
  assert.equal((await owner("/api/setup/claim", post({ code }))).status, 409);
  assert.ok(calls.includes("https://api.github.com/user"));
  // A restart reads the stored owner and starts normally.
  const restarted = hosted(dataDir);
  assert.equal(restarted.setup, false);
  assert.equal(restarted.allowedLogin, "owner-login");
});

test("setup completes in a browser carrying cookies a preview planted under the old names", async () => {
  using dataDirDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-setup-"),
  );
  const dataDir = dataDirDir.path;
  const config = hosted(dataDir);
  const code = readFileSync(ensureSetupCode(dataDir), "utf8").trim();
  const { fetcher } = github();
  const app = createApp(
    new Store(),
    config,
    gateway,
    undefined,
    undefined,
    fetcher,
  );
  const owner = browser(app, [
    "workspace_setup=injected",
    "workspace_oauth=injected",
    "workspace_session=injected",
  ]);
  const claimed = await owner("/api/setup/claim", post({ code }));
  const line = claimed.headers.get("set-cookie")!;
  assert.match(line, /^__Host-workspace_setup=[a-f0-9]{64}; .*Path=\//);
  assert.match(line, /; HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(line, /Domain/i);
  assert.equal((await (await owner("/api/setup")).json()).claimed, true);
  // The old name does not carry a setup session, even with its real token.
  const token = /=([a-f0-9]{64})/.exec(line)![1];
  const old = browser(app, [`workspace_setup=${token}`]);
  assert.equal((await (await old("/api/setup")).json()).claimed, false);

  const created = await (await owner("/api/setup/github-app", post({}))).json();
  const made = new URL(created.action).searchParams.get("state");
  await owner(`/auth/setup/github?code=manifest-code&state=${made}`);
  const start = await owner("/auth/github");
  const state = new URL(start.headers.get("location")!).searchParams.get(
    "state",
  );
  const signedIn = await owner(`/auth/callback?code=user-code&state=${state}`);
  assert.equal(signedIn.status, 302);
  assert.ok(
    signedIn.headers
      .getSetCookie()
      .some((x) => /^__Host-workspace_setup=; Max-Age=0; .*Secure/.test(x)),
  );
  assert.equal(config.allowedLogin, "owner-login");
  assert.equal((await owner("/api/state")).status, 200);
});

test("repeated wrong setup codes are refused for a while", async () => {
  using dataDirDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-setup-"),
  );
  const dataDir = dataDirDir.path;
  const config = hosted(dataDir);
  const code = readFileSync(ensureSetupCode(dataDir), "utf8").trim();
  const app = createApp(new Store(), config, gateway);
  const guess = browser(app);
  for (let i = 0; i < 10; i++)
    assert.equal(
      (await guess("/api/setup/claim", post({ code: `WRONG-${i}` }))).status,
      403,
    );
  assert.equal((await guess("/api/setup/claim", post({ code }))).status, 429);
  // Cross-site pages cannot submit codes for the owner.
  const crossSite = await app.request(`${origin}/api/setup/claim`, {
    ...post({ code }),
    headers: {
      "content-type": "application/json",
      origin: "https://evil.example",
    },
  });
  assert.equal(crossSite.status, 403);
});

test("a failed GitHub app conversion returns to setup without storing anything", async () => {
  using dataDirDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-setup-"),
  );
  const dataDir = dataDirDir.path;
  const config = hosted(dataDir);
  const code = readFileSync(ensureSetupCode(dataDir), "utf8").trim();
  const { fetcher } = github();
  const app = createApp(
    new Store(),
    config,
    gateway,
    undefined,
    undefined,
    fetcher,
  );
  const owner = browser(app);
  await owner("/api/setup/claim", post({ code }));
  const created = await (await owner("/api/setup/github-app", post({}))).json();
  const state = new URL(created.action).searchParams.get("state");
  const back = await owner(`/auth/setup/github?code=other-code&state=${state}`);
  assert.equal(back.headers.get("location"), "/setup?error=github-app");
  assert.ok(!existsSync(ownerFile(dataDir)));
  assert.equal(config.githubClientId, undefined);
  assert.equal((await owner("/auth/github")).headers.get("location"), "/setup");
});
