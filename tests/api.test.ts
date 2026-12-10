import { OperationsData } from "../server/connections/data.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store, entity } from "../server/store.ts";
import { definitionHash } from "../server/follow-machine.ts";
import { turnFollow, turnMain } from "../server/turn.ts";
import { Domain, DomainError } from "../server/domain.ts";
import {
  createApp,
  previewAccess,
  previewHost,
  previewTarget,
} from "../server/app.ts";
import {
  digest,
  localOwnerCookie,
  localOwnerKey,
  previewOwnerToken,
  validOwnerOrigin,
} from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import {
  defaultDefinition,
  type EnvironmentDefinition,
  type Operation,
} from "../shared/types.ts";
import type { OperationOutcome } from "../server/operations.ts";
import type { Config } from "../server/auth.ts";
import { config, configured, model, closeAfterTest } from "./fixtures.ts";
const ownerCookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
function setup(t: TestContext) {
  const domain = new Domain(closeAfterTest(t, new Store())),
    store = configured(domain.store),
    project = domain.createProject("local-owner", "Test"),
    session = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Discuss",
      requestId: "initial",
    });
  const calls: any[] = [];
  // Like a real checkout, written files produce a new revision.
  let writes = 0;
  const gateway: Gateway = {
    async call(op, s, _execution, input) {
      calls.push({ op, id: s.id, input });
      if (op === "write") writes++;
      if (op === "checkpoint")
        return {
          label: "Manual",
          revision: writes ? String(writes).padStart(40, "0") : "a".repeat(40),
        };
      if (op === "read") return { content: "file", version: "v" };
      if (op === "save-data")
        return {
          snapshot: "snap1",
          volumes: ["home"],
          savedAt: "2026-10-01T00:00:00.000Z",
          savedFrom: s.id,
        };
      if (op === "prepare")
        return {
          status: "ready",
          services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
        };
      return { ok: true };
    },
  };
  const operationsData = closeAfterTest(t, new OperationsData());
  const app = createApp(
    store,
    config,
    gateway,
    undefined,
    undefined,
    fetch,
    operationsData,
  );
  // Plays the worker's part for claimed environment operations: each one
  // reaches `calls` and completes with what `operate` returns for it.
  const worker = {
    operate: async (op: Operation): Promise<OperationOutcome> => {
      if (op.kind === "save-data")
        return {
          status: "succeeded",
          result: {
            snapshot: "snap1",
            volumes: ["home"],
            savedAt: "2026-10-01T00:00:00.000Z",
            savedFrom: op.sessionId,
          },
        };
      return {
        status: "succeeded",
        environment: {
          status: "ready",
          services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
        },
      };
    },
  };
  /** Runs every operation the worker could claim now. */
  const runOperations = async () => {
    for (;;) {
      const job = store.transaction(() => domain.operations.claim());
      if (!job) return;
      const op = job.operation;
      calls.push({ op: op.kind, id: op.sessionId, input: op.input });
      domain.operations.complete(
        op.id,
        op.leaseToken!,
        await worker.operate(op),
      );
    }
  };
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie: ownerCookie,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    store,
    domain,
    project,
    session,
    calls,
    app,
    request,
    gateway,
    worker,
    runOperations,
  };
}
test("Resume recovers an expired turn without a worker and diagnostics agree that its worker is offline", async (t) => {
  const { store, domain, session, project, request } = setup(t);
  try {
    const job = domain.claim()!;
    assert.equal(
      (await request(`/api/sessions/${session.id}/resume`, "POST")).status,
      409,
    );
    store.put("executions", {
      ...store.require("executions", job.execution.id),
      leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
    });
    store.put("meta", {
      ...entity("worker:status"),
      value: JSON.stringify({
        id: "crashed-worker",
        status: "ready",
        seenAt: new Date(Date.now() - 120_000).toISOString(),
      }),
    });
    const state = await (await request("/api/state")).json();
    const diagnostics = await (
      await request(`/api/projects/${project.id}/diagnostics`)
    ).json();
    assert.equal(state.worker.status, "offline");
    assert.equal(diagnostics.worker.status, "offline");
    const response = await request(
      `/api/sessions/${session.id}/resume`,
      "POST",
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "queued");
    const view = await (await request(`/api/sessions/${session.id}`)).json();
    assert.equal(view.session.writer, null);
    assert.equal(view.executions.at(-1).id, job.execution.id);
    assert.equal(view.executions.at(-1).status, "queued");
    assert.equal(
      (
        await request(
          `/api/worker/executions/${job.execution.id}/heartbeat`,
          "POST",
          { leaseToken: job.execution.leaseToken },
          { authorization: `Bearer ${config.workerToken}` },
        )
      ).status,
      409,
    );
  } finally {
    store.close();
  }
});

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
test("manual writes require handoff, and checkpoints fence editing periods", async (t) => {
  const { request, session, calls, store } = setup(t);
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/file`, "PUT", {
        path: "a",
        content: "b",
        version: "v",
      })
    ).status,
    409,
  );
  assert.equal(
    (await request(`/api/sessions/${session.id}/control`, "POST")).status,
    200,
  );
  assert.equal(store.require("sessions", session.id).writer, "owner");
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/file`, "PUT", {
        path: "a",
        content: "b",
        version: "v",
      })
    ).status,
    200,
  );
  assert.equal(
    (await request(`/api/sessions/${session.id}/control`, "DELETE")).status,
    200,
  );
  assert.equal(store.list("checkpoints", { sessionId: session.id }).length, 2);
  assert.equal(calls.filter((c) => c.op === "write").length, 1);
});
test("the read-only lock cannot close a held terminal, but can always be lifted", async (t) => {
  const { request, session, store } = setup(t);
  await request(`/api/sessions/${session.id}/control`, "POST");
  const lock = await request(`/api/sessions/${session.id}`, "PATCH", {
    readOnly: true,
  });
  assert.equal(lock.status, 409);
  assert.match((await lock.json()).error, /Release manual control/);
  assert.equal(store.require("sessions", session.id).readOnly, false);
  // Sessions locked under manual control before this check can be unlocked.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  const unlock = await request(`/api/sessions/${session.id}`, "PATCH", {
    readOnly: false,
  });
  assert.equal(unlock.status, 200);
  await request(`/api/sessions/${session.id}/control`, "DELETE");
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        readOnly: true,
      })
    ).status,
    200,
  );
});
test("taking manual control prepares the runtime before checkpointing and keeps setup errors visible", async (t) => {
  const { request, session, calls, store, gateway } = setup(t);
  try {
    const original = gateway.call.bind(gateway);
    gateway.call = async (op, s, e, input) => {
      if (op === "prepare-manual") {
        assert.equal(store.require("sessions", s.id).writer, "handoff");
        assert.equal(
          store.require("sessions", s.id).activeExecutionId,
          undefined,
        );
        calls.push({ op });
        return {
          status: "failed",
          baseRevision: "a".repeat(40),
          error: "Setup needs a login",
        };
      }
      return original(op, s, e, input);
    };
    const response = await request(
      `/api/sessions/${session.id}/control`,
      "POST",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(
      calls.map((c) => c.op),
      ["interrupt", "prepare-manual", "checkpoint"],
    );
    assert.equal(store.require("sessions", session.id).writer, "owner");
    assert.equal(store.require("environments", session.id).status, "failed");
    assert.equal(
      store.require("environments", session.id).error,
      "Setup needs a login",
    );
  } finally {
    store.close();
  }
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
test("environment schemas reject injected mounts, infrastructure variables and duplicate services", async (t) => {
  const { request, project } = setup(t);
  for (const definition of [
    { ...defaultDefinition(), variables: { WORKER_TOKEN: "bad" } },
    {
      ...defaultDefinition(),
      services: [
        {
          name: "db",
          image: "postgres",
          port: 5432,
          environment: {},
          volumes: ["postgres:/var/lib/postgresql/data"],
        },
      ],
    },
    {
      ...defaultDefinition(),
      services: [
        { name: "runtime", image: "postgres", port: 5432, environment: {} },
      ],
    },
    {
      ...defaultDefinition(),
      build: { dockerfile: "../../Dockerfile", context: "." },
    },
    {
      ...defaultDefinition(),
      services: [
        {
          name: "bad",
          image: "redis",
          port: 6379,
          environment: {},
          mount: "/var/run/docker.sock",
        },
      ],
    },
  ])
    assert.equal(
      (await request(`/api/projects/${project.id}`, "PATCH", { definition }))
        .status,
      400,
    );
});
test("only a leased writable agent turn saves an environment definition to its project", async (t) => {
  const { request, domain, session, project, store } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const definition = {
    ...defaultDefinition(),
    start: "vite --host 0.0.0.0",
    variables: { DEV_AUTH: "true" },
  };
  const save = (id: string, leaseToken: string) =>
    request(
      `/api/worker/executions/${id}/project-definition`,
      "POST",
      { leaseToken, definition },
      worker,
    );
  const discuss = domain.claim()!;
  assert.equal(discuss.execution.editable, false);
  assert.equal(
    (await save(discuss.execution.id, discuss.execution.leaseToken!)).status,
    409,
  );
  domain.complete(discuss.execution.id, discuss.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  domain.message(session.id, "local-owner", {
    content: "Change the start command",
    attachments: [],
    requestId: "edit",
    mode: "build",
  });
  const edit = domain.claim()!;
  assert.equal(edit.execution.editable, true);
  assert.equal((await save(edit.execution.id, "stale")).status, 409);
  assert.notEqual(
    store.require("projects", project.id).definition.start,
    definition.start,
  );
  assert.equal(
    (await save(edit.execution.id, edit.execution.leaseToken!)).status,
    200,
  );
  assert.deepEqual(
    store.require("projects", project.id).definition,
    definition,
  );
  // The saved definition counts as tuned, so later Build turns leave it.
  assert.equal(store.require("projects", project.id).tuned?.by, "agent");
  assert.equal(
    store.require("projects", project.id).tuned?.sessionId,
    session.id,
  );
  const evidence = (environment: unknown) =>
    request(
      `/api/worker/executions/${edit.execution.id}/evidence`,
      "POST",
      { leaseToken: edit.execution.leaseToken, environment },
      worker,
    );
  await evidence({ status: "failed", services: [], error: "Preview failed" });
  assert.equal(
    store.require("environments", session.id).error,
    "Preview failed",
  );
  await evidence({ status: "ready", services: [] });
  assert.equal(store.require("environments", session.id).error, undefined);
});
test("paginated reads are bounded and session view never includes a lease", async (t) => {
  const { request, domain, session } = setup(t);
  const job = domain.claim()!;
  const r = await request(`/api/sessions/${session.id}`),
    body = await r.text();
  assert.ok(!body.includes(job.execution.leaseToken!));
  assert.equal(
    (await request(`/api/sessions/${session.id}/messages?limit=501`)).status,
    400,
  );
});
test("review-and-fix APIs enforce ownership, writer locks, request deduplication and read-only mode", async (t) => {
  const { request, domain, session, store } = setup(t);
  const job = domain.claim()!;
  const path = `/api/sessions/${session.id}/review-fix`;
  assert.equal(
    (await request(path, "POST", { requestId: "busy" })).status,
    409,
  );
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.equal(
    (await request(path, "POST", { requestId: "locked" })).status,
    409,
  );
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: false,
    writer: "owner",
  });
  assert.equal(
    (await request(path, "POST", { requestId: "writer" })).status,
    409,
  );
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: null,
  });
  assert.equal((await request(path, "POST", {})).status, 400);
  const response = await request(path, "POST", { requestId: "cycle" });
  assert.equal(response.status, 201);
  assert.deepEqual(
    await (await request(path, "POST", { requestId: "cycle" })).json(),
    await response.json(),
  );
  assert.equal(
    (await request(path, "POST", { requestId: "overlap" })).status,
    409,
  );
  assert.equal(
    (
      await request("/api/sessions/missing/review-fix", "POST", {
        requestId: "cycle",
      })
    ).status,
    404,
  );
  assert.equal(store.list("deliveries").length, 0);
});
test("only an explicitly requested delivery can claim publication and stale reviews cannot publish", async (t) => {
  const { request, domain, session, store } = setup(t);
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "local-owner"),
    review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Review",
    revision: "a".repeat(40),
    review: { passed: true, findings: [] },
  });
  const worker = { Authorization: "Bearer worker-test-secret" };
  const claim = await request(
    `/api/worker/deliveries/${d.id}/claim`,
    "POST",
    {},
    worker,
  );
  assert.equal(claim.status, 200);
  const { leaseToken } = await claim.json();
  assert.equal(store.require("sessions", session.id).writer, "delivery");
  // A second claim, or a report without the publication's lease, is refused.
  assert.equal(
    (await request(`/api/worker/deliveries/${d.id}/claim`, "POST", {}, worker))
      .status,
    409,
  );
  const publish = (body: object) =>
    request(
      `/api/worker/deliveries/${d.id}`,
      "POST",
      {
        status: "draft",
        prUrl: "https://github.com/example/app/pull/1",
        ...body,
      },
      worker,
    );
  assert.equal((await publish({ revision: "a".repeat(40) })).status, 409);
  assert.equal(
    (await publish({ leaseToken, revision: "b".repeat(40) })).status,
    409,
  );
  assert.equal(
    (await publish({ leaseToken, revision: "a".repeat(40) })).status,
    200,
  );
  assert.equal(store.require("sessions", session.id).writer, null);
  assert.equal(store.require("deliveries", d.id).leaseToken, undefined);
  // The owner's view never carries a lease.
  const view = await (await request(`/api/sessions/${session.id}`)).json();
  assert.equal(view.delivery.leaseToken, undefined);
});
test("project documents keep immutable revisions and reject duplicate identities", async (t) => {
  const { request, project } = setup(t);
  const document = {
    id: "document",
    name: "Notes",
    content: "First",
    version: 1,
  };
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        documents: [document],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        documents: [{ ...document, content: "Second", version: 99 }],
      })
    ).status,
    200,
  );
  const response = await request(
    `/api/projects/${project.id}/documents/document/revisions`,
  );
  const rows = await response.json();
  assert.deepEqual(
    rows.map((r: any) => [r.version, r.content]),
    [
      [1, "First"],
      [2, "Second"],
    ],
  );
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        documents: [document, document],
      })
    ).status,
    400,
  );
});

