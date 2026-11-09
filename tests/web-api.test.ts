import test from "node:test";
import assert from "node:assert/strict";
import { api, ApiError, unreachable } from "../web/ui.tsx";
import { createRefresher } from "../web/refresh.ts";

type Answer = Response | Error;
/** Answers the browser's requests in turn, or with the last answer once they run out. */
function serve(t: test.TestContext, ...answers: Answer[]) {
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    seen.push(String(input));
    const answer = answers.length > 1 ? answers.shift()! : answers[0];
    if (answer instanceof Error) throw answer;
    return answer.clone();
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return seen;
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
// What Caddy answers for the application while it restarts.
const restarting = () => new Response("", { status: 502 });
// What a browser's fetch rejects with when the host can't be reached.
const offline = () =>
  new TypeError("NetworkError when attempting to fetch resource.");

// Headers arrived, then the connection dropped partway through the body.
const interrupted = (status = 200) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"sessions":['));
        controller.error(new TypeError("NetworkError while reading body."));
      },
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );

async function failure(request: Promise<unknown>) {
  const error = await request.then(
    () => assert.fail("the request should fail"),
    (e: unknown) => e,
  );
  assert.ok(error instanceof ApiError, `not an ApiError: ${error}`);
  return error;
}

test("an empty 502 while the workbench restarts is a readable error, not a JSON parse failure", async (t) => {
  serve(t, restarting());
  const error = await failure(api("/state"));
  assert.equal(error.status, 502);
  assert.match(error.message, /workbench is restarting/);
  assert.doesNotMatch(error.message, /JSON/);
  assert.ok(unreachable(error));
  for (const status of [503, 504]) {
    serve(t, new Response(null, { status }));
    const later = await failure(api("/state"));
    assert.equal(later.status, status);
    assert.match(later.message, /restarting/);
    assert.ok(unreachable(later));
  }
});

test("a request that never reaches the workbench says so", async (t) => {
  serve(t, offline());
  const error = await failure(api("/sessions/s1/archive", "POST"));
  assert.equal(error.status, 0);
  assert.match(error.message, /Can't reach the workbench/);
  assert.ok(unreachable(error));
});

test("a JSON error keeps the server's message, status and fields", async (t) => {
  serve(
    t,
    json(
      {
        error: "Name is required",
        fields: [{ field: "name", message: "Required" }],
      },
      400,
    ),
  );
  const refused = await failure(api("/projects", "POST", { name: "" }));
  assert.equal(refused.message, "Name is required");
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.fields, [{ field: "name", message: "Required" }]);
  assert.ok(!unreachable(refused));

  serve(t, json({ error: "Sign in again" }, 401));
  const expired = await failure(api("/auth/renew", "POST"));
  assert.equal(expired.status, 401);
  assert.equal(expired.message, "Sign in again");
  assert.ok(!unreachable(expired));

  serve(t, new Response("", { status: 401 }));
  const bare = await failure(api("/state"));
  assert.equal(bare.status, 401);
  assert.match(bare.message, /sign-in has expired/);
});

test("an error page that isn't JSON gets a status-based message", async (t) => {
  serve(t, new Response("<html>Internal Server Error</html>", { status: 500 }));
  const error = await failure(api("/state"));
  assert.equal(error.status, 500);
  assert.equal(error.message, "The workbench failed to answer (500).");
  assert.ok(!unreachable(error));
});

test("a successful answer without content resolves without a value", async (t) => {
  serve(t, new Response(null, { status: 204 }));
  assert.equal(await api("/sessions/s1", "DELETE"), undefined);
  serve(t, new Response("", { status: 200 }));
  assert.equal(await api("/sessions/s1/archive", "POST"), undefined);
  serve(t, json({ ok: true }));
  assert.deepEqual(await api("/state"), { ok: true });
});

test("a body that stops arriving is an unreachable workbench, not an empty answer", async (t) => {
  serve(t, interrupted());
  const error = await failure(api("/state"));
  assert.equal(error.status, 0);
  assert.match(error.message, /Can't reach the workbench/);
  assert.ok(unreachable(error));

  // A failed answer cut short still says what its status means.
  serve(t, interrupted(502));
  const restart = await failure(api("/state"));
  assert.equal(restart.status, 502);
  assert.match(restart.message, /restarting/);
});

test("a successful answer that isn't JSON is unreadable, not empty", async (t) => {
  serve(t, new Response("<html>Sign in</html>", { status: 200 }));
  const error = await failure(api("/state"));
  assert.equal(error.status, 200);
  assert.match(error.message, /unreadable answer/);
  assert.ok(!unreachable(error));
});

/** A refresher over the browser's api(), recording what the owner would see. */
function workbench() {
  const seen = {
    banner: "",
    connected: [] as boolean[],
    loads: 0,
    state: undefined as unknown,
  };
  const refresh = createRefresher({
    load: async () => {
      seen.loads++;
      seen.state = await api("/state");
    },
    setError: (update) => {
      seen.banner = update(seen.banner);
    },
    setConnected: (value) => seen.connected.push(value),
  });
  return { seen, refresh };
}

test("background refreshes during a restart show the workbench disconnected, not an error", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, restarting());
  await refresh(undefined, { background: true });
  serve(t, offline());
  await refresh({ state: true, view: false }, { background: true });
  assert.equal(seen.banner, "");
  assert.deepEqual(seen.connected, [false, false]);

  // Once the workbench answers again it is connected and caught up.
  serve(t, json({ cursor: 1 }));
  await refresh(undefined, { background: true });
  assert.equal(seen.banner, "");
  assert.deepEqual(seen.connected, [false, false, true]);
  assert.equal(seen.loads, 3);
  // Later successes don't keep announcing it.
  await refresh(undefined, { background: true });
  assert.deepEqual(seen.connected, [false, false, true]);
});

test("a background refresh cut off mid-answer keeps the loaded state and shows disconnected", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, json({ cursor: 1, sessions: [] }));
  await refresh(undefined, { background: true });
  serve(t, interrupted());
  await refresh(undefined, { background: true });
  assert.deepEqual(seen.state, { cursor: 1, sessions: [] });
  assert.equal(seen.banner, "");
  assert.deepEqual(seen.connected, [false]);
});

test("a refresh the owner asked for still shows its error", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, restarting());
  await refresh();
  assert.match(seen.banner, /workbench is restarting/);
  assert.deepEqual(seen.connected, []);
  // A background success doesn't hide what the owner's own request reported.
  serve(t, json({ cursor: 1 }));
  await refresh(undefined, { background: true });
  assert.match(seen.banner, /workbench is restarting/);
});

test("a banner a background refresh put up goes away once refreshes succeed", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, json({ error: "Database is locked" }, 500));
  await refresh(undefined, { background: true });
  assert.equal(seen.banner, "Database is locked");
  serve(t, json({ cursor: 1 }));
  await refresh(undefined, { background: true });
  assert.equal(seen.banner, "");

  // An error the owner caused meanwhile stays.
  serve(t, json({ error: "Database is locked" }, 500));
  await refresh(undefined, { background: true });
  seen.banner = "Archiving failed";
  serve(t, json({ cursor: 2 }));
  await refresh(undefined, { background: true });
  assert.equal(seen.banner, "Archiving failed");
});

test("an owner's refresh merged into a running background one keeps its error", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, json({ cursor: 1 }), restarting());
  const background = refresh(undefined, { background: true });
  // Asked while the background refresh runs, so it runs right after it.
  void refresh();
  await background;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(seen.loads, 2);
  assert.match(seen.banner, /workbench is restarting/);
});
