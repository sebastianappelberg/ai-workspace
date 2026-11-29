import test from "node:test";
import assert from "node:assert/strict";
import { api, ApiError, transient, unreachable } from "../web/ui.tsx";
import { createRefresher, PartsFailed } from "../web/refresh.ts";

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
  // Asking again may get the real answer, as from a gateway between them.
  assert.ok(transient(error));
});

test("a request that timed out on the way may pass when tried again", () => {
  assert.ok(transient(new ApiError("Request timed out", 408)));
  assert.ok(!transient(new ApiError("Not found", 404)));
});

/** A refresher over the browser's api(), recording what the owner would see. */
function workbench() {
  const seen = {
    banner: "",
    connected: [] as boolean[],
    loads: 0,
    state: undefined as unknown,
    // Retries the refresher scheduled, run only when a test runs them.
    retries: [] as { retry: () => void; ms: number }[],
  };
  const refresh = createRefresher({
    later: (retry, ms) => seen.retries.push({ retry, ms }),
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

/** Runs the refresher's oldest waiting retry and lets it finish. */
async function retried(seen: { retries: { retry: () => void }[] }) {
  seen.retries.shift()!.retry();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("background refreshes during a restart show the workbench disconnected, not an error", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, restarting());
  await refresh(undefined, { background: true });
  serve(t, offline());
  await retried(seen);
  assert.equal(seen.banner, "");
  assert.deepEqual(seen.connected, [false, false]);

  // Once the workbench answers again it is connected and caught up.
  serve(t, json({ cursor: 1 }));
  await retried(seen);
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
  // An event's refresh meanwhile waits for the retry, which, succeeding,
  // takes the banner down: the read it reported recovered.
  serve(t, json({ cursor: 1 }));
  await refresh(undefined, { background: true });
  assert.match(seen.banner, /workbench is restarting/);
  assert.equal(seen.loads, 1);
  await retried(seen);
  assert.equal(seen.banner, "");
  assert.equal(seen.loads, 2);
});

test("a banner a background refresh put up goes away once refreshes succeed", async (t) => {
  const { seen, refresh } = workbench();
  serve(t, json({ error: "Database is locked" }, 500));
  await refresh(undefined, { background: true });
  assert.equal(seen.banner, "Database is locked");
  serve(t, json({ cursor: 1 }));
  await retried(seen);
  assert.equal(seen.banner, "");

  // An error the owner caused meanwhile stays.
  serve(t, json({ error: "Database is locked" }, 500));
  await refresh(undefined, { background: true });
  seen.banner = "Archiving failed";
  serve(t, json({ cursor: 2 }));
  await retried(seen);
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

test("a failed load stays due and is retried with backoff until it succeeds", async (t) => {
  const { seen, refresh } = workbench();
  // A refresh at startup, or one an event asked for, fails once.
  serve(t, restarting());
  await refresh({ state: true, view: false }, { background: true });
  assert.equal(seen.state, undefined);
  assert.equal(seen.retries.length, 1);
  assert.equal(seen.retries[0].ms, 1_000);
  // It fails again: one retry waits at a time, each a little later.
  seen.retries.shift()!.retry();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    seen.retries.map((r) => r.ms),
    [2_000],
  );
  serve(t, json({ cursor: 3 }));
  seen.retries.shift()!.retry();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen.state, { cursor: 3 });
  assert.equal(seen.retries.length, 0);
  // A success resets the backoff.
  serve(t, restarting());
  await refresh(undefined, { background: true });
  assert.deepEqual(
    seen.retries.map((r) => r.ms),
    [1_000],
  );
});

test("a read with a deadline gives up on a body that stops arriving, as an unreachable workbench", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_: unknown, init?: RequestInit) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"sessions":['));
          init?.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("Aborted", "AbortError")),
          );
        },
      }),
      { status: 200 },
    )) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const error = await api("/state", "GET", undefined, { deadline: 20 }).then(
    () => assert.fail("A stalled body must not resolve"),
    (e) => e,
  );
  assert.ok(unreachable(error));
});

test("background refreshes wait while paused and run once resumed; asked-for ones run", async (t) => {
  let paused = true;
  const resumed: (() => void)[] = [];
  let loads = 0;
  const refresh = createRefresher({
    load: async () => {
      loads++;
    },
    setError: () => {},
    setConnected: () => {},
    paused: () => paused,
    whenResumed: (run) => resumed.push(run),
  });
  serve(t, json({}));
  await refresh(undefined, { background: true });
  await refresh({ state: true, view: false }, { background: true });
  assert.equal(loads, 0);
  assert.equal(resumed.length, 1);
  paused = false;
  resumed.shift()!();
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(loads, 1);
  paused = true;
  await refresh();
  assert.equal(loads, 2);
});