test("manual turn modes control permissions through both owner APIs and never override the session lock", async (t) => {
  const { store, project, request } = setup(t);
  try {
    const created = await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Fix this bug",
      mode: "plan",
      requestId: "plan-session",
    });
    assert.equal(created.status, 201);
    const s = await created.json();
    assert.equal(
      store.list("executions", { sessionId: s.id })[0].editable,
      false,
    );
    assert.equal(store.list("messages", { sessionId: s.id })[0].mode, "plan");
    const build = await request(`/api/sessions/${s.id}/messages`, "POST", {
      content: "Go ahead",
      mode: "build",
      requestId: "explicit-build",
    });
    assert.equal(build.status, 201);
    const m = await build.json();
    assert.equal(m.intent, "edit");
    assert.equal(
      store
        .list("executions", { sessionId: s.id })
        .find((e) => e.messageId === m.id)!.editable,
      true,
    );
    const invalid = await request(`/api/sessions/${s.id}/messages`, "POST", {
      content: "Fix it",
      mode: "other",
      requestId: "invalid-mode",
    });
    assert.equal(invalid.status, 400);
    const contradictory = await request(
      `/api/sessions/${s.id}/messages`,
      "POST",
      {
        content: "Open a PR",
        mode: "plan",
        intent: "deliver",
        requestId: "plan-deliver",
      },
    );
    assert.equal(contradictory.status, 409);
    assert.equal(store.list("deliveries", { sessionId: s.id }).length, 0);
    assert.equal(
      (await request(`/api/sessions/${s.id}`, "PATCH", { readOnly: true }))
        .status,
      200,
    );
    assert.equal(
      (
        await request(`/api/sessions/${s.id}/messages`, "POST", {
          content: "Go ahead",
          mode: "build",
          requestId: "locked-build",
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await request(`/api/sessions/${s.id}/messages`, "POST", {
          content: "Fix it",
          mode: "plan",
          requestId: "locked-plan",
        })
      ).status,
      201,
    );
  } finally {
    store.close();
  }
});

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

test("release continues queued work without a separate resume, and PR summary updates do not publish unreviewed code", async (t) => {
  const { request, domain, store, session } = setup(t);
  const initial = domain.claim()!;
  domain.complete(initial.execution.id, initial.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  await request(`/api/sessions/${session.id}/control`, "POST");
  domain.message(session.id, "local-owner", {
    content: "Add a filter",
    requestId: "queued-edit",
    attachments: [],
  });
  const released = await request(
    `/api/sessions/${session.id}/control`,
    "DELETE",
  );
  assert.equal(released.status, 200);
  assert.equal((await released.json()).status, "queued");
  const edit = domain.claim()!;
  domain.complete(edit.execution.id, edit.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  const review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Review",
    revision: "a".repeat(40),
    review: {
      passed: true,
      findings: [],
      summary: "Add a filter excluding hybrids",
      validation: ["Targeted test passed"],
    },
  });
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    revision: "a".repeat(40),
    prNumber: 1,
    prUrl: "https://github.com/owner/app/pull/1",
    status: "blocked",
    reviewedRevision: undefined,
  });
  const path = `/api/sessions/${session.id}/delivery/description`;
  const result = await request(path, "POST", {
    summary: "Self-contained summary",
    requestId: "summary",
  });
  assert.equal(result.status, 200);
  const described = await result.json();
  assert.equal(described.status, "blocked");
  assert.equal(described.reviewedRevision, undefined);
  assert.equal(described.descriptionUpdateRequested, true);
  assert.equal(described.summary, "Self-contained summary");
  assert.deepEqual(
    await (
      await request(path, "POST", {
        summary: "Self-contained summary",
        requestId: "summary",
      })
    ).json(),
    described,
  );
  assert.throws(
    () =>
      domain.retryDeliveryReview(
        session.id,
        "local-owner",
        "overlapping-delivery",
      ),
    /summary update/,
  );
});

test("releasing manual control checkpoints and resumes queued work without refreshing an unprepared preview", async (t) => {
  for (const status of [
    "new",
    "failed",
    "sleeping",
    "preparing",
    "ready",
  ] as const) {
    const { request, domain, store, session, calls } = setup(t);
    try {
      const initial = domain.claim()!;
      domain.complete(initial.execution.id, initial.execution.leaseToken!, {
        status: "succeeded",
        output: "Done",
      });
      assert.equal(
        (await request(`/api/sessions/${session.id}/control`, "POST")).status,
        200,
      );
      const environment = store.require("environments", session.id);
      store.put("environments", {
        ...environment,
        status,
        error: status === "failed" ? "Preview setup needs a login" : undefined,
        definition: { ...environment.definition, refresh: "npm run build" },
      });
      domain.message(session.id, "local-owner", {
        content: "Continue the work",
        requestId: "after-manual",
        attachments: [],
      });
      calls.length = 0;
      const response = await request(
        `/api/sessions/${session.id}/control`,
        "DELETE",
      );
      assert.equal(response.status, 200, status);
      const released = await response.json();
      assert.equal(released.writer, null);
      assert.equal(released.status, "queued");
      assert.deepEqual(
        calls.map((call) => call.op),
        status === "ready"
          ? ["terminal-close", "checkpoint", "refresh"]
          : ["terminal-close", "checkpoint"],
      );
      assert.equal(store.require("environments", session.id).status, status);
      assert.equal(
        store.require("environments", session.id).revision,
        "a".repeat(40),
      );
      if (status === "failed")
        assert.equal(
          store.require("environments", session.id).error,
          "Preview setup needs a login",
        );
      assert.ok(store.list("checkpoints", { sessionId: session.id }).length);
      assert.ok(domain.claim());
    } finally {
      store.close();
    }
  }
});

