import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import {
  createApp,
  previewAccess,
  previewHost,
  previewTarget,
} from "../server/app.ts";
import { digest, localOwnerKey, validOwnerOrigin } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import { config } from "./fixtures.ts";
import { setup, ownerCookie } from "./api-fixture.ts";

test("owner mutations require origin and worker routes require a distinct credential", async (t) => {
  const { request } = setup(t);
  assert.equal(
    (
      await request(
        "/api/projects",
        "POST",
        { name: "X" },
        { origin: "http://evil.example" },
      )
    ).status,
    403,
  );
  assert.equal((await request("/api/worker/claim", "POST", {})).status, 401);
  assert.equal(
    (
      await request(
        "/api/worker/claim",
        "POST",
        {},
        { Authorization: "Bearer worker-test-secret" },
      )
    ).status,
    200,
  );
});

test("cross-owner reads and writes are hidden, cross-project docs are rejected", async (t) => {
  const { request, domain, session } = setup(t);
  const p = domain.createProject("other-owner", "Secret");
  const s = domain.createSession("other-owner", {
    projectId: p.id,
    prompt: "Private",
    requestId: "private",
  });
  assert.equal((await request(`/api/sessions/${s.id}`)).status, 404);
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        contextDocumentIds: ["unknown"],
      })
    ).status,
    400,
  );
});

test("preview tokens bind a session and port, expire, and use separate hosts", async (t) => {
  const { request, session, store, app, runOperations } = setup(t);
  await request(`/api/sessions/${session.id}/environment/prepare`, "POST");
  await runOperations();
  const r = await request(`/api/sessions/${session.id}/preview`, "POST", {
      port: 5173,
    }),
    v = await r.json();
  const u = new URL(v.url),
    token = u.searchParams.get("token")!;
  assert.notEqual(u.hostname, new URL(config.origin).hostname);
  assert.equal(previewAccess(store, session.id, 5173, token), "owner");
  assert.equal(previewAccess(store, "other", 5173, token), false);
  assert.equal(previewAccess(store, session.id, 9999, token), false);
  const exchange = await app.request(u.toString());
  assert.equal(exchange.status, 302);
  const cookie = exchange.headers.get("set-cookie")!;
  assert.match(cookie, /SameSite=None/i);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /Partitioned/);
  // The address works once; the cookie it became is what keeps access.
  assert.equal(previewAccess(store, session.id, 5173, token), false);
  assert.equal((await app.request(u.toString())).status, 403);
  const kept = /workbench_preview=([a-f0-9]+)/.exec(cookie)![1];
  assert.notEqual(kept, token);
  assert.equal(previewAccess(store, session.id, 5173, kept), "owner");
  store.put("meta", {
    ...store.require("meta", `preview:${digest(kept)}`),
    value: JSON.stringify({ sessionId: session.id, port: 5173, expires: 0 }),
  });
  assert.equal(previewAccess(store, session.id, 5173, kept), false);
});

test("development authentication never permits a preview to call workspace APIs", async (t) => {
  const { app, session } = setup(t);
  const u = previewHost(config, session.id, 5173);
  u.pathname = "/api/state";
  const r = await app.request(u.toString());
  assert.ok([403, 404].includes(r.status));
});

test("local development trusts the launcher's owner cookie, never a localhost Host header", async (t) => {
  const { app } = setup(t);
  const state = (headers: Record<string, string> = {}) =>
    app.request(config.origin + "/api/state", { headers });
  assert.equal((await state({ host: "localhost:3080" })).status, 401);
  // Browsers share cookies across ports, so another port's key is not accepted.
  assert.equal(
    (
      await state({
        cookie: `workbench_local_3999=${localOwnerKey(config.workerToken!)}`,
      })
    ).status,
    401,
  );
  // The owner key itself is no sign-in address.
  assert.equal(
    (
      await app.request(
        `${config.origin}/auth/local?key=${localOwnerKey(config.workerToken!)}`,
      )
    ).status,
    403,
  );
  // Only the owner gets a one-time code, and only from the workspace origin.
  const code = (headers: Record<string, string>) =>
    app.request(config.origin + "/auth/local/code", {
      method: "POST",
      headers,
    });
  assert.equal((await code({ origin: config.origin })).status, 401);
  assert.equal(
    (await code({ cookie: ownerCookie, origin: "http://evil.example" })).status,
    403,
  );
  const { url } = await (
    await code({ cookie: ownerCookie, origin: config.origin })
  ).json();
  assert.ok(!url.includes(localOwnerKey(config.workerToken!)));
  const signIn = await app.request(url);
  assert.equal(signIn.status, 302);
  const cookie = signIn.headers.get("set-cookie")!;
  assert.match(cookie, /^workbench_local_3080=[a-f0-9]{64};.*HttpOnly/);
  assert.equal((await state({ cookie: cookie.split(";")[0] })).status, 200);
  assert.equal((await app.request(url)).status, 403);
});

