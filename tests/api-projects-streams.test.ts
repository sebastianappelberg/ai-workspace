import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { defaultDefinition } from "../shared/types.ts";
import { config, model } from "./fixtures.ts";
import { setup, ownerCookie } from "./api-fixture.ts";

test("only the authenticated worker reports quota; failed refreshes preserve snapshots and publish durable updates", async (t) => {
  const { store, request } = setup(t);
  const checkedAt = "2026-10-06T09:00:00.000Z";
  const report = {
    provider: "codex",
    buckets: [
      {
        id: "codex",
        windows: [
          {
            usedPercent: 36,
            windowMinutes: 300,
            resetsAt: "2026-10-06T14:00:00.000Z",
          },
        ],
      },
    ],
    checkedAt,
  };
  const headers = { Authorization: "Bearer worker-test-secret" };
  try {
    assert.equal(
      (await request("/api/worker/quotas", "POST", report)).status,
      401,
    );
    assert.equal(
      (await request("/api/worker/quotas", "POST", report, headers)).status,
      200,
    );
    const state = await (await request("/api/state")).json();
    assert.equal(state.quotas[0].buckets[0].windows[0].usedPercent, 36);
    // Reading state first creates the owner's Workspace.
    assert.equal(
      store
        .events(0)
        .filter((e) => e.type !== "project.created")
        .at(-1)!.type,
      "quota.updated",
    );
    assert.equal(
      (
        await request(
          "/api/worker/quotas",
          "POST",
          { provider: "codex", buckets: [], error: "private-internal-error" },
          headers,
        )
      ).status,
      200,
    );
    const snapshot = store.require("quotas", "codex");
    assert.equal(snapshot.checkedAt, checkedAt);
    assert.deepEqual(snapshot.buckets, report.buckets);
    assert.ok(!JSON.stringify(snapshot).includes("private-internal-error"));
    const safeError = "Claude usage endpoint rejected the login (HTTP 401).";
    await request(
      "/api/worker/quotas",
      "POST",
      { provider: "claude", buckets: [], error: safeError },
      headers,
    );
    const updated = await (await request("/api/state")).json();
    assert.equal(
      updated.quotas.find((q: any) => q.provider === "claude").error,
      safeError,
    );
    const invalid = {
      ...report,
      buckets: [
        { id: "codex", windows: [{ usedPercent: -1, windowMinutes: 300 }] },
      ],
    };
    assert.equal(
      (await request("/api/worker/quotas", "POST", invalid, headers)).status,
      400,
    );
  } finally {
    store.close();
  }
});

test("automation settings round-trip independently and older settings clients preserve them", async (t) => {
  const { request, store } = setup(t);
  const before = store.require("settings", "settings");
  const automation = {
    harness: "claude",
    model: "automation-model",
    effort: "max",
  };
  const body = {
    providers: before.providers,
    review: before.review,
    capacity: before.capacity,
  };
  assert.equal(
    (await request("/api/settings", "PATCH", { ...body, automation })).status,
    200,
  );
  assert.deepEqual(
    store.require("settings", "settings").automation,
    automation,
  );
  assert.equal(
    (
      await request("/api/settings", "PATCH", {
        ...body,
        defaultProvider: "claude",
      })
    ).status,
    200,
  );
  const state = await (await request("/api/state")).json();
  assert.deepEqual(state.settings.automation, automation);
  assert.deepEqual(state.settings.providers, before.providers);
  assert.deepEqual(state.settings.review, before.review);
  for (const bad of [
    { ...automation, harness: "unknown" },
    { ...automation, effort: "ultra" },
    { ...automation, model: 42 },
    null,
  ])
    assert.equal(
      (await request("/api/settings", "PATCH", { ...body, automation: bad }))
        .status,
      400,
    );
});