test("a failed preview rebuild never traps a session in manual control, but a conflict still stops the release", async (t) => {
  for (const failure of [
    new DomainError(
      "Preview rebuild failed:\nError response from daemon: No such container",
    ),
    new DomainError(
      "Resolve merge conflicts before rebuilding the preview",
      409,
    ),
  ]) {
    const { request, domain, store, session, gateway } = setup(t);
    try {
      const initial = domain.claim()!;
      domain.complete(initial.execution.id, initial.execution.leaseToken!, {
        status: "succeeded",
        output: "Done",
      });
      assert.equal(
        (await request(`/api/sessions/${session.id}/control`, "POST")).status,
        200,
      );
      const environment = store.require("environments", session.id);
      store.put("environments", {
        ...environment,
        status: "ready",
        definition: { ...environment.definition, refresh: "npm run build" },
      });
      const call = gateway.call.bind(gateway);
      gateway.call = async (op, ...rest) => {
        if (op === "refresh") throw failure;
        return call(op, ...rest);
      };
      const response = await request(
        `/api/sessions/${session.id}/control`,
        "DELETE",
      );
      const after = store.require("sessions", session.id);
      if (failure.status === 409) {
        assert.equal(response.status, 409);
        assert.equal(after.writer, "owner");
        continue;
      }
      assert.equal(response.status, 200);
      assert.equal(after.writer, null);
      const failed = store.require("environments", session.id);
      assert.equal(failed.status, "failed");
      assert.match(failed.error!, /No such container/);
      // Released, the session can be archived.
      assert.equal(
        (await request(`/api/sessions/${session.id}/archive`, "POST")).status,
        200,
      );
    } finally {
      store.close();
    }
  }
});
test("explicit preview refresh reaches the worker and rejects active execution", async (t) => {
  const { request, domain, session, calls, runOperations } = setup(t);
  const job = domain.claim()!;
  assert.equal(
    (await request(`/api/sessions/${session.id}/environment/refresh`, "POST"))
      .status,
    409,
  );
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(
    (await request(`/api/sessions/${session.id}/environment/refresh`, "POST"))
      .status,
    202,
  );
  // It runs once, in the background, as an operation the worker claims.
  assert.equal(
    (await request(`/api/sessions/${session.id}/environment/refresh`, "POST"))
      .status,
    409,
  );
  await runOperations();
  assert.equal(calls.at(-1)!.op, "refresh");
  assert.equal(calls.at(-1)!.input.force, true);
});

test("prepare waits for agent and delivery writers but stays available under manual control", async (t) => {
  const { request, store, session } = setup(t);
  const path = `/api/sessions/${session.id}/environment/prepare`;
  const claimed = store.require("sessions", session.id);
  for (const writer of ["agent", "delivery"] as const) {
    store.put("sessions", { ...claimed, writer });
    assert.equal((await request(path, "POST")).status, 409);
  }
  store.put("sessions", { ...claimed, writer: null, activeExecutionId: "x" });
  assert.equal((await request(path, "POST")).status, 409);
  assert.equal(store.require("environments", session.id).status, "new");
  store.put("sessions", {
    ...claimed,
    writer: "owner",
    activeExecutionId: undefined,
  });
  assert.equal((await request(path, "POST")).status, 202);
  assert.equal(store.require("environments", session.id).status, "preparing");
});

test("publication renews its lease, and PR summary updates never change delivery status or writer", async (t) => {
  const { request, domain, session, store } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const d = domain.requestDelivery(session.id, "local-owner"),
    review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Review",
    revision: "a".repeat(40),
    review: { passed: true, findings: [] },
  });
  const heartbeat = `/api/worker/deliveries/${d.id}/heartbeat`;
  assert.equal(
    (await request(heartbeat, "POST", { leaseToken: "none" }, worker)).status,
    409,
  );
  const { leaseToken } = await (
    await request(`/api/worker/deliveries/${d.id}/claim`, "POST", {}, worker)
  ).json();
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    leaseExpiresAt: new Date(Date.now() + 1000).toISOString(),
  });
  assert.equal(
    (await request(heartbeat, "POST", { leaseToken: "other" }, worker)).status,
    409,
  );
  assert.equal(
    (await request(heartbeat, "POST", { leaseToken }, worker)).status,
    200,
  );
  assert.ok(
    Date.parse(store.require("deliveries", d.id).leaseExpiresAt!) >
      Date.now() + 60_000,
  );
  const update = (body: unknown) =>
    request(`/api/worker/deliveries/${d.id}`, "POST", body, worker);
  assert.equal(
    (await update({ descriptionUpdateRequested: false, error: "x" })).status,
    400,
  );
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    descriptionUpdateRequested: true,
    descriptionError: "Earlier failure",
  });
  assert.equal(
    (await update({ descriptionUpdateRequested: false })).status,
    200,
  );
  const after = store.require("deliveries", d.id);
  assert.equal(after.status, "ready");
  assert.equal(after.descriptionUpdateRequested, false);
  assert.equal(after.descriptionError, undefined);
  assert.equal(store.require("sessions", session.id).writer, "delivery");
  assert.equal(store.require("deliveries", d.id).leaseToken, leaseToken);
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    status: "reviewing",
  });
  assert.equal(
    (
      await update({
        descriptionUpdateRequested: false,
        descriptionError: "PR head changed",
      })
    ).status,
    200,
  );
  assert.equal(store.require("deliveries", d.id).status, "reviewing");
});
test("new sessions start with the model of the configured default provider", async (t) => {
  const { request, store, project } = setup(t);
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      codex: model("codex"),
      claude: { ...model("claude"), model: "opus" },
      antigravity: model("antigravity"),
    },
  });
  const settings = store.require("settings", "settings");
  assert.equal(settings.defaultProvider, "codex");
  const r = await request("/api/settings", "PATCH", {
    providers: settings.providers,
    review: settings.review,
    defaultProvider: "claude",
    capacity: settings.capacity,
  });
  assert.equal(r.status, 200);
  const created = await request("/api/sessions", "POST", {
    projectId: project.id,
    prompt: "Explore",
    requestId: "default-provider",
  });
  assert.deepEqual((await created.json()).model, {
    harness: "claude",
    model: "opus",
    effort: "high",
  });
  assert.equal(
    (
      await request("/api/settings", "PATCH", {
        providers: settings.providers,
        review: settings.review,
        defaultProvider: "other",
        capacity: settings.capacity,
      })
    ).status,
    400,
  );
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

