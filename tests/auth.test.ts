import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createApp } from "../server/app.ts";
import { Store, entity } from "../server/store.ts";
import { digest, ownerSessionLifetime, type Config } from "../server/auth.ts";

const origin = "https://work.example.com";
const config: Config = {
  origin,
  devAuth: false,
  dataDir: "/unused",
  allowedLogin: "owner",
  githubClientId: "fixture-client",
  githubClientSecret: "fixture-secret",
};
const fetcher = (async (url: string | URL) =>
  Response.json(
    String(url).endsWith("/user")
      ? { login: "Owner" }
      : { access_token: "fixture-access" },
  )) as typeof fetch;
const appFor = (store: Store) =>
  createApp(store, config, undefined, undefined, undefined, fetcher);
const cookie = "workspace_session=fixture-session";
const sessionId = `session:${digest("fixture-session")}`;
function saveSession(store: Store, expires: number, login = "owner") {
  store.put("meta", {
    ...entity(sessionId),
    value: JSON.stringify({ login, expires }),
  });
}
function request(
  app: ReturnType<typeof createApp>,
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
) {
  return app.request(origin + path, {
    method,
    headers: { cookie, origin, ...headers },
  });
}

test("hosted login renews an existing seven-day session, survives restart, and logout revokes it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 27) });
  const directory = mkdtempSync(resolve(tmpdir(), "workbench-auth-"));
  const database = resolve(directory, "workbench.sqlite");
  let store = new Store(database);
  try {
    let app = appFor(store);
    saveSession(store, Date.now() + 86400_000);
    const renewed = await request(app, "/api/auth/renew", "POST");
    assert.equal(renewed.status, 200);
    assert.match(renewed.headers.get("set-cookie")!, /Max-Age=2592000/);
    assert.match(
      renewed.headers.get("set-cookie")!,
      /HttpOnly; Secure; SameSite=Lax/i,
    );
    const expires = JSON.parse(store.require("meta", sessionId).value).expires;
    assert.equal(expires, Date.now() + ownerSessionLifetime);
    t.mock.timers.tick(60_000);
    await request(app, "/api/auth/renew", "POST");
    assert.equal(
      JSON.parse(store.require("meta", sessionId).value).expires,
      expires,
    );
    t.mock.timers.tick(6 * 86400_000);
    // Background reads do not extend the inactivity deadline.
    assert.equal((await request(app, "/api/state")).status, 200);
    assert.equal(
      JSON.parse(store.require("meta", sessionId).value).expires,
      expires,
    );
    store.close();
    store = new Store(database);
    app = appFor(store);
    assert.equal((await request(app, "/api/state")).status, 200);
    await request(app, "/api/auth/renew", "POST");
    assert.equal(
      JSON.parse(store.require("meta", sessionId).value).expires,
      Date.now() + ownerSessionLifetime,
    );
    // Activity keeps this login valid beyond its original thirty-day window.
    t.mock.timers.tick(25 * 86400_000);
    assert.equal((await request(app, "/api/state")).status, 200);
    assert.equal((await request(app, "/auth/logout", "POST")).status, 200);
    const revoked = await request(app, "/api/auth/renew", "POST");
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.json()).auth.reason, "session_invalid");
    assert.equal(store.get("meta", sessionId), undefined);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("renewal refuses expired, changed-owner and foreign-origin requests with safe diagnostics", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 27) });
  const store = new Store();
  try {
    const app = appFor(store);
    const missing = await request(app, "/api/state", "GET", { cookie: "" });
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).auth.reason, "cookie_missing");
    for (const [expires, login, reason] of [
      [Date.now(), "owner", "session_expired"],
      [Date.now() + 1000, "other", "owner_changed"],
    ] as const) {
      saveSession(store, expires, login);
      const response = await request(app, "/api/auth/renew", "POST");
      assert.equal(response.status, 401);
      const text = await response.text();
      assert.equal(JSON.parse(text).auth.reason, reason);
      assert.ok(!text.includes("fixture-session"));
      assert.ok(!text.includes(digest("fixture-session")));
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal(
        JSON.parse(store.require("meta", sessionId).value).expires,
        expires,
      );
    }
    saveSession(store, Date.now() + 1000);
    for (const foreign of ["https://evil.example", ""]) {
      assert.equal(
        (await request(app, "/api/auth/renew", "POST", { origin: foreign }))
          .status,
        403,
      );
      assert.equal(
        JSON.parse(store.require("meta", sessionId).value).expires,
        Date.now() + 1000,
      );
    }
    // Thirty days without renewal expires even when the browser still sends its cookie.
    saveSession(store, Date.now() + ownerSessionLifetime);
    t.mock.timers.tick(ownerSessionLifetime);
    assert.equal((await request(app, "/api/state")).status, 401);
  } finally {
    store.close();
  }
});

test("GitHub sign-in sets a thirty-day cookie and returns only to a saved local path", async () => {
  const store = new Store();
  try {
    const app = appFor(store);
    for (const [returnTo, expected] of [
      [
        "/?session=existing&panel=files#draft",
        "/?session=existing&panel=files#draft",
      ],
      ["https://evil.example/", "/"],
      ["//evil.example/", "/"],
      ["/\\evil.example/", "/"],
      ["/\n/evil.example/", "/"],
    ]) {
      const start = await app.request(
        origin + "/auth/github?returnTo=" + encodeURIComponent(returnTo),
      );
      const state = new URL(start.headers.get("location")!).searchParams.get(
        "state",
      );
      const response = await app.request(
        origin + `/auth/callback?code=fixture-code&state=${state}`,
        {
          headers: { cookie: start.headers.get("set-cookie")!.split(";")[0] },
        },
      );
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), origin + expected);
      assert.match(
        response.headers.get("set-cookie")!,
        /workspace_session=.*Max-Age=2592000/,
      );
    }
  } finally {
    store.close();
  }
});
test("an open event stream ends, sending nothing more, once its login expires or is signed out", async () => {
  for (const end of ["expired", "signed out", "other owner"] as const) {
    const store = new Store();
    try {
      const app = appFor(store);
      saveSession(store, Date.now() + 86400_000);
      const response = await request(app, "/api/events");
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      let text = "";
      store.event("test.before", {});
      while (!text.includes("test.before"))
        text += new TextDecoder().decode((await reader.read()).value);
      if (end === "expired") saveSession(store, Date.now() - 1);
      else if (end === "signed out") store.remove("meta", sessionId);
      else saveSession(store, Date.now() + 86400_000, "someone-else");
      store.event("test.after", {});
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
      }
      assert.doesNotMatch(text, /test\.after/, end);
    } finally {
      store.close();
    }
  }
});
test("a slow event stream sends nothing more of its batch once its login is signed out", async () => {
  const store = new Store();
  try {
    const app = appFor(store);
    saveSession(store, Date.now() + 86400_000);
    const start = store.cursor();
    store.transaction(() => {
      for (let i = 0; i < 50; i++) store.event("test.batch", { i });
    });
    const response = await request(app, `/api/events?after=${start}`);
    const reader = response.body!.getReader();
    // The reader takes the first update, then stalls while the login ends.
    let text = new TextDecoder().decode((await reader.read()).value);
    store.remove("meta", sessionId);
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    const sent = text.match(/test\.batch/g)?.length ?? 0;
    assert.ok(sent >= 1 && sent < 5, `sent ${sent} of 50`);
  } finally {
    store.close();
  }
});
