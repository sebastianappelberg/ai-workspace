import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { DomainError } from "../server/domain.ts";
import { config, model } from "./fixtures.ts";
import { setup } from "./api-fixture.ts";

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
      items: [],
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

  // null removes the session's own, so its next review picks one.
  const cleared = await request(`/api/sessions/${s.id}`, "PATCH", {
    reviewModel: null,
  });
  assert.equal(cleared.status, 200);
  assert.equal(store.require("sessions", s.id).reviewModel, undefined);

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

test("orchestration sessions refuse runtime, file edit, control, and data endpoints", async (t) => {
  const { request, project, store } = setup(t);
  const res = await request("/api/sessions", "POST", {
    projectId: project.id,
    prompt: "Coordinate changes",
    mode: "orchestrate",
    requestId: "orch-api-guard",
  });
  assert.equal(res.status, 201);
  const orch = await res.json();
  assert.equal(orch.orchestrate, true);
  const definition = store.require("environments", orch.id).definition;
  for (const [path, method, body] of [
    [`/api/sessions/${orch.id}/environment`, "PATCH", { definition }],
    [`/api/sessions/${orch.id}/control`, "POST", {}],
    [
      `/api/sessions/${orch.id}/file`,
      "PUT",
      { path: "a.ts", content: "x", version: "v" },
    ],
    [`/api/sessions/${orch.id}/environment/prepare`, "POST", {}],
    [`/api/sessions/${orch.id}/environment/refresh`, "POST", {}],
    [`/api/sessions/${orch.id}/data/save-default`, "POST", {}],
  ] as const) {
    const r = await request(path, method, body);
    assert.equal(r.status, 409, `${method} ${path}`);
  }
});

test("orchestration sessions refuse preview endpoints and Plan sessions with ready environments or open operations refuse conversion", async (t) => {
  const { request, project, store, domain } = setup(t);
  const res = await request("/api/sessions", "POST", {
    projectId: project.id,
    prompt: "Coordinate changes",
    mode: "orchestrate",
    requestId: "orch-preview-guard",
  });
  assert.equal(res.status, 201);
  const orch = await res.json();
  store.put("environments", {
    ...store.require("environments", orch.id),
    status: "ready",
    preview: { status: "stopped" },
    services: [{ port: 3080, target: "http://127.0.0.1:3080" }],
  });
  for (const [path, method, body] of [
    [`/api/sessions/${orch.id}/preview/use`, "POST", {}],
    [`/api/sessions/${orch.id}/preview/use`, "POST", { retry: true }],
    [`/api/sessions/${orch.id}/preview`, "POST", { port: 3080 }],
    [`/api/sessions/${orch.id}/preview/open?port=3080`, "GET", undefined],
    [`/api/sessions/${orch.id}/preview/share`, "POST", { port: 3080 }],
  ] as const) {
    const r = await request(path, method, body);
    assert.equal(r.status, 409, `${method} ${path}`);
  }

  // Plan session with ready environment (stopped preview) refuses conversion.
  const planReady = await (
    await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Plan with ready env",
      mode: "plan",
      requestId: "plan-ready-convert",
    })
  ).json();
  store.put("environments", {
    ...store.require("environments", planReady.id),
    status: "ready",
    preview: { status: "stopped" },
    services: [{ port: 3080, target: "http://127.0.0.1:3080" }],
  });
  assert.equal(
    (
      await request(`/api/sessions/${planReady.id}/messages`, "POST", {
        content: "Convert to orchestrate",
        mode: "orchestrate",
        requestId: "convert-ready-env",
      })
    ).status,
    409,
  );

  // Plan session with queued environment operation refuses conversion.
  const planOp = await (
    await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Plan with op",
      mode: "plan",
      requestId: "plan-op-convert",
    })
  ).json();
  const job = domain.claim()!;
  if (job.session.id === planOp.id)
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Planned",
    });
  else {
    // Drain earlier queued turns so planOp is idle before requesting prepare.
    let next = job;
    while (next) {
      domain.complete(next.execution.id, next.execution.leaseToken!, {
        status: "succeeded",
        output: "Done",
      });
      next = domain.claim()!;
    }
  }
  domain.operations.request(store.require("sessions", planOp.id), "prepare");
  assert.equal(
    (
      await request(`/api/sessions/${planOp.id}/messages`, "POST", {
        content: "Convert to orchestrate",
        mode: "orchestrate",
        requestId: "convert-op-env",
      })
    ).status,
    409,
  );
});