test("archived sessions leave the workspace list, reject new turns and can be restored", async (t) => {
  const { request, domain, session } = setup(t);
  const path = `/api/sessions/${session.id}`;
  const job = domain.claim()!;
  assert.equal((await request(path + "/archive", "POST")).status, 409);
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "a".repeat(40),
  });
  const archived = await request(path + "/archive", "POST");
  assert.equal(archived.status, 200);
  assert.ok((await archived.json()).archivedAt);
  const state = await (await request("/api/state")).json();
  assert.ok(!state.sessions.some((s: any) => s.id === session.id));
  const list = await (await request("/api/sessions/archived")).json();
  assert.deepEqual(
    list.map((s: any) => s.id),
    [session.id],
  );
  assert.equal((await request(path)).status, 200);
  assert.equal(
    (
      await request(path + "/messages", "POST", {
        content: "Continue",
        requestId: "archived",
      })
    ).status,
    409,
  );
  assert.equal((await request(path + "/delivery", "POST")).status, 409);
  const restored = await request(path + "/archive", "DELETE");
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).archivedAt, undefined);
  assert.ok(
    (await (await request("/api/state")).json()).sessions.some(
      (s: any) => s.id === session.id,
    ),
  );
  assert.deepEqual(await (await request("/api/sessions/archived")).json(), []);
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
test("workers record plans but no longer diffs, and the view lists each result once", async (t) => {
  const { request, domain, session } = setup(t);
  const job = domain.claim()!;
  const evidence = (artifact: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/evidence`,
      "POST",
      { leaseToken: job.execution.leaseToken, artifact },
      { Authorization: "Bearer worker-test-secret" },
    );
  const plan = (content: string) => ({
    action: "create",
    requestId: content,
    kind: "plan",
    name: "Plan",
    content,
    mime: "text/markdown",
  });
  const created = await evidence(plan("First"));
  assert.equal(created.status, 200);
  const { artifact } = await created.json();
  assert.equal(
    (
      await evidence({
        ...plan("Second"),
        action: "update",
        artifactId: artifact.artifactId,
        expectedVersionId: artifact.id,
      })
    ).status,
    200,
  );
  const diff = await evidence({
    kind: "diff",
    name: "Current changes",
    content: "",
    mime: "text/plain",
  });
  assert.equal(diff.status, 400);
  const view = await (await request(`/api/sessions/${session.id}`)).json();
  assert.deepEqual(
    view.artifacts.map((a: any) => [a.name, a.version, a.content]),
    [["Plan", 2, "Second"]],
  );
  assert.deepEqual(
    view.artifactIndex.map((a: any) => [a.name, a.version, a.executionId]),
    [
      ["Plan", 1, job.execution.id],
      ["Plan", 2, job.execution.id],
    ],
  );
});
test("preview owner credentials are redacted from stored evidence and diagnostics", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  const job = domain.claim()!;
  const credential = previewOwnerToken(config.workerToken!, session.id);
  const content = [
    `WORKBENCH_OWNER_TOKEN=${credential}`,
    JSON.stringify({ WORKBENCH_OWNER_TOKEN: credential }),
    JSON.stringify([`WORKBENCH_OWNER_TOKEN=${credential}`]),
    `X-Workbench-Owner: ${credential}`,
    JSON.stringify({ "x-workbench-owner": credential }),
    "Preview ready on port 5173",
  ].join("\n");
  const recorded = await request(
    `/api/worker/executions/${job.execution.id}/evidence`,
    "POST",
    {
      leaseToken: job.execution.leaseToken,
      artifact: {
        action: "create",
        requestId: "command-output",
        kind: "test",
        name: "Command output",
        content,
        mime: "text/plain",
      },
    },
    { Authorization: "Bearer worker-test-secret" },
  );
  assert.equal(recorded.status, 200);
  const artifact = store.latestArtifact(session.id, "test", "Command output")!;
  const check = (value: string) => {
    assert.ok(!value.includes(credential));
    assert.ok(value.includes("[redacted]"));
    assert.ok(value.includes("Preview ready on port 5173"));
  };
  check(artifact.content);
  check(await (await request(`/api/artifacts/${artifact.id}`)).text());
  // Diagnostics also protect evidence persisted before this redaction rule.
  store.put("artifacts", { ...artifact, content });
  for (const path of [
    `/api/projects/${project.id}/diagnostics`,
    `/api/sessions/${session.id}/diagnostics`,
  ]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    check(await response.text());
  }
});
test("harness activity is recorded in order, redacted, bounded and readable only within its session", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  const job = domain.claim()!;
  const worker = { Authorization: "Bearer worker-test-secret" };
  const heartbeat = (activity: unknown[]) =>
    request(
      `/api/worker/executions/${job.execution.id}/heartbeat`,
      "POST",
      { leaseToken: job.execution.leaseToken, activity },
      worker,
    );
  assert.equal(
    (
      await heartbeat([
        { kind: "tool", title: "Bash · npm test", detail: '{"command":"x"}' },
        {
          kind: "output",
          title: "token",
          detail: "Authorization: Bearer abc.def-secret",
        },
      ])
    ).status,
    200,
  );
  assert.equal(
    (await heartbeat([{ kind: "event", title: "system · init" }])).status,
    200,
  );
  assert.equal((await heartbeat([{ kind: "other", title: "x" }])).status, 400);
  assert.equal(store.events(0).at(-1)!.type, "execution.progress");
  const path = `/api/sessions/${session.id}/executions/${job.execution.id}/activity`;
  const all = await (await request(path)).json();
  assert.deepEqual(
    all.map((a: any) => [a.seq, a.kind, a.title]),
    [
      [0, "tool", "Bash · npm test"],
      [1, "output", "token"],
      [2, "event", "system · init"],
    ],
  );
  assert.ok(!JSON.stringify(all).includes("abc.def-secret"));
  assert.equal(all[0].attempt, job.execution.attempt);
  assert.deepEqual(
    (await (await request(path + "?after=2")).json()).map((a: any) => a.seq),
    [2],
  );
  const view = await (await request(`/api/sessions/${session.id}`)).json();
  assert.equal(
    view.executions.find((x: any) => x.id === job.execution.id).activityCount,
    3,
  );
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Other",
    requestId: "other-activity",
  });
  assert.equal(
    (
      await request(
        `/api/sessions/${other.id}/executions/${job.execution.id}/activity`,
      )
    ).status,
    404,
  );
  store.put("executions", {
    ...store.require("executions", job.execution.id),
    activityCount: 4999,
  });
  await heartbeat([
    { kind: "event", title: "last" },
    { kind: "event", title: "dropped" },
  ]);
  assert.equal(
    store.require("executions", job.execution.id).activityCount,
    5000,
  );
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
    cookie: "workspace_session=hosted-owner",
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
  assert.match(admitted.headers.get("set-cookie")!, /HttpOnly/);
  assert.match(admitted.headers.get("set-cookie")!, /Secure/);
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

test("project data and the container engine are owner settings agents cannot change", async (t) => {
  const { request, domain, session, project, store, calls, runOperations } =
    setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        allowContainerEngine: true,
        data: { promoteOnMerge: true },
      })
    ).status,
    200,
  );
  assert.equal(
    store.require("projects", project.id).allowContainerEngine,
    true,
  );
  // An agent's environment definition cannot carry owner settings.
  domain.message(session.id, "local-owner", {
    content: "Change the environment",
    attachments: [],
    requestId: "edit",
    mode: "build",
  });
  const first = domain.claim()!;
  domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const edit = domain.claim()!;
  await request(`/api/projects/${project.id}`, "PATCH", {
    allowContainerEngine: false,
    data: { promoteOnMerge: false },
  });
  for (const body of [
    {
      definition: { ...defaultDefinition(), allowContainerEngine: true },
    },
    {
      definition: { ...defaultDefinition(), engine: true },
      allowContainerEngine: true,
      data: { promoteOnMerge: true },
    },
  ])
    await request(
      `/api/worker/executions/${edit.execution.id}/project-definition`,
      "POST",
      { leaseToken: edit.execution.leaseToken, ...body },
      worker,
    );
  const after = store.require("projects", project.id);
  assert.equal(after.allowContainerEngine, false);
  assert.equal(after.data?.promoteOnMerge, false);
  // Saving records the worker's immutable snapshot on the project.
  const saved = await request(
    `/api/sessions/${session.id}/data/save-default`,
    "POST",
  );
  assert.equal(saved.status, 202);
  await runOperations();
  assert.deepEqual(store.require("projects", project.id).data, {
    promoteOnMerge: false,
    snapshot: "snap1",
    volumes: ["home"],
    savedAt: "2026-10-01T00:00:00.000Z",
    savedFrom: session.id,
  });
  // The worker may only promote merged data while the owner opts in.
  const promote = () =>
    request(
      `/api/worker/projects/${project.id}/data`,
      "POST",
      {
        snapshot: "snap2",
        volumes: ["home"],
        savedAt: "2026-10-02T00:00:00.000Z",
        savedFrom: session.id,
      },
      worker,
    );
  assert.equal((await promote()).status, 409);
  await request(`/api/projects/${project.id}`, "PATCH", {
    data: { promoteOnMerge: true },
  });
  assert.equal((await promote()).status, 200);
  assert.equal(store.require("projects", project.id).data?.snapshot, "snap2");
  // Reset waits for the agent, then recreates the data and prepares again.
  assert.equal(
    (await request(`/api/sessions/${session.id}/data/reset`, "POST")).status,
    409,
  );
  domain.complete(edit.execution.id, edit.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  calls.length = 0;
  assert.equal(
    (await request(`/api/sessions/${session.id}/data/reset`, "POST")).status,
    202,
  );
  // One operation resets the data and prepares the environment again.
  await runOperations();
  assert.deepEqual(
    calls.map((c) => c.op),
    ["reset-data"],
  );
  assert.equal(store.require("environments", session.id).status, "ready");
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
    { archived: true, allowContainerEngine: true },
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
test("files of a session that was never prepared explain why they are missing", async (t) => {
  const { request, store, session } = setup(t);
  const path = `/api/sessions/${session.id}`;
  for (const url of [path + "/files", path + "/file?path=README.md"]) {
    const response = await request(url);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /not prepared yet/);
  }
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "ready",
    revision: "a".repeat(40),
  });
  assert.equal((await request(path + "/file?path=README.md")).status, 200);
});

test("preview readiness is reported separately and only the current worker start can update it", async (t) => {
  const { store, session, request, domain } = setup(t);
  const environment = store.require("environments", session.id);
  store.put("environments", {
    ...environment,
    status: "ready",
    generation: 2,
    services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
    preview: { status: "starting", attempt: "current" },
  });
  const report = (attempt: string, generation = 2, authorization = true) =>
    request(
      `/api/worker/environments/${session.id}/preview`,
      "POST",
      { generation, preview: { status: "ready", attempt } },
      authorization ? { Authorization: "Bearer worker-test-secret" } : {},
    );
  assert.equal((await report("current", 2, false)).status, 401);
  assert.equal((await report("old")).status, 200);
  assert.equal(
    store.require("environments", session.id).preview?.status,
    "starting",
  );
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/preview`, "POST", {
        port: 5173,
      })
    ).status,
    409,
  );
  await report("current", 1);
  assert.equal(
    store.require("environments", session.id).preview?.status,
    "starting",
  );
  await report("current");
  assert.equal(
    (
      await request(`/api/sessions/${session.id}/preview`, "POST", {
        port: 5173,
      })
    ).status,
    200,
  );
  store.put("environments", {
    ...store.require("environments", session.id),
    preview: {
      status: "failed",
      attempt: "current",
      error: "Preview process exited",
    },
  });
  const diagnostics = domain.sessionDiagnostics(session.id, "local-owner");
  assert.equal(diagnostics.environments[0].status, "ready");
  assert.equal(
    diagnostics.environments[0].preview?.error,
    "Preview process exited",
  );
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "sleeping",
  });
  await report("current");
  assert.equal(
    store.require("environments", session.id).preview?.status,
    "failed",
  );
  store.close();
});
test("the worker names new sessions after their opening request unless the owner renamed them", async (t) => {
  const { request, domain, project, session } = setup(t);
  const worker = { Authorization: "Bearer worker-test-secret" };
  const renamed = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Add a dark mode toggle",
    requestId: "second",
  });
  domain.store.put("executions", {
    ...domain.store.list("executions", { sessionId: renamed.id })[0],
    status: "succeeded",
  });
  domain.store.put("sessions", {
    ...domain.store.require("sessions", renamed.id),
    activeExecutionId: undefined,
    writer: null,
    status: "idle",
  });
  const pending = await (
    await request("/api/worker/titles", "POST", {}, worker)
  ).json();
  assert.deepEqual(pending, [
    { sessionId: session.id, prompt: "Discuss" },
    { sessionId: renamed.id, prompt: "Add a dark mode toggle" },
  ]);
  assert.equal(
    (
      await request(`/api/sessions/${renamed.id}`, "PATCH", {
        title: "Owner title",
      })
    ).status,
    200,
  );
  for (const [id, title] of [
    [session.id, "Discuss the options"],
    [renamed.id, "Dark mode toggle"],
  ])
    assert.equal(
      (
        await request(
          `/api/worker/sessions/${id}/title`,
          "POST",
          { title },
          worker,
        )
      ).status,
      200,
    );
  assert.equal(
    domain.store.require("sessions", session.id).title,
    "Discuss the options",
  );
  assert.equal(
    domain.store.require("sessions", renamed.id).title,
    "Owner title",
  );
  assert.deepEqual(
    await (await request("/api/worker/titles", "POST", {}, worker)).json(),
    [],
  );
});