/** A refresher whose loads the test answers one at a time. */
function controlled(options: { paused?: () => boolean } = {}) {
  const loads: {
    want: { state: boolean; view: boolean };
    owner?: boolean;
    answer: (covered?: { state?: number; view?: number }) => void;
    fail: (error: Error) => void;
  }[] = [];
  const retries: { retry: () => void; ms: number }[] = [];
  const resumed: (() => void)[] = [];
  let banner = "";
  const refresh = createRefresher({
    load: ({ owner, ...want }) =>
      new Promise((answer, fail) => loads.push({ want, owner, answer, fail })),
    setError: (update) => {
      banner = update(banner);
    },
    setConnected: () => {},
    later: (retry, ms) => retries.push({ retry, ms }),
    paused: options.paused,
    whenResumed: (run) => resumed.push(run),
  });
  return { loads, retries, resumed, refresh, banner: () => banner };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a failed part waits out its backoff while events still load the other one", async () => {
  const { loads, retries, refresh } = controlled();
  void refresh({ state: false, view: true }, { background: true });
  loads.shift()!.fail(new ApiError("Not available", 500));
  await settle();
  assert.equal(retries.length, 1);
  // Unrelated workspace events load only the state, not the failed view.
  for (let i = 0; i < 3; i++) {
    void refresh({ state: true, view: false }, { background: true });
    const load = loads.shift()!;
    assert.deepEqual(load.want, { state: true, view: false });
    load.answer();
    await settle();
  }
  // An event about the open session waits for the retry too.
  void refresh({ state: true, view: true }, { background: true });
  assert.deepEqual(loads[0].want, { state: true, view: false });
  loads.shift()!.answer();
  await settle();
  assert.equal(loads.length, 0);
  retries.shift()!.retry();
  assert.deepEqual(loads[0].want, { state: false, view: true });
});

test("a part loaded beside one that failed is not read again", async () => {
  const { loads, retries, refresh } = controlled();
  void refresh(undefined, { background: true });
  loads.shift()!.fail(
    new PartsFailed(new ApiError("Not available", 500), {
      state: false,
      view: true,
    }),
  );
  await settle();
  retries.shift()!.retry();
  assert.deepEqual(loads[0].want, { state: false, view: true });
});

test("a refresh asked while hidden mid-read waits for the foreground", async () => {
  let hidden = false;
  const { loads, resumed, refresh } = controlled({ paused: () => hidden });
  void refresh({ state: true, view: false }, { background: true });
  // An event asks again while the read runs; then the app is hidden.
  void refresh({ state: true, view: true }, { background: true });
  hidden = true;
  loads.shift()!.answer();
  await settle();
  assert.equal(loads.length, 0);
  assert.equal(resumed.length, 1);
  hidden = false;
  resumed.shift()!();
  assert.deepEqual(loads[0].want, { state: true, view: true });
});

test("an event a running load's snapshots cover needs no load of its own", async () => {
  const { loads, refresh } = controlled();
  // A reconnect reads both; the stream meanwhile replays an event it missed.
  void refresh(undefined, { background: true });
  void refresh({ state: true, view: true, cursor: 7 }, { background: true });
  loads.shift()!.answer({ state: 8, view: 7 });
  await settle();
  assert.equal(loads.length, 0);
  // One committed after the snapshots is still loaded.
  void refresh(undefined, { background: true });
  void refresh({ state: true, view: true, cursor: 9 }, { background: true });
  loads.shift()!.answer({ state: 9, view: 8 });
  await settle();
  assert.deepEqual(loads[0].want, { state: false, view: true });
});

test("a load says whether the owner asked for it, so the view loader can show its errors", async () => {
  const w = controlled();
  void w.refresh({ state: false, view: true }, { background: true });
  await settle();
  assert.equal(w.loads[0].owner, false);
  // Asked while that runs: the next load is the owner's.
  void w.refresh({ state: false, view: true });
  w.loads[0].answer({ view: 1 });
  await settle();
  assert.equal(w.loads[1].owner, true);
  w.loads[1].answer({ view: 2 });
});