test("in-flight PATCH environment fences conversion and releases lock on failure without inconsistent state", async (t) => {
  const { request, project, store, domain, gateway, calls } = setup(t);
  const drain = () => {
    let next = domain.claim();
    while (next) {
      domain.complete(next.execution.id, next.execution.leaseToken!, {
        status: "succeeded",
        output: "Done",
      });
      next = domain.claim();
    }
  };

  // 1. Conversion during in-flight configure is refused, and PATCH completes consistently.
  const plan = await (
    await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Plan sleeping before configure",
      mode: "plan",
      requestId: "plan-configure-race",
    })
  ).json();
  drain();
  const initialDef = {
    ...store.require("environments", plan.id).definition,
    volumes: [{ name: "data", mount: "/data" }],
  };
  const updatedDef = { ...initialDef, volumes: [] };
  store.put("environments", {
    ...store.require("environments", plan.id),
    definition: initialDef,
    status: "sleeping",
    services: [],
  });

  let configureEntered!: () => void;
  const waitConfigure = new Promise<void>((resolve) => {
    configureEntered = resolve;
  });
  let releaseConfigure!: () => void;
  const holdConfigure = new Promise<void>((resolve) => {
    releaseConfigure = resolve;
  });
  const baseCall = gateway.call.bind(gateway);
  gateway.call = async (op, s, execution, input) => {
    if (op === "configure" && s.id === plan.id) {
      configureEntered();
      await holdConfigure;
    }
    return baseCall(op, s, execution, input);
  };

  const patchPromise = request(
    `/api/sessions/${plan.id}/environment`,
    "PATCH",
    {
      definition: updatedDef,
      saveProject: true,
    },
  );
  await waitConfigure;

  // Both conversion and a concurrent PATCH are rejected while configure is in flight.
  const convert = await request(`/api/sessions/${plan.id}/messages`, "POST", {
    content: "Become orchestrator",
    mode: "orchestrate",
    requestId: "convert-during-configure",
  });
  assert.equal(convert.status, 409);
  assert.equal(store.require("sessions", plan.id).orchestrate, undefined);

  const overlappingPatch = await request(
    `/api/sessions/${plan.id}/environment`,
    "PATCH",
    { definition: initialDef },
  );
  assert.equal(overlappingPatch.status, 409);

  releaseConfigure();
  const patchResponse = await patchPromise;
  assert.equal(patchResponse.status, 202);
  assert.deepEqual(
    store.require("environments", plan.id).definition,
    updatedDef,
  );
  assert.equal(
    store
      .all("operations", { sessionId: plan.id })
      .filter((op) => op.kind === "prove").length,
    1,
  );
  assert.equal(
    (
      await request(`/api/sessions/${plan.id}/messages`, "POST", {
        content: "Become orchestrator after proof queued",
        mode: "orchestrate",
        requestId: "convert-after-configure",
      })
    ).status,
    409,
  );

  // 2. Conversion before configure refuses PATCH without calling the worker.
  const orch = await (
    await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Orchestrate before configure",
      mode: "orchestrate",
      requestId: "orch-before-configure",
    })
  ).json();
  const orchPatch = await request(
    `/api/sessions/${orch.id}/environment`,
    "PATCH",
    { definition: updatedDef },
  );
  assert.equal(orchPatch.status, 409);
  assert.equal(
    calls.filter((c) => c.op === "configure" && c.id === orch.id).length,
    0,
  );

  // 3. A worker configure failure releases the lock so later conversion succeeds.
  const failing = await (
    await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Plan with failing configure",
      mode: "plan",
      requestId: "plan-failing-configure",
    })
  ).json();
  drain();
  store.put("environments", {
    ...store.require("environments", failing.id),
    status: "sleeping",
    services: [],
  });
  gateway.call = async (op, s, execution, input) => {
    if (op === "configure" && s.id === failing.id)
      throw new Error("Worker configure failed");
    return baseCall(op, s, execution, input);
  };
  const failedPatch = await request(
    `/api/sessions/${failing.id}/environment`,
    "PATCH",
    { definition: updatedDef },
  );
  assert.ok(failedPatch.status >= 400);
  const convertAfterFail = await request(
    `/api/sessions/${failing.id}/messages`,
    "POST",
    {
      content: "Convert after failed configure",
      mode: "orchestrate",
      requestId: "convert-after-failed-configure",
    },
  );
  assert.equal(convertAfterFail.status, 201);
  assert.equal(store.require("sessions", failing.id).orchestrate, true);
});

test("sleeping Plan session with manual code changes cannot convert to Orchestrate", async (t) => {
  const { request, project, store, domain, gateway } = setup(t);
  const plan = await (
    await request("/api/sessions", "POST", {
      projectId: project.id,
      prompt: "Plan before manual edits",
      mode: "plan",
      requestId: "plan-manual-edits",
    })
  ).json();
  let next = domain.claim();
  while (next) {
    domain.complete(next.execution.id, next.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
    });
    next = domain.claim();
  }
  const base = "a".repeat(40);
  store.put("environments", {
    ...store.require("environments", plan.id),
    baseRevision: base,
    revision: base,
  });
  const baseCall = gateway.call.bind(gateway);
  gateway.call = async (op, s, execution, input) => {
    if (op === "sleep")
      return { status: "sleeping", services: [], preview: { status: "none" } };
    return baseCall(op, s, execution, input);
  };

  assert.equal(
    (await request(`/api/sessions/${plan.id}/control`, "POST")).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/sessions/${plan.id}/file`, "PUT", {
        path: "README.md",
        content: "manual change",
        version: "v",
      })
    ).status,
    200,
  );
  assert.equal(
    (await request(`/api/sessions/${plan.id}/control`, "DELETE")).status,
    200,
  );
  assert.equal(
    (await request(`/api/sessions/${plan.id}/environment/sleep`, "POST"))
      .status,
    200,
  );
  const sleeping = store.require("environments", plan.id);
  assert.equal(sleeping.status, "sleeping");
  assert.deepEqual(sleeping.services, []);

  const convert = await request(`/api/sessions/${plan.id}/messages`, "POST", {
    content: "Become orchestrator",
    mode: "orchestrate",
    requestId: "convert-after-manual-edit",
  });
  assert.equal(convert.status, 409);
  assert.match((await convert.json()).error, /without code changes/);
  assert.equal(store.require("sessions", plan.id).orchestrate, undefined);

  // Manual control remains usable after the refused conversion.
  assert.equal(
    (await request(`/api/sessions/${plan.id}/control`, "POST")).status,
    200,
  );
});