test("owner edits settle a project's definition and re-tuning hands it back to the next Build turn", async (t) => {
  const { request, store, project } = setup(t);
  assert.equal(store.require("projects", project.id).tuned, undefined);
  // Saving other settings with the same definition does not settle it.
  await request(`/api/projects/${project.id}`, "PATCH", {
    instructions: "Keep scope",
    definition: { ...defaultDefinition() },
  });
  assert.equal(store.require("projects", project.id).tuned, undefined);
  await request(`/api/projects/${project.id}`, "PATCH", {
    definition: { ...defaultDefinition(), start: "npm run dev" },
  });
  assert.equal(store.require("projects", project.id).tuned?.by, "owner");
  const retuned = await request(`/api/projects/${project.id}/retune`, "POST");
  assert.equal(retuned.status, 200);
  assert.equal(store.require("projects", project.id).tuned, undefined);
  assert.equal(
    store.require("projects", project.id).definition.start,
    "npm run dev",
  );
});
test("an owner's save reaches the project only once it proves itself; a failure starts a fix turn and a flagged save is recorded", async (t) => {
  const {
    request,
    domain,
    session,
    project,
    store,
    worker,
    calls,
    runOperations,
  } = setup(t);
  try {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    const original = store.require("projects", project.id).definition;
    let proof: Record<string, unknown> = { passed: true };
    let settle!: () => void;
    let proving = Promise.resolve();
    const operate = worker.operate;
    worker.operate = async (op) => {
      if (op.kind !== "prove") return operate(op);
      await proving;
      const definition = op.input.definition as EnvironmentDefinition;
      return {
        status: "succeeded",
        environment: {
          status: "ready",
          services: [],
          definition,
          revision: "b".repeat(40),
        },
        result: { definition, ...proof },
      };
    };
    const save = (start: string, extra: object = {}) =>
      request(`/api/sessions/${session.id}/environment`, "PATCH", {
        definition: { ...defaultDefinition(), start, test: "go test ./..." },
        saveProject: true,
        ...extra,
      });
    // The project waits while the proof runs.
    proving = new Promise((done) => (settle = done));
    const pending = await save("go run . --port 3000");
    assert.equal(pending.status, 202);
    assert.equal((await pending.json()).validation.status, "running");
    assert.deepEqual(
      store.require("projects", project.id).definition,
      original,
    );
    const run = runOperations();
    settle();
    await run;
    const passed = store.require("projects", project.id);
    assert.equal(passed.definition.start, "go run . --port 3000");
    assert.equal(passed.tuned?.by, "owner");
    assert.equal(passed.tuned?.validation?.status, "passed");
    assert.equal(passed.tuned?.revision, "b".repeat(40));
    assert.equal(
      store.require("environments", session.id).validation?.status,
      "passed",
    );

    // A failing proof keeps the project's definition and asks the agent to fix it.
    proof = {
      passed: false,
      step: "test",
      exitCode: 1,
      error:
        "The test command failed with exit code 1: go test ./...\nfork/exec /tmp/go-build1/a.test: permission denied",
    };
    assert.equal((await save("go run . --port 4000")).status, 202);
    await runOperations();
    assert.equal(
      store.require("projects", project.id).definition.start,
      "go run . --port 3000",
    );
    const failed = store.require("environments", session.id).validation!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.step, "test");
    assert.match(failed.output!, /permission denied/);
    const fix = domain.claim()!;
    assert.equal(fix.execution.editable, true);
    assert.equal(fix.execution.kind, "turn");
    const message = fix.messages.find((m) => m.id === fix.execution.messageId)!;
    assert.equal(message.role, "system");
    assert.match(message.content, /validation failed at test \(exit code 1\)/);
    assert.match(message.content, /go run \. --port 4000/);
    assert.match(message.content, /flag:\{reason\}/);
    domain.complete(fix.execution.id, fix.execution.leaseToken!, {
      status: "succeeded",
      output: "Fixed",
    });

    // Saving anyway records the flag without a proof.
    const flagged = await save("go run . --port 5000", {
      flag: { reason: "Upstream tests are red" },
    });
    assert.equal(flagged.status, 200);
    const tuned = store.require("projects", project.id).tuned!;
    assert.equal(
      store.require("projects", project.id).definition.start,
      "go run . --port 5000",
    );
    assert.equal(tuned.validation?.status, "flagged");
    assert.equal(tuned.validation?.reason, "Upstream tests are red");
    assert.equal(tuned.validation?.by, "owner");
    assert.equal(calls.filter((c) => c.op === "prove").length, 2);
  } finally {
    store.close();
  }
});
test("an agent's saved definition records its validation, and a turn whose validation it could not fix asks the owner", async (t) => {
  const { request, domain, session, project, store } = setup(t);
  try {
    const worker = { Authorization: "Bearer worker-test-secret" };
    const discuss = domain.claim()!;
    domain.complete(discuss.execution.id, discuss.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    domain.message(session.id, "local-owner", {
      content: "Tune the environment",
      attachments: [],
      requestId: "edit",
      mode: "build",
    });
    const edit = domain.claim()!;
    const save = (validation: object) =>
      request(
        `/api/worker/executions/${edit.execution.id}/project-definition`,
        "POST",
        {
          leaseToken: edit.execution.leaseToken,
          definition: { ...defaultDefinition(), test: "go test ./..." },
          validation,
        },
        worker,
      );
    const at = "2026-10-16T00:00:00.000Z";
    // Only a passing or flagged definition is saved.
    assert.equal(
      (await save({ status: "failed", step: "test", by: "agent", at })).status,
      400,
    );
    const before = store.cursor();
    assert.equal(
      (
        await save({
          status: "flagged",
          step: "test",
          exitCode: 1,
          reason: "Upstream tests are red",
          by: "agent",
          at,
        })
      ).status,
      200,
    );
    assert.equal(
      store.require("projects", project.id).tuned?.validation?.status,
      "flagged",
    );
    assert.equal(
      store.require("environments", session.id).validation?.status,
      "flagged",
    );
    // The save alone announces the session's changed environment: open views
    // update even if the worker's later report never arrives.
    assert.ok(
      store
        .events(before, 100, session.id)
        .some((e) => e.type === "environment.updated"),
    );
    // Saving it again changes nothing shown, so it announces nothing.
    const resaved = store.cursor();
    assert.equal(
      (
        await save({
          status: "flagged",
          step: "test",
          exitCode: 1,
          reason: "Upstream tests are red",
          by: "agent",
          at,
        })
      ).status,
      200,
    );
    assert.ok(
      !store
        .events(resaved, 100, session.id)
        .some((e) => e.type === "environment.updated"),
    );
    domain.complete(edit.execution.id, edit.execution.leaseToken!, {
      status: "failed",
      output: "The tests need a database I cannot start. Should I add one?",
      error: "Validation still fails after 2 fix rounds: Test command.",
      question: true,
    });
    assert.equal(store.require("sessions", session.id).status, "question");
    domain.message(session.id, "local-owner", {
      content: "Try again",
      attachments: [],
      requestId: "again",
      mode: "build",
    });
    const again = domain.claim()!;
    domain.complete(again.execution.id, again.execution.leaseToken!, {
      status: "failed",
      output: "",
      error: "Provider execution failed",
    });
    assert.equal(store.require("sessions", session.id).status, "blocked");
  } finally {
    store.close();
  }
});

test("an owner's proof holds the session: turns wait, environment changes are refused, and stale or superseded results save nothing", async (t) => {
  const { request, domain, session, project, store, worker, runOperations } =
    setup(t);
  try {
    const first = domain.claim()!;
    domain.complete(first.execution.id, first.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    let proof: Record<string, unknown> = { passed: true };
    let settle!: () => void;
    const operate = worker.operate;
    worker.operate = async (op) => {
      if (op.kind !== "prove") return operate(op);
      await new Promise<void>((done) => (settle = done));
      const definition = op.input.definition as EnvironmentDefinition;
      return {
        status: "succeeded",
        environment: {
          status: "ready",
          services: [],
          definition,
          revision: "c".repeat(40),
        },
        result: { definition, ...proof },
      };
    };
    // The worker claims the proof, which finishes once settled.
    const settled = async () => {
      const run = runOperations();
      settle();
      await run;
    };
    const definition = (test: string) => ({
      ...defaultDefinition(),
      test,
    });
    const save = (test: string, extra: object = {}) =>
      request(`/api/sessions/${session.id}/environment`, "PATCH", {
        definition: definition(test),
        saveProject: true,
        ...extra,
      });
    const environment = () => store.require("environments", session.id);
    const projectDefinition = () =>
      store.require("projects", project.id).definition;

    assert.equal((await save("go test ./...")).status, 202);
    // While it runs, nothing else changes the session's environment...
    assert.equal((await save("false")).status, 409);
    assert.equal((await save("false", { flag: {} })).status, 409);
    assert.equal(
      (await request(`/api/sessions/${session.id}/environment/prepare`, "POST"))
        .status,
      409,
    );
    assert.equal(
      (await request(`/api/sessions/${session.id}/control`, "POST")).status,
      409,
    );
    assert.equal(environment().definition.test, "go test ./...");
    // ...and an editable turn waits for it.
    domain.message(session.id, "local-owner", {
      content: "Change the code",
      attachments: [],
      requestId: "during-proof",
      mode: "build",
    });
    assert.ok(!domain.claim());
    // The owner saves a newer default in project settings meanwhile.
    const newer = { ...projectDefinition(), test: "make check" };
    assert.equal(
      (
        await request(`/api/projects/${project.id}`, "PATCH", {
          definition: newer,
        })
      ).status,
      200,
    );
    await settled();
    // The older proof does not replace the newer default.
    assert.equal(projectDefinition().test, "make check");
    assert.equal(environment().validation?.status, "failed");
    assert.match(
      environment().validation!.output!,
      /project's definition changed while it was being validated/,
    );
    // Once it finished, the waiting turn starts.
    const waiting = domain.claim()!;
    assert.equal(waiting.execution.editable, true);
    domain.complete(waiting.execution.id, waiting.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });

    // A proof the worker reports for another definition, or superseded,
    // certifies nothing and asks no agent to repair it.
    for (const reported of [
      { superseded: true, passed: false },
      { definition: definition("true"), passed: true },
    ]) {
      proof = reported;
      assert.equal((await save("false")).status, 202);
      await settled();
      assert.equal(projectDefinition().test, "make check");
      assert.equal(environment().validation?.status, "failed");
      assert.match(
        environment().validation!.output!,
        /session's definition changed while it was being validated/,
      );
      assert.ok(!domain.claim());
    }

    // A completion whose proof is no longer the session's latest is dropped.
    proof = { passed: true };
    assert.equal((await save("go vet ./...")).status, 202);
    store.put("environments", {
      ...environment(),
      validation: {
        status: "running",
        id: "newer",
        at: new Date().toISOString(),
      },
    });
    await settled();
    assert.equal(projectDefinition().test, "make check");
    assert.equal(environment().validation?.id, "newer");

    // A proof whose worker stopped is not left running: once its lease
    // expires, a new process over the same database reports it interrupted.
    const database = resolve(
      mkdtempSync(resolve(tmpdir(), "proof-restart-")),
      "db.sqlite",
    );
    const before = new Store(database);
    const restarted = new Domain(before);
    const restartedSession = restarted.createSession("local-owner", {
      projectId: restarted.createProject("local-owner", "Restart").id,
      prompt: "Discuss",
      requestId: "restart",
    });
    restarted.operations.request(restartedSession, "prove", {
      definition: defaultDefinition(),
      base: "",
    });
    const claimed = before.transaction(() => restarted.operations.claim())!;
    before.put("operations", {
      ...claimed.operation,
      leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    before.close();
    const after = new Store(database);
    new Domain(after).recover();
    const recovered = after.require("environments", restartedSession.id);
    after.close();
    assert.equal(recovered.validation?.status, "failed");
    assert.match(recovered.validation!.output!, /interrupted/);
  } finally {
    store.close();
  }
});
test("under manual control, an owner's proof blocks every manual change until it finishes, and its result reports a changed checkout", async (t) => {
  const {
    request,
    domain,
    session,
    project,
    store,
    gateway,
    worker,
    runOperations,
  } = setup(t);
  try {
    const first = domain.claim()!;
    domain.complete(first.execution.id, first.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    assert.equal(
      (await request(`/api/sessions/${session.id}/control`, "POST")).status,
      200,
    );
    assert.equal(store.require("sessions", session.id).writer, "owner");
    let settle!: () => void;
    let proof: Record<string, unknown> = { passed: true };
    const ops: string[] = [];
    const call = gateway.call.bind(gateway);
    gateway.call = async (op, s, e, input) => {
      ops.push(op);
      return call(op, s, e, input);
    };
    const operate = worker.operate;
    worker.operate = async (op) => {
      if (op.kind !== "prove") return operate(op);
      await new Promise<void>((done) => (settle = done));
      const definition = op.input.definition as EnvironmentDefinition;
      return {
        status: "succeeded",
        environment: { status: "ready", services: [], definition },
        result: { definition, ...proof },
      };
    };
    const save = () =>
      request(`/api/sessions/${session.id}/environment`, "PATCH", {
        definition: { ...defaultDefinition(), test: "go test ./..." },
        saveProject: true,
      });
    assert.equal((await save()).status, 202);
    ops.length = 0;
    const path = `/api/sessions/${session.id}`;
    const refused = [
      await request(`${path}/file`, "PUT", {
        path: "main.go",
        content: "package main",
        version: "v",
      }),
      await request(`${path}/commands`, "POST", { command: "touch main.go" }),
      await request(`${path}/checkpoints`, "POST", { label: "Mine" }),
      await request(`${path}/checkpoints/${"a".repeat(40)}/restore`, "POST"),
      await request(`${path}/control`, "DELETE"),
      await request(`${path}/data/reset`, "POST"),
      await request(`${path}/data/save-default`, "POST"),
    ];
    for (const r of refused) {
      assert.equal(r.status, 409);
      assert.match((await r.json()).error, /being validated/);
    }
    // None of them reached the runtime.
    assert.deepEqual(ops, []);
    // The worker found the checkout changed during the proof: nothing is saved.
    proof = {
      passed: false,
      superseded: true,
      error:
        "The session's code changed while its definition was being validated",
    };
    const run = runOperations();
    settle();
    await run;
    assert.notEqual(
      store.require("projects", project.id).definition.test,
      "go test ./...",
    );
    const validation = store.require("environments", session.id).validation!;
    assert.equal(validation.status, "failed");
    assert.match(validation.output!, /code changed while its definition/);
    // Afterwards manual work continues.
    assert.equal(
      (await request(`${path}/commands`, "POST", { command: "true" })).status,
      200,
    );
  } finally {
    store.close();
  }
});

test("Plan turns explicitly revise identities, reject stale writes, and deduplicate publication retries", async (t) => {
  const { request, domain, store, session, project } = setup(t);
  const job = domain.claim()!;
  assert.equal(job.execution.editable, false);
  const headers = { Authorization: "Bearer worker-test-secret" };
  const publish = (artifact: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/evidence`,
      "POST",
      { leaseToken: job.execution.leaseToken, artifact },
      headers,
    );
  const create = {
    action: "create",
    requestId: "create-plan",
    kind: "plan",
    name: "Plan",
    content: "Original decisions",
    mime: "text/markdown",
  };
  const first = (await (await publish(create)).json()).artifact;
  const retry = (await (await publish(create)).json()).artifact;
  assert.deepEqual(retry, first);
  assert.equal(
    (await publish({ ...create, content: "Different request" })).status,
    409,
  );
  const separate = (
    await (await publish({ ...create, requestId: "another-plan" })).json()
  ).artifact;
  assert.notEqual(first.artifactId, separate.artifactId);
  const update = {
    ...create,
    action: "update",
    requestId: "extend-plan",
    artifactId: first.artifactId,
    expectedVersionId: first.id,
    name: "Extended plan",
    content: "Original decisions\nNew scope",
  };
  const second = (await (await publish(update)).json()).artifact;
  assert.equal(second.artifactId, first.artifactId);
  assert.equal(second.version, 2);
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await (await publish(update)).json()).artifact, second);
  assert.equal(
    (await publish({ ...update, requestId: "stale-plan" })).status,
    409,
  );
  assert.equal(
    (
      await publish({
        ...update,
        requestId: "wrong-kind",
        kind: "document",
        expectedVersionId: second.id,
      })
    ).status,
    409,
  );
  assert.equal(
    (await publish({ ...update, requestId: "unknown", artifactId: "missing" }))
      .status,
    404,
  );
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Other",
    requestId: "other",
  });
  const foreign = domain.artifact(other, {
    kind: "plan",
    name: "Private",
    content: "Elsewhere",
    mime: "text/markdown",
  });
  assert.equal(
    (
      await publish({
        ...update,
        requestId: "foreign",
        artifactId: foreign.artifactId,
        expectedVersionId: foreign.id,
      })
    ).status,
    404,
  );
  const system = domain.systemArtifact(session, "checks", {
    kind: "test",
    name: "Checks",
    content: "Exit code: 0",
    mime: "text/plain",
  });
  assert.equal(
    (
      await publish({
        ...update,
        requestId: "trusted",
        kind: "test",
        artifactId: system.artifactId,
        expectedVersionId: system.id,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await publish({
        kind: "plan",
        name: "Old implicit format",
        content: "No action",
        mime: "text/markdown",
      })
    ).status,
    400,
  );
  const view = domain.view(session.id, "local-owner");
  assert.deepEqual(
    view.artifacts
      .filter((a) => a.kind === "plan")
      .map((a) => [a.name, a.version]),
    [
      ["Plan", 1],
      ["Extended plan", 2],
    ],
  );
  assert.equal(
    store.require("artifacts", first.id).content,
    "Original decisions",
  );
  assert.equal(store.require("artifacts", first.id).name, "Plan");
  const renameOnly = await publish({
    ...update,
    name: undefined,
    requestId: "retain-title",
    expectedVersionId: second.id,
  });
  assert.equal((await renameOnly.json()).artifact.name, "Extended plan");
});

test("artifact discovery pages past recent contents and reads complete exact versions within its session", async (t) => {
  const { request, domain, store, session, project } = setup(t);
  const old = domain.artifact(session, {
    kind: "plan",
    name: "Older plan",
    content: "Start\n" + "x".repeat(30_000) + "\nEnd",
    mime: "text/markdown",
  });
  for (let i = 0; i < 105; i++)
    domain.artifact(session, {
      kind: "plan",
      name: `Plan ${i}`,
      content: "Scope",
      mime: "text/markdown",
    });
  const job = domain.claim()!;
  assert.equal(
    job.artifacts.some((a) => a.id === old.id),
    false,
  );
  assert.equal(job.plans?.length, 21);
  const read = (artifact: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/artifacts`,
      "POST",
      { leaseToken: job.execution.leaseToken, artifact },
      { Authorization: "Bearer worker-test-secret" },
    );
  const page = await (
    await read({ action: "list", kind: "plan", offset: 100, limit: 5 })
  ).json();
  assert.equal(page.items.length, 5);
  assert.equal(page.nextOffset, 105);
  assert.equal("content" in page.items[0], false);
  const last = await (
    await read({ action: "list", kind: "plan", offset: page.nextOffset })
  ).json();
  assert.equal(last.items[0].id, old.id);
  assert.equal(last.nextOffset, undefined);
  const head = await (await read({ action: "read", id: old.id })).json();
  const tail = await (
    await read({ action: "read", id: old.id, offset: head.nextOffset })
  ).json();
  assert.equal(head.content + tail.content, old.content);
  assert.equal(head.artifactId, old.artifactId);
  assert.equal(tail.nextOffset, undefined);
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Other",
    requestId: "foreign-read",
  });
  const foreign = domain.artifact(other, {
    kind: "plan",
    name: "Private",
    content: "Other session",
    mime: "text/markdown",
  });
  assert.equal((await read({ action: "read", id: foreign.id })).status, 404);
  assert.equal(
    (await read({ action: "read", id: old.id, limit: 100_001 })).status,
    400,
  );
  const binary = domain.artifact(session, {
    kind: "screenshot",
    name: "Image",
    content: "aW1hZ2U=",
    mime: "image/png",
  });
  const image = await (await read({ action: "read", id: binary.id })).json();
  assert.equal(image.binary, true);
  assert.equal(image.content, "");
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.equal((await read({ action: "read", id: old.id })).status, 200);
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal((await read({ action: "read", id: old.id })).status, 409);
});
test("session views stay small with large screenshots, whose content loads on demand", async (t) => {
  const { request, domain, store, session } = setup(t);
  // Each payload alone exceeds the 30 KB view budget. Two identities test
  // ordering/version selection without storing megabytes of redundant images.
  const image = randomBytes(48_000);
  const shots = Array.from({ length: 2 }, (_, i) => {
    const first = domain.artifact(session, {
      kind: "screenshot",
      name: `Screen ${i}`,
      content: randomBytes(48_000).toString("base64"),
      mime: "image/png",
    });
    return domain.artifact(session, {
      kind: "screenshot",
      name: `Screen ${i}`,
      content: image.toString("base64"),
      mime: "image/png",
      artifactId: first.artifactId,
    });
  });
  const attachment = domain.artifact(session, {
    kind: "attachment",
    name: "photo.png",
    content: randomBytes(48_000).toString("base64"),
    mime: "image/png",
  });
  const long = domain.artifact(session, {
    kind: "document",
    name: "Long notes",
    content: "Start\n" + "x".repeat(40_000) + "\nEnd",
    mime: "text/markdown",
  });
  const plan = domain.artifact(session, {
    kind: "plan",
    name: "Plan",
    content: "Small plan",
    mime: "text/markdown",
    revision: "a".repeat(40),
  });
  const run = domain.artifact(session, {
    kind: "test",
    name: "npm test",
    content: "Exit code: 1\n" + "not ok\n".repeat(10_000),
    mime: "text/plain",
  });
  const response = await request(`/api/sessions/${session.id}`);
  const body = await response.text();
  assert.ok(body.length < 30_000, `the view is ${body.length} characters`);
  const view = JSON.parse(body);
  // The newest version of each artifact, oldest first, as before.
  assert.deepEqual(
    view.artifacts.map((a: any) => a.id),
    [...shots, attachment, long, plan, run].map((a) => a.id),
  );
  const listed = new Map<string, any>(
    view.artifacts.map((a: any) => [a.id, a]),
  );
  for (const shot of shots)
    assert.deepEqual(listed.get(shot.id), {
      id: shot.id,
      artifactId: shot.artifactId,
      kind: "screenshot",
      name: shot.name,
      version: 2,
      createdAt: shot.createdAt,
      mime: "image/png",
      sessionId: session.id,
      contentLength: shot.content.length,
    });
  assert.equal(listed.get(attachment.id).content, undefined);
  assert.equal(listed.get(attachment.id).name, "photo.png");
  assert.equal(listed.get(long.id).content, undefined);
  assert.equal(listed.get(long.id).contentLength, long.content.length);
  assert.equal(listed.get(long.id).projectId, session.projectId);
  // Small text stays inline with its whole record; tests report their result.
  assert.deepEqual(listed.get(plan.id), {
    ...plan,
    contentLength: plan.content.length,
  });
  assert.equal(listed.get(run.id).content, undefined);
  assert.equal(listed.get(run.id).exitCode, 1);
  // Pickers still list every version, without content.
  assert.equal(
    view.artifactIndex.filter((v: any) => v.kind === "screenshot").length,
    4,
  );
  assert.ok(view.artifactIndex.every((v: any) => !("content" in v)));

  // Metadata reads come from the covering index, never scanning records or
  // reading the content of every version.
  const prepare = store.db.prepare.bind(store.db),
    plans: string[] = [];
  store.db.prepare = ((sql: string) => {
    plans.push(
      prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(
          ...sql
            .split("?")
            .slice(1)
            .map(() => session.id),
        )
        .map((r) => String(r.detail))
        .join(" | "),
    );
    return prepare(sql);
  }) as typeof store.db.prepare;
  store.viewArtifacts(session.id);
  store.artifactIndex(session.id);
  store.artifactHeads(session.id);
  store.db.prepare = prepare;
  for (const detail of plans) {
    assert.match(detail, /COVERING INDEX artifact_metadata/);
    assert.doesNotMatch(detail, /SCAN records/);
  }
  // Images stream as bytes the browser may keep; text reads in full.
  const bytes = await request(`/api/artifacts/${shots[0].id}/content`);
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers.get("content-type"), "image/png");
  assert.match(bytes.headers.get("cache-control")!, /immutable/);
  assert.equal(bytes.headers.get("x-content-type-options"), "nosniff");
  assert.ok(Buffer.from(await bytes.arrayBuffer()).equals(image));
  const full = await (await request(`/api/artifacts/${long.id}`)).json();
  assert.equal(full.content, long.content);
  const text = await request(`/api/artifacts/${long.id}/content`);
  assert.equal(text.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(text.headers.get("content-disposition"), "attachment");
  assert.equal(await text.text(), long.content);
  // Agent output never renders as a page: other image types download.
  const vector = domain.artifact(session, {
    kind: "screenshot",
    name: "Vector",
    content: Buffer.from("<svg onload='alert(1)'/>").toString("base64"),
    mime: "image/svg+xml",
  });
  const svg = await request(`/api/artifacts/${vector.id}/content`);
  assert.equal(svg.headers.get("content-type"), "application/octet-stream");
  assert.equal(svg.headers.get("content-disposition"), "attachment");
  assert.match(svg.headers.get("content-security-policy")!, /sandbox/);
  assert.equal((await request(`/api/artifacts/missing/content`)).status, 404);
  // Turns still receive the images themselves, to write for the agent.
  const job = domain.claim()!;
  assert.equal(
    job.artifacts.find((a) => a.id === shots[0].id)?.content,
    image.toString("base64"),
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
test("a turn's update notice commits with the follow report that moves the agent's baseline", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const job = domain.claim()!;
  const a = "a".repeat(40),
    b = "b".repeat(40);
  const main = {
    branch: "main",
    revision: b,
    since: a,
    commits: 1,
    untrustedCommitSubjects: ["Change server"],
    areas: [{ path: "server/", files: 1 }],
    status: "updated" as const,
  };
  const follow = {
    sourceId: "repo",
    branch: "main",
    status: "current",
    seenRevision: b,
    revision: b,
    moved: { from: a, to: b, commits: 1 },
    reported: true,
    at: "2026-11-13T00:00:00.000Z",
  };
  const send = (turn: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/evidence`,
      "POST",
      { leaseToken: job.execution.leaseToken, follow, turn },
      { Authorization: "Bearer worker-test-secret" },
    );
  // A notice the store can't keep is refused with the report, which then
  // leaves the baseline where it was.
  assert.equal((await send({ followed: true, main: { bad: 1 } })).status, 400);
  assert.equal(
    store.require("environments", session.id).upstream?.reportedRevision,
    undefined,
  );
  assert.equal((await send({ followed: true, main })).status, 200);
  assert.equal(
    store.require("environments", session.id).upstream?.reportedRevision,
    b,
  );
  // The worker's response is lost here: the recovered attempt, from what was
  // stored, doesn't follow again and tells the agent the same.
  const saved = domain.turnOf(store.require("executions", job.execution.id));
  assert.equal(saved.followed, true);
  assert.equal(turnFollow(job.follow, saved), undefined);
  assert.deepEqual(
    turnMain(job.follow, undefined, saved.main, undefined),
    main,
  );
});
test("claims carry the follow policy, and a follow report records upstream, the update checkpoints and invalidates reviews", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const job = domain.claim()!;
  // The opening message is a Plan turn: it follows, deferring conflicts.
  assert.deepEqual(job.follow, { code: "follow", conflicts: "defer" });
  const a = "a".repeat(40),
    b = "b".repeat(40);
  store.put("deliveries", {
    ...entity(),
    projectId: project.id,
    sessionId: session.id,
    requestedBy: "local-owner",
    mode: "merge_main",
    status: "blocked",
    reviewedRevision: a,
    findings: [],
    repairs: 0,
    maxRepairs: 1,
  });
  const r = await request(
    `/api/worker/executions/${job.execution.id}/evidence`,
    "POST",
    {
      leaseToken: job.execution.leaseToken,
      follow: {
        sourceId: "repo",
        branch: "trunk",
        status: "current",
        seenRevision: b,
        revision: b,
        moved: { from: a, to: b, commits: 3 },
        reported: true,
        at: "2026-11-13T00:00:00.000Z",
        checkpoints: [
          {
            revision: b,
            label: "Updated to trunk bbbbbbb (+3 commits)",
            baseRevision: b,
            update: {
              branch: "trunk",
              from: a,
              to: b,
              commits: 3,
              kind: "after",
            },
          },
        ],
      },
    },
    { Authorization: "Bearer worker-test-secret" },
  );
  assert.equal(r.status, 200);
  const environment = store.require("environments", session.id);
  assert.equal(environment.upstream?.status, "current");
  assert.equal(environment.upstream?.reportedRevision, b);
  assert.equal(environment.upstream?.lastUpdate?.commits, 3);
  assert.equal(environment.baseRevision, b);
  const cp = store.recent("checkpoints", session.id, 1)[0];
  assert.equal(cp.update?.kind, "after");
  assert.equal(cp.baseRevision, b);
  // The repository learned its default branch from the remote.
  assert.equal(
    store.require("projects", project.id).sources[0].defaultBranch,
    "trunk",
  );
  // Moved code means the reviewed delivery no longer matches.
  const d = store.all("deliveries", { sessionId: session.id })[0];
  assert.equal(d.reviewedRevision, undefined);
});
test("a draft PR's resolving step that ends without a question but leaves conflicts stays blocked, without an automatic retry", async (t) => {
  const { domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  store.put("environments", {
    ...store.require("environments", session.id),
    upstream: {
      sourceId: "repo",
      branch: "main",
      status: "conflicted",
      conflictPaths: ["code.txt"],
    },
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  const step = domain.claim()!;
  assert.equal(step.follow?.code, "resolve");
  domain.complete(step.execution.id, step.execution.leaseToken!, {
    status: "succeeded",
    output: "Left them",
  });
  const delivery = store.require("deliveries", d.id);
  assert.equal(delivery.status, "blocked");
  assert.equal(delivery.autoRetry, undefined);
  assert.match(delivery.error!, /Conflicts from updating to main remain/);
  assert.equal(
    store.all("executions", { sessionId: session.id, status: "queued" }).length,
    0,
  );
});
test("an owner's own definition marks the session as tuned; returning to the project's clears it", async (t) => {
  const { request, store, project, session } = setup(t);
  const patch = (definition: object) =>
    request(`/api/sessions/${session.id}/environment`, "PATCH", { definition });
  const own = {
    ...store.require("projects", project.id).definition,
    test: "x",
  };
  assert.equal((await patch(own)).status, 200);
  assert.equal(
    store.require("environments", session.id).localDefinition?.by,
    "owner",
  );
  assert.equal(
    (await patch(store.require("projects", project.id).definition)).status,
    200,
  );
  const environment = store.require("environments", session.id);
  assert.equal(environment.localDefinition, undefined);
  assert.equal(
    environment.definitionBasis,
    definitionHash(store.require("projects", project.id).definition),
  );
});
test("a draft PR with a conflicted update to main resolves it in a scoped step before its review", async (t) => {
  const { domain, store, project, session } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "o/r",
        profile: "git_source",
        remote: "https://github.com/o/r",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const j = domain.claim()!;
  domain.complete(j.execution.id, j.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const conflicted = (paths?: string[]) =>
    store.put("environments", {
      ...store.require("environments", session.id),
      upstream: paths
        ? {
            sourceId: "repo",
            branch: "main",
            status: "conflicted",
            conflictPaths: paths,
          }
        : { sourceId: "repo", branch: "main", status: "current" },
    });
  conflicted(["code.txt"]);
  const d = domain.requestDelivery(session.id, "local-owner");
  assert.equal(d.status, "repairing");
  const step = domain.claim()!;
  assert.equal(step.execution.kind, "repair");
  assert.equal(step.follow?.code, "resolve");
  assert.match(
    step.messages.at(-1)!.content,
    /resolve the merge conflicts left by updating this session to main \(code\.txt\)/,
  );
  // Conflicts left unresolved stop the delivery instead of reviewing.
  domain.complete(step.execution.id, step.execution.leaseToken!, {
    status: "succeeded",
    output: "Needs a decision",
    question: true,
  });
  let delivery = store.require("deliveries", d.id);
  assert.equal(delivery.status, "blocked");
  assert.match(
    delivery.error!,
    /Conflicts from updating to main remain.*code\.txt/,
  );
  assert.equal(
    store.all("executions", { sessionId: session.id, status: "queued" }).length,
    0,
  );
  // A retry runs the resolving step again; once resolved, the review follows.
  domain.retryDeliveryReview(session.id, "local-owner", "retry-1");
  const again = domain.claim()!;
  assert.equal(again.execution.kind, "repair");
  assert.equal(again.follow?.code, "resolve");
  conflicted();
  domain.complete(again.execution.id, again.execution.leaseToken!, {
    status: "succeeded",
    output: "Resolved",
    revision: "c".repeat(40),
  });
  delivery = store.require("deliveries", d.id);
  assert.equal(delivery.status, "reviewing");
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.follow?.code, "skip");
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
test("an attachment uploads as its own bytes and answers without its content", async (t) => {
  const { app, session, request } = setup(t);
  const bytes = randomBytes(300_000);
  const upload = (
    body: Uint8Array<ArrayBuffer>,
    type: string,
    name = "photo.jpg",
  ) =>
    app.request(
      `${config.origin}/api/sessions/${session.id}/attachments?name=${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: {
          origin: config.origin,
          cookie: ownerCookie,
          "content-type": type,
        },
        body,
      },
    );
  const response = await upload(bytes, "image/jpeg", "Beach photo.jpg");
  assert.equal(response.status, 201);
  const a = await response.json();
  assert.equal(a.name, "Beach photo.jpg");
  assert.equal(a.mime, "image/jpeg");
  assert.equal(a.kind, "attachment");
  assert.equal(a.content, undefined);
  assert.equal(a.contentLength, bytes.toString("base64").length);
  const stored = await request(`/api/artifacts/${a.id}/content`);
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
  assert.equal((await upload(bytes, "image/heic")).status, 415);
  assert.equal(
    (await upload(new Uint8Array(4_000_001), "image/png")).status,
    413,
  );
  assert.equal(
    (await upload(new Uint8Array(4_000_000), "Image/PNG")).status,
    201,
  );
  // Without a declared size, reading stops at the limit.
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 65_536;
      controller.enqueue(new Uint8Array(65_536));
      if (pulled > 7_000_000) controller.close();
    },
  });
  const streamed = await app.request(
    `${config.origin}/api/sessions/${session.id}/attachments?name=big.png`,
    {
      method: "POST",
      headers: {
        origin: config.origin,
        cookie: ownerCookie,
        "content-type": "image/png",
      },
      body: endless,
      duplex: "half",
    } as RequestInit,
  );
  assert.equal(streamed.status, 413);
  assert.ok(pulled < 4_500_000, `read ${pulled} bytes`);
  // Without a name the upload is refused.
  assert.equal(
    (
      await app.request(
        `${config.origin}/api/sessions/${session.id}/attachments`,
        {
          method: "POST",
          headers: {
            origin: config.origin,
            cookie: ownerCookie,
            "content-type": "text/plain",
          },
          body: new TextEncoder().encode("notes"),
        },
      )
    ).status,
    400,
  );
  // The JSON form still works, whatever the media type's case, and also
  // leaves the content out.
  const cased = await app.request(
    `${config.origin}/api/sessions/${session.id}/attachments`,
    {
      method: "POST",
      headers: {
        origin: config.origin,
        cookie: ownerCookie,
        "content-type": "Application/JSON; charset=utf-8",
      },
      body: JSON.stringify({
        name: "cased.md",
        mime: "text/markdown",
        content: Buffer.from("# Cased").toString("base64"),
      }),
    },
  );
  assert.equal(cased.status, 201);
  const json = await request(
    `/api/sessions/${session.id}/attachments`,
    "POST",
    {
      name: "notes.md",
      mime: "text/markdown",
      content: Buffer.from("# Notes").toString("base64"),
    },
  );
  assert.equal(json.status, 201);
  assert.equal((await json.json()).content, undefined);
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

test("merge review and automatic merge are owner settings of ordinary projects", async (t) => {
  const { request, domain, project, store } = setup(t);
  // A project that never set them reviews and waits for the Merge button.
  assert.equal(project.reviewBeforeMerge, undefined);
  assert.equal(project.autoMerge, undefined);
  const saved = await request(`/api/projects/${project.id}`, "PATCH", {
    reviewBeforeMerge: false,
    autoMerge: true,
  });
  assert.equal(saved.status, 200);
  const after = store.require("projects", project.id);
  assert.equal(after.reviewBeforeMerge, false);
  assert.equal(after.autoMerge, true);
  // Other edits leave them as they are.
  await request(`/api/projects/${project.id}`, "PATCH", { name: "Notes" });
  assert.equal(store.require("projects", project.id).reviewBeforeMerge, false);
  assert.equal(store.require("projects", project.id).autoMerge, true);
  const workspace = domain.workspace("local-owner");
  assert.equal(
    (
      await request(`/api/projects/${workspace.id}`, "PATCH", {
        autoMerge: true,
      })
    ).status,
    400,
  );
});

test("sessions can set and update their independent review model like the coding model", async (t) => {
  const { request, domain, project, store } = setup(t);
  const chosen = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "medium" as const,
  };
  const created = await request("/api/sessions", "POST", {
    projectId: project.id,
    prompt: "Start with custom review model",
    reviewModel: chosen,
    requestId: "review-model-create",
  });
  assert.equal(created.status, 201);
  const s = await created.json();
  assert.deepEqual(s.reviewModel, chosen);

  const updatedModel = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "high" as const,
  };
  const patched = await request(`/api/sessions/${s.id}`, "PATCH", {
    reviewModel: updatedModel,
  });
  assert.equal(patched.status, 200);
  assert.deepEqual((await patched.json()).reviewModel, updatedModel);
  assert.deepEqual(store.require("sessions", s.id).reviewModel, updatedModel);

  // Changing reviewModel is refused while a turn is running.
  let job = domain.claim()!;
  if (job.session.id !== s.id) job = domain.claim()!;
  assert.equal(job.session.id, s.id);
  const busy = await request(`/api/sessions/${s.id}`, "PATCH", {
    reviewModel: chosen,
  });
  assert.equal(busy.status, 409);

  // Workspace sessions reject reviewModel on create and patch.
  const workspace = domain.workspace("local-owner");
  const wsSession = domain.createSession("local-owner", {
    projectId: workspace.id,
    prompt: "Workspace chat",
    requestId: "ws-review-check",
  });
  assert.equal(
    (
      await request(`/api/sessions/${wsSession.id}`, "PATCH", {
        reviewModel: chosen,
      })
    ).status,
    400,
  );
});

test("taking manual control preserves a concurrent reviewModel PATCH during checkpoint", async (t) => {
  const { request, domain, store, session, gateway } = setup(t);
  const initial = domain.claim()!;
  domain.complete(initial.execution.id, initial.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });

  const claude = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "medium" as const,
  };
  const codex = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "high" as const,
  };
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        reviewModel: claude,
      })
    ).status,
    200,
  );

  let checkpointEntered!: () => void;
  const waitCheckpoint = new Promise<void>((resolve) => {
    checkpointEntered = resolve;
  });
  let releaseCheckpoint!: () => void;
  const holdCheckpoint = new Promise<void>((resolve) => {
    releaseCheckpoint = resolve;
  });
  const baseCall = gateway.call.bind(gateway);
  gateway.call = async (op, s, execution, input) => {
    if (op === "checkpoint") {
      checkpointEntered();
      await holdCheckpoint;
    }
    return baseCall(op, s, execution, input);
  };

  const controlPromise = request(`/api/sessions/${session.id}/control`, "POST");
  await waitCheckpoint;

  const patchResponse = await request(`/api/sessions/${session.id}`, "PATCH", {
    reviewModel: codex,
  });
  assert.equal(patchResponse.status, 200);
  assert.deepEqual((await patchResponse.json()).reviewModel, codex);

  releaseCheckpoint();
  const controlResponse = await controlPromise;
  assert.equal(controlResponse.status, 200);
  const controlled = await controlResponse.json();
  assert.equal(controlled.writer, "owner");
  assert.deepEqual(controlled.reviewModel, codex);
  assert.deepEqual(store.require("sessions", session.id).reviewModel, codex);
});