test("inside a workbench preview, the enclosing workbench's owner header signs in", async (t) => {
  const { store } = setup(t);
  const vouched = createApp(store, {
    ...config,
    previewOwner: "session-owner",
  });
  const state = (headers: Record<string, string> = {}) =>
    vouched.request(config.origin + "/api/state", { headers });
  assert.equal(
    (await state({ "x-workbench-owner": "session-owner" })).status,
    200,
  );
  assert.equal((await state({ "x-workbench-owner": "guess" })).status, 401);
  const publicOrigin = "http://s-session-p-3080.preview.localhost:3080";
  const forwarded = {
    origin: publicOrigin,
    "x-forwarded-host": new URL(publicOrigin).host,
    "x-forwarded-proto": "http",
  };
  const createProject = (headers: Record<string, string>) =>
    vouched.request(config.origin + "/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ name: "Embedded project" }),
    });
  assert.equal(
    (
      await createProject({
        ...forwarded,
        "x-workbench-owner": "session-owner",
      })
    ).status,
    201,
  );
  assert.equal(
    (await createProject({ ...forwarded, "x-workbench-owner": "guess" }))
      .status,
    401,
  );
  assert.equal(
    (await createProject({ ...forwarded, cookie: ownerCookie })).status,
    403,
  );
  assert.equal(
    (
      await createProject({
        ...forwarded,
        origin: "http://evil.example",
        "x-workbench-owner": "session-owner",
      })
    ).status,
    403,
  );
  // Terminals use the same origin check with the forwarded handshake headers.
  assert.equal(
    validOwnerOrigin(
      new Headers({ ...forwarded, "x-workbench-owner": "session-owner" }),
      { ...config, previewOwner: "session-owner" },
    ),
    true,
  );
  // Without an enclosing workbench the header means nothing.
  const { app } = setup(t);
  assert.equal(
    (
      await app.request(config.origin + "/api/state", {
        headers: { "x-workbench-owner": "" },
      })
    ).status,
    401,
  );
});

test("open in tab sends the owner through the workbench to the session's own address", async (t) => {
  const { store, session, request } = setup(t);
  const home = `http://s-${session.id}.localhost:41000`;
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "ready",
    services: [{ port: 5173, target: "http://127.0.0.1:12345", url: home }],
  });
  const open = (query: string) =>
    request(`/api/sessions/${session.id}/preview/open?port=5173${query}`);
  const r = await open("");
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get("location")!);
  assert.equal(to.origin, home);
  assert.equal(to.pathname, "/__auth");
  assert.equal(to.searchParams.get("to"), "/");
  const token = to.searchParams.get("token")!;
  assert.equal(previewAccess(store, session.id, 5173, token), "owner");
  // The address the owner was heading to, subdomains included, survives.
  const deep = await open(
    `&to=${encodeURIComponent(`http://preview.s-${session.id}.localhost:41000/a?b=1`)}`,
  );
  const back = new URL(deep.headers.get("location")!);
  assert.equal(back.host, `preview.s-${session.id}.localhost:41000`);
  assert.equal(back.searchParams.get("to"), "/a?b=1");
  for (const elsewhere of [
    "http://evil.example:41000/",
    `http://s-${session.id}.localhost.evil.example:41000/`,
    `http://s-${session.id}.localhost:41001/`,
  ])
    assert.equal(
      (await open(`&to=${encodeURIComponent(elsewhere)}`)).status,
      400,
    );
  assert.equal(
    (
      await request(
        `/api/sessions/${session.id}/preview/open?port=5173`,
        "GET",
        undefined,
        { cookie: "" },
      )
    ).status,
    401,
  );
  // Without a local address, the tab opens through the gateway.
  store.put("environments", {
    ...store.require("environments", session.id),
    services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
  });
  const gateway = new URL((await open("")).headers.get("location")!);
  assert.equal(gateway.origin, previewHost(config, session.id, 5173).origin);
  assert.equal(
    previewAccess(store, session.id, 5173, gateway.searchParams.get("token")!),
    "owner",
  );
  store.put("environments", {
    ...store.require("environments", session.id),
    services: [{ port: 5173, target: "http://127.0.0.1:12345", url: home }],
  });
  // Whoever holds a port the door couldn't open gets no owner grant.
  const closed = createApp(store, config, undefined, undefined, () => false);
  const direct = await closed.request(
    `${config.origin}/api/sessions/${session.id}/preview/open?port=5173`,
    { headers: { cookie: ownerCookie } },
  );
  assert.equal(direct.headers.get("location"), `${home}/`);
  // A share link is a visitor's, reusable until it expires.
  const share = await (
    await request(`/api/sessions/${session.id}/preview/share`, "POST", {
      port: 5173,
    })
  ).json();
  const link = new URL(share.url);
  assert.equal(link.origin, home);
  assert.equal(
    previewAccess(store, session.id, 5173, link.searchParams.get("token")!),
    "visitor",
  );
});