test("a project's sessions list only its own, filtered by archived", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  domain.complete(
    domain.claim()!.execution.id,
    store.list("executions", { sessionId: session.id, limit: 5 }).at(-1)!
      .leaseToken!,
    { status: "succeeded", output: "Done", revision: "a".repeat(40) },
  );
  const other = await (
    await request("/api/projects", "POST", { name: "Elsewhere" })
  ).json();
  const elsewhere = domain.createSession("local-owner", {
    projectId: other.id,
    prompt: "Not this project",
    requestId: "elsewhere",
  });
  domain.archive(session.id, "local-owner", true);
  const ids = async (query: string) =>
    (
      await (
        await request(`/api/projects/${project.id}/sessions${query}`)
      ).json()
    ).map((s: any) => s.id);
  assert.deepEqual(await ids("?archived=true"), [session.id]);
  assert.deepEqual(await ids("?archived=false"), []);
  assert.deepEqual(await ids(""), [session.id]);
  assert.ok(!(await ids("")).includes(elsewhere.id));
  assert.equal(
    (await request(`/api/projects/${project.id}/sessions?archived=yes`)).status,
    400,
  );
  domain.archive(session.id, "local-owner", false);
  assert.deepEqual(await ids("?archived=false"), [session.id]);
  assert.deepEqual(await ids("?archived=true"), []);
});