test("hosted preview tabs and shares use the HTTPS gateway even with local engine addresses", async (t) => {
  const { store, session, gateway } = setup(t);
  const hosted: Config = {
    ...config,
    origin: "https://work.example.com",
    previewOrigin: "https://preview.example.com",
    devAuth: false,
    allowedLogin: "local-owner",
  };
  store.put("meta", {
    ...entity(`session:${digest("hosted-owner")}`),
    value: JSON.stringify({
      login: "local-owner",
      expires: Date.now() + 60_000,
    }),
  });
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "ready",
    services: [
      {
        port: 5173,
        target: "http://127.0.0.1:12345",
        url: `http://s-${session.id}.localhost:41000`,
      },
    ],
  });
  const app = createApp(store, hosted, gateway);
  const headers = {
    cookie: "__Host-workspace_session=hosted-owner",
    origin: hosted.origin,
  };
  const open = `${hosted.origin}/api/sessions/${session.id}/preview/open?port=5173`;
  assert.equal((await app.request(open)).status, 401);
  const response = await app.request(open, { headers });
  assert.equal(response.status, 302);
  const entry = new URL(response.headers.get("location")!);
  assert.equal(entry.origin, previewHost(hosted, session.id, 5173).origin);
  assert.equal(entry.protocol, "https:");
  assert.equal(entry.pathname, "/__auth");
  const token = entry.searchParams.get("token")!;
  assert.equal(previewAccess(store, session.id, 5173, token), "owner");
  assert.equal(previewAccess(store, "other-session", 5173, token), false);
  assert.equal(previewAccess(store, session.id, 3000, token), false);
  const admitted = await app.request(entry);
  assert.equal(admitted.status, 302);
  const kept = admitted.headers.get("set-cookie")!;
  assert.match(kept, /^__Host-workbench_preview=[a-f0-9]{64}; .*Path=\//);
  assert.match(kept, /; HttpOnly; Secure; SameSite=None; Partitioned/);
  assert.doesNotMatch(kept, /Domain/i);
  assert.equal((await app.request(entry)).status, 403);
  const share = await app.request(
    `${hosted.origin}/api/sessions/${session.id}/preview/share`,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ port: 5173 }),
    },
  );
  assert.equal(share.status, 200);
  const link = new URL((await share.json()).url);
  assert.equal(link.origin, entry.origin);
  const visitor = link.searchParams.get("token")!;
  assert.equal(previewAccess(store, session.id, 5173, visitor), "visitor");
  assert.equal((await app.request(link)).status, 302);
  assert.equal((await app.request(link)).status, 302);
  // A local launcher opened through a remote hostname must also avoid
  // redirecting that browser to its own localhost.
  const local = createApp(store, config, gateway);
  const forwarded = await local.request(open, {
    headers: { cookie: ownerCookie },
  });
  assert.equal(
    new URL(forwarded.headers.get("location")!).origin,
    previewHost(config, session.id, 5173).origin,
  );
});

test("the preview gateway proxies only to published loopback or engine ports", () => {
  assert.equal(previewTarget("http://127.0.0.1:41000", config), true);
  assert.equal(previewTarget("http://engine:41000", config), false);
  assert.equal(previewTarget("http://169.254.169.254:80", config), false);
  assert.equal(
    previewTarget("http://engine:41000", { ...config, publishHost: "engine" }),
    true,
  );
  assert.equal(previewTarget("http://127.0.0.1:41000/path", config), false);
});

test("an authentication failure shows a notice until a later success, however many runs came before", async (t) => {
  const { store, project, session, request } = setup(t);
  const run = (status: "succeeded" | "failed", error?: string) =>
    store.put("executions", {
      ...entity(),
      projectId: project.id,
      sessionId: session.id,
      kind: "turn",
      harness: "claude",
      status,
      error,
    } as any);
  const pause = () => new Promise((done) => setTimeout(done, 5));
  store.transaction(() => {
    for (let i = 0; i < 600; i++) run("succeeded");
  });
  await pause();
  run("failed", "Authentication failed: refresh token expired");
  // Later unrelated failures don't hide it.
  store.transaction(() => {
    for (let i = 0; i < 300; i++) run("failed", "Tests failed");
  });
  const notices = async () =>
    (await (await request("/api/state")).json()).authNotices.map(
      (n: { provider: string }) => n.provider,
    );
  assert.deepEqual(await notices(), ["claude"]);
  await pause();
  run("succeeded");
  assert.deepEqual(await notices(), []);
});