test("archived projects hide their sessions, reject new work and restore them unchanged", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  const path = `/api/projects/${project.id}`;
  const job = domain.claim()!;
  assert.equal((await request(path + "/archive", "POST")).status, 409);
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "a".repeat(40),
  });
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Archived first",
    requestId: "other",
  });
  domain.complete(
    domain.claim()!.execution.id,
    store.list("executions", { sessionId: other.id, limit: 5 }).at(-1)!
      .leaseToken!,
    { status: "succeeded", output: "Done", revision: "a".repeat(40) },
  );
  domain.archive(other.id, "local-owner", true);
  const archived = await request(path + "/archive", "POST");
  assert.equal(archived.status, 200);
  assert.ok((await archived.json()).archivedAt);
  const state = await (await request("/api/state")).json();
  assert.ok(!state.projects.some((p: any) => p.id === project.id));
  assert.ok(!state.sessions.some((s: any) => s.projectId === project.id));
  assert.deepEqual(
    (await (await request("/api/projects/archived")).json()).map(
      (p: any) => p.id,
    ),
    [project.id],
  );
  assert.deepEqual(await (await request("/api/sessions/archived")).json(), []);
  assert.equal((await request(`/api/sessions/${session.id}`)).status, 200);
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/messages`, "POST", {
        content: "Continue",
        requestId: "archived-project",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request("/api/sessions", "POST", {
        projectId: project.id,
        prompt: "New",
        requestId: "archived-project-session",
      })
    ).status,
    409,
  );
  assert.equal(
    (await request(path, "PATCH", { archivedAt: null })).status,
    200,
  );
  assert.ok(store.require("projects", project.id).archivedAt);
  const restored = await request(path + "/archive", "DELETE");
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).archivedAt, undefined);
  const after = await (await request("/api/state")).json();
  assert.ok(after.projects.some((p: any) => p.id === project.id));
  assert.deepEqual(
    after.sessions
      .filter((s: any) => s.projectId === project.id)
      .map((s: any) => s.id),
    [session.id],
  );
  assert.deepEqual(
    (await (await request("/api/sessions/archived")).json()).map(
      (s: any) => s.id,
    ),
    [other.id],
  );
});

test("the overview reports the launcher's latest update of its checkout", async (t) => {
  const { request, store } = setup(t);
  assert.equal(
    (await (await request("/api/state")).json()).hostUpdate,
    undefined,
  );
  const notice = {
    status: "skipped",
    revision: "abc1234",
    message:
      "Workbench update to abc1234 skipped: the host checkout has local changes.",
    at: "2026-10-01T00:00:00.000Z",
  };
  store.put("meta", {
    ...entity("host:update"),
    value: JSON.stringify(notice),
  });
  assert.deepEqual(
    (await (await request("/api/state")).json()).hostUpdate,
    notice,
  );
});

test("the worker learns every image in use, also of projects without sessions", async (t) => {
  const { request, store, project, session } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const images = async (): Promise<string[]> =>
    (await request("/api/worker/images-in-use", "POST", {}, worker)).json();
  const definition = (name: string) => ({
    ...defaultDefinition(),
    image: `${name}:runtime`,
    services: [
      { name: "db", image: `${name}:db`, port: 5432, environment: {} },
    ],
    engine: { preload: [`${name}:preload`] },
  });
  const { id: _, ...rest } = store.require("projects", project.id);
  const other = store.put("projects", {
    ...rest,
    ...entity(),
    definition: definition("alone"),
  });
  store.put("environments", {
    ...store.require("environments", session.id),
    definition: definition("session"),
  });
  const of = (list: string[], name: string) =>
    list.filter((x) => x.startsWith(`${name}:`)).sort();
  const all = (name: string) => [
    `${name}:db`,
    `${name}:preload`,
    `${name}:runtime`,
  ];
  let list = await images();
  assert.deepEqual(of(list, "alone"), all("alone"));
  assert.deepEqual(of(list, "session"), all("session"));
  // Restoring them pulls images again, but not preloaded ones.
  const archivedAt = new Date().toISOString();
  store.put("projects", { ...other, archivedAt });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    archivedAt,
  });
  list = await images();
  assert.deepEqual(of(list, "alone"), ["alone:preload"]);
  assert.deepEqual(of(list, "session"), ["session:preload"]);
});

test("the worker sees archive state and engine permission, and its storage report reaches diagnostics", async (t) => {
  const { request, store, project, session } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  store.put("projects", {
    ...store.require("projects", project.id),
    archivedAt: new Date().toISOString(),
    allowContainerEngine: true,
  });
  const listed = await (
    await request("/api/worker/environments", "POST", {}, worker)
  ).json();
  assert.deepEqual(
    listed.find((x: any) => x.session.id === session.id).project,
    {
      archived: true,
      allowContainerEngine: true,
      lastInteractionAt: store.require("projects", project.id)
        .lastInteractionAt,
    },
  );
  const storage = {
    checkedAt: "2026-10-11T12:00:00.000Z",
    sessionEngines: 2,
    templates: [{ images: ["workspace-agent:local"], bytes: 1_860_000_000 }],
  };
  const status = (body: object) =>
    request("/api/worker/status", "POST", body, worker);
  const runtime = { node: "v24.22.0", platform: "win32", arch: "x64" };
  const lastExit = {
    at: "2026-10-15T11:55:00.000Z",
    reason: "3221226505",
    runtime,
  };
  assert.equal(
    (
      await status({
        id: "worker",
        status: "ready",
        storage,
        runtime,
        lastExit,
      })
    ).status,
    200,
  );
  const d = await (
    await request(`/api/projects/${project.id}/diagnostics`)
  ).json();
  assert.deepEqual(d.worker.storage, storage);
  assert.deepEqual(d.worker.runtime, runtime);
  assert.deepEqual(d.worker.lastExit, lastExit);
  assert.equal(
    (
      await status({
        id: "worker",
        status: "ready",
        storage: { note: "x".repeat(30_000) },
      })
    ).status,
    400,
  );
  // A draining worker tells queued sessions why they wait.
  assert.equal(
    (await status({ id: "worker", status: "draining", storage })).status,
    200,
  );
  assert.equal(
    (await (await request("/api/state")).json()).worker.status,
    "draining",
  );
});

test("a running turn streams through the live route, and the event stream starts from now", async (t) => {
  const { store, domain, session, project, request } = setup(t);
  const job = domain.claim()!,
    id = job.execution.id;
  domain.heartbeat(id, job.execution.leaseToken!, "Writing", "Hello, world");
  const live = await (
    await request(
      `/api/sessions/${session.id}/live?execution=${id}&from=5&generation=${store.require("messages", `reply-${id}`).replyGeneration}`,
    )
  ).json();
  assert.equal(live.reply.message.content, ", world");
  assert.equal(live.reply.reset, false);
  // Without the generation it holds, a reader can't be sent only a tail.
  assert.equal(
    (
      await (
        await request(`/api/sessions/${session.id}/live?execution=${id}&from=5`)
      ).json()
    ).reply.reset,
    true,
  );
  assert.equal(live.execution.progress, "Writing");
  assert.equal(live.execution.leaseToken, undefined);
  assert.equal(live.execution.turn, undefined);
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Elsewhere",
    requestId: "elsewhere",
  });
  assert.equal(
    (await request(`/api/sessions/${other.id}/live?execution=${id}`)).status,
    404,
  );
  assert.equal(
    (await request(`/api/sessions/${session.id}/live?execution=${id}&from=-1`))
      .status,
    400,
  );
  // Without a position the stream sends only what happens after it opened.
  const response = await request("/api/events", "GET", undefined, {
    accept: "text/event-stream",
  });
  const reader = response.body!.getReader();
  store.event("test.after", { id: "after" }, project.id, session.id);
  let text = "";
  while (!text.includes("test.after"))
    text += new TextDecoder().decode((await reader.read()).value);
  assert.doesNotMatch(text, /session\.created|message\.created/);
  await reader.cancel();
});

test("automations: create, read, change, Run now and delete through the owner API", async (t) => {
  const { store, project, request } = setup(t);
  try {
    const created = await request("/api/automations", "POST", {
      projectId: project.id,
      name: "Weekly audit",
      trigger: { kind: "schedule.fired" },
      schedule: { cron: "0 9 * * 1", tz: "Europe/Stockholm" },
      action: { prompt: "Audit the dependencies", mode: "build" },
      grant: "read",
    });
    assert.equal(created.status, 200);
    const a = await created.json();
    assert.equal(a.grant, "read");
    // A read-only automation plans; its next slot is shown.
    assert.equal(a.action.mode, "plan");
    assert.ok(a.nextAt);
    assert.equal(
      (
        await request("/api/automations", "POST", {
          projectId: project.id,
          name: "Broken",
          trigger: { kind: "schedule.fired" },
          schedule: { cron: "every day", tz: "UTC" },
          action: { prompt: "x" },
        })
      ).status,
      400,
    );
    const listed = await (
      await request(`/api/automations?projectId=${project.id}`)
    ).json();
    assert.deepEqual(
      listed.map((x: any) => x.id),
      [a.id],
    );
    const changed = await request(`/api/automations/${a.id}`, "PATCH", {
      name: "Monday audit",
      limits: { perDay: 2 },
    });
    assert.equal((await changed.json()).limits.perDay, 2);
    const override = { ...model("claude"), effort: "max" };
    const path = `/api/automations/${a.id}`;
    assert.equal(
      (await request(path, "PATCH", { action: { model: override } })).status,
      200,
    );
    const kept = await request(path, "PATCH", {
      action: { prompt: "Inspect again" },
    });
    assert.deepEqual((await kept.json()).action.model, override);
    for (let i = 0; i < 2; i++) {
      const cleared = await request(path, "PATCH", { action: { model: null } });
      assert.equal(cleared.status, 200);
      assert.ok(!("model" in (await cleared.json()).action));
    }
    assert.equal(
      store.require("automations", a.id).action.prompt,
      "Inspect again",
    );
    const ran = await request(`/api/automations/${a.id}/run`, "POST", {
      requestId: "run-1",
    });
    assert.equal(ran.status, 200);
    const run = await ran.json();
    assert.equal(run.status, "started");
    // Retrying the same request returns the same run.
    const again = await (
      await request(`/api/automations/${a.id}/run`, "POST", {
        requestId: "run-1",
      })
    ).json();
    assert.equal(again.id, run.id);
    const s = store.require("sessions", run.sessionId);
    assert.equal(s.projectId, project.id);
    const runs = await (
      await request(`/api/runs?projectId=${project.id}`)
    ).json();
    assert.equal(runs[0].id, run.id);
    assert.equal(runs[0].automationName, "Monday audit");
    assert.equal(runs[0].signalLabel, "Run now");
    assert.equal(
      (await request(`/api/automations/${a.id}`, "DELETE")).status,
      200,
    );
    assert.equal(store.get("automations", a.id), undefined);
    // Its runs stay in the history.
    assert.ok(store.get("runs", run.id));
    assert.equal(
      (await request(`/api/automations/missing`, "PATCH", {})).status,
      404,
    );
  } finally {
    store.close();
  }
});

test("an external signal from the worker raises once per key and starts matching automations", async (t) => {
  const { store, project, app, request } = setup(t);
  try {
    const a = await (
      await request("/api/automations", "POST", {
        projectId: project.id,
        name: "Down",
        trigger: { kind: "ops.check_down" },
        action: { prompt: "Find out why it's down" },
        grant: "read",
      })
    ).json();
    const signal = (body: unknown) =>
      app.request(config.origin + "/api/worker/signals", {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.workerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const body = {
      signal: {
        kind: "ops.check_down",
        projectId: project.id,
        dedupeKey: "probe:down:1",
        summary: "Reachable is down on Shop.",
        facts: { resourceId: "c", key: "reachable", checkId: "reachable" },
      },
    };
    const first = await signal(body);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, duplicate: false });
    assert.deepEqual(await (await signal(body)).json(), {
      ok: true,
      duplicate: true,
    });
    assert.equal(store.all("runs", { automationId: a.id }).length, 1);
    // Only kinds the worker may report, and only from the worker.
    assert.equal(
      (await signal({ signal: { ...body.signal, kind: "manual.run" } })).status,
      400,
    );
    assert.equal(
      (await request("/api/worker/signals", "POST", body)).status,
      401,
    );
  } finally {
    store.close();
  }
});

test("worker reports announce only a changed worker, and a quiet event stream pings and notices one gone offline", async (t) => {
  const { store, request } = setup(t);
  const report = (body: Record<string, unknown>) =>
    request(
      "/api/worker/status",
      "POST",
      { id: "w", ...body },
      { authorization: `Bearer ${config.workerToken}` },
    );
  const announced = () =>
    store.events(0, 1000).filter((e) => e.type === "worker.status").length;
  const ready = {
    status: "ready",
    subscriptions: { codex: true, claude: false },
    resources: { checkedAt: "1" },
  };
  assert.equal((await report(ready)).status, 200);
  assert.equal(announced(), 1);
  // Routine reports only refresh what diagnostics show.
  await report({ ...ready, resources: { checkedAt: "2" } });
  await report({ ...ready, storage: { free: 1 } });
  assert.equal(announced(), 1);
  assert.equal(
    JSON.parse(store.require("meta", "worker:status").value).storage.free,
    1,
  );
  await report({ ...ready, subscriptions: { codex: true, claude: true } });
  assert.equal(announced(), 2);
  await report({ ...ready, status: "draining" });
  assert.equal(announced(), 3);
  // A worker that stopped reporting is noticed by the stream's heartbeat.
  store.put("meta", {
    ...store.require("meta", "worker:status"),
    value: JSON.stringify({
      ...ready,
      status: "draining",
      seenAt: new Date(Date.now() - 120_000).toISOString(),
    }),
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = await request("/api/events", "GET", undefined, {
    accept: "text/event-stream",
  });
  const reader = response.body!.getReader();
  let text = "",
    pending = reader.read();
  // Time passes in heartbeat steps until the stream has said both.
  for (
    let i = 0;
    i < 50 && !/event: ping[\s\S]*worker\.status/.test(text);
    i++
  ) {
    const chunk = await Promise.race([
      pending,
      new Promise<undefined>((done) => setImmediate(() => done(undefined))),
    ]);
    if (chunk) {
      text += new TextDecoder().decode(chunk.value);
      pending = reader.read();
    } else t.mock.timers.tick(15_000);
  }
  assert.match(text, /event: ping/);
  assert.match(text, /"status":"offline"/);
  assert.equal(announced(), 4);
  await reader.cancel();
});

test("open event streams take no write for an unchanged worker, and ping only when idle", async (t) => {
  const { store, request } = setup(t);
  await request(
    "/api/worker/status",
    "POST",
    { id: "w", status: "ready" },
    { authorization: `Bearer ${config.workerToken}` },
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const open = async () => {
    const response = await request("/api/events", "GET", undefined, {
      accept: "text/event-stream",
    });
    const reader = response.body!.getReader();
    const read = { text: "", reader, pending: reader.read() };
    return read;
  };
  const streams = [await open(), await open()];
  // Lets the streams write what they will, without time passing.
  const drain = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise((done) => setImmediate(done));
      for (const s of streams) {
        const chunk = await Promise.race([
          s.pending,
          new Promise<undefined>((done) => setImmediate(() => done(undefined))),
        ]);
        if (chunk) {
          s.text += new TextDecoder().decode(chunk.value);
          s.pending = s.reader.read();
        }
      }
    }
  };
  await drain();
  let writes = 0;
  const transaction = store.transaction.bind(store);
  store.transaction = ((fn: () => unknown) => {
    writes++;
    return transaction(fn);
  }) as typeof store.transaction;
  // Unrelated commits wake the streams: no write, no keep-alive.
  for (let i = 0; i < 3; i++) {
    store.notify();
    await drain();
  }
  assert.equal(writes, 0);
  assert.ok(streams.every((s) => !s.text.includes("event: ping")));
  // A quiet interval: each stream pings once, the worker check only reads.
  t.mock.timers.tick(15_000);
  await drain();
  assert.equal(writes, 0);
  for (const s of streams)
    assert.equal(s.text.match(/event: ping/g)?.length, 1);
  store.transaction = transaction;
  for (const s of streams) await s.reader.cancel();
});

test("a restarted app notices a stored worker going offline, and a failed announcement is retried", async (t) => {
  const { store, request } = setup(t);
  const ready = {
    id: "w",
    status: "ready",
    subscriptions: { codex: true, claude: false },
  };
  // A recent report from before the restart, and no report since.
  store.put("meta", {
    ...entity("worker:status"),
    value: JSON.stringify({
      ...ready,
      seenAt: new Date(Date.now() - 40_000).toISOString(),
    }),
  });
  const restarted = createApp(
    store,
    config,
    undefined,
    undefined,
    undefined,
    fetch,
  );
  const announced = () =>
    store
      .events(0, 1000)
      .filter((e) => e.type === "worker.status")
      .map((e) => (e.data as { status: string }).status);
  const before = announced().length;
  t.mock.timers.enable({
    apis: ["setTimeout", "Date"],
    now: Date.now() + 10_000,
  });
  const response = await restarted.request(config.origin + "/api/events", {
    headers: { cookie: ownerCookie, accept: "text/event-stream" },
  });
  const reader = response.body!.getReader();
  let text = "",
    pending = reader.read();
  for (let i = 0; i < 50 && !/worker\.status/.test(text); i++) {
    const chunk = await Promise.race([
      pending,
      new Promise<undefined>((done) => setImmediate(() => done(undefined))),
    ]);
    if (chunk) {
      text += new TextDecoder().decode(chunk.value);
      pending = reader.read();
    } else t.mock.timers.tick(15_000);
  }
  assert.match(text, /"status":"offline"/);
  assert.deepEqual(announced().slice(before), ["offline"]);
  await reader.cancel();
  t.mock.timers.reset();
  // An announcement whose write fails is made by the next identical report.
  const report = () =>
    request("/api/worker/status", "POST", ready, {
      authorization: `Bearer ${config.workerToken}`,
    });
  const event = store.event.bind(store);
  store.event = ((...args: Parameters<typeof event>) => {
    if (args[0] === "worker.status") throw new Error("disk full");
    return event(...args);
  }) as typeof store.event;
  assert.equal((await report()).status, 500);
  store.event = event;
  assert.equal((await report()).status, 200);
  assert.deepEqual(announced().slice(before), ["offline", "ready"]);
  assert.equal((await report()).status, 200);
  assert.deepEqual(announced().slice(before), ["offline", "ready"]);
});

test("a report reviving a worker clients saw offline announces it, before the heartbeat says offline", async (t) => {
  const { store, request } = setup(t);
  const ready = { id: "w", status: "ready" };
  const report = () =>
    request("/api/worker/status", "POST", ready, {
      authorization: `Bearer ${config.workerToken}`,
    });
  const announced = () =>
    store
      .events(0, 1000)
      .filter((e) => e.type === "worker.status")
      .map((e) => (e.data as { status: string }).status);
  assert.equal((await report()).status, 200);
  assert.deepEqual(announced(), ["ready"]);
  // The report expires and a state read shows Offline; no stream announced it.
  store.put("meta", {
    ...store.require("meta", "worker:status"),
    value: JSON.stringify({
      ...ready,
      seenAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  });
  assert.equal(
    (await (await request("/api/state")).json()).worker.status,
    "offline",
  );
  // The same Ready report arrives: clients that saw Offline must hear of it.
  assert.equal((await report()).status, 200);
  assert.deepEqual(announced(), ["ready", "ready"]);
  assert.equal((await report()).status, 200);
  assert.deepEqual(announced(), ["ready", "ready"]);
});

test("an event stream first names the application instance its state came from", async (t) => {
  const first = setup(t),
    second = setup(t);
  const state = await (await first.request("/api/state")).json();
  assert.match(state.instance, /^[0-9a-f]{24}$/);
  const hello = async (request: typeof first.request) => {
    const response = await request("/api/events?after=0", "GET", undefined, {
      accept: "text/event-stream",
    });
    const reader = response.body!.getReader();
    let text = "";
    while (!/event: hello\ndata: .*\n/.test(text))
      text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    // It carries no id, so a client's replay position stays where it was.
    assert.doesNotMatch(text.split("event: hello")[0], /^id:/m);
    return JSON.parse(/event: hello\ndata: (.*)\n/.exec(text)![1]).instance;
  };
  assert.equal(await hello(first.request), state.instance);
  // Another process, as after a restart, is another instance.
  assert.notEqual(await hello(second.request), state.instance);
});
