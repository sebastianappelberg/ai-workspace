import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { codeQuerySchema } from "../server/protocol.ts";
import type { GitHubConnection } from "../server/github.ts";
import type { Execution, GitHubConnectionState, Job } from "../shared/types.ts";
import { contextFor, promptFor } from "../server/turn-context.ts";
import { config } from "./fixtures.ts";
import { setup, owner } from "./workspace-fixture.ts";

test("each owner has one Workspace project that holds no repository and can't be archived", async (t) => {
  const { domain, store, workspace, request } = setup(t);
  assert.equal(domain.workspace(owner).id, workspace.id);
  assert.equal(workspace.scope, "workspace");
  assert.deepEqual(workspace.definition.ports, []);
  const state = (await request("/api/state")).body;
  assert.equal(state.projects.filter((p: any) => p.scope).length, 1);
  assert.equal(
    store.list("projects", { ownerId: owner }).filter((p) => p.scope).length,
    1,
  );
  const archive = await request(
    `/api/projects/${workspace.id}/archive`,
    "POST",
  );
  assert.equal(archive.status, 409);
  assert.match(archive.body.error, /can't be archived/);
  const repos = await request(`/api/projects/${workspace.id}`, "PATCH", {
    sources: [
      {
        id: "r1",
        name: "a/b",
        profile: "git_source",
        remote: "https://github.com/a/b",
      },
    ],
  });
  assert.equal(repos.status, 400);
  assert.equal(
    (
      await request(`/api/projects/${workspace.id}`, "PATCH", {
        allowContainerEngine: true,
      })
    ).status,
    400,
  );
  const renamed = await request(`/api/projects/${workspace.id}`, "PATCH", {
    instructions: "Prefer Claude for UI work",
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.instructions, "Prefer Claude for UI work");
});

test("workspace turns read every project; Plan turns can't write and other sessions can't use the workspace tools", async (t) => {
  const { turn, claimed, project, target, store, calls } = setup(t);
  const { act, finish } = turn("What is running?", "plan");
  const state = await act("state");
  assert.equal(state.status, 200);
  assert.ok(state.body.projects.some((p: any) => p.id === project.id));
  assert.ok(state.body.sessions.some((s: any) => s.id === target.id));
  const view = await act("session", { sessionId: target.id });
  assert.equal(view.body.session.title, "Plan the beds");
  assert.equal(view.body.messages[0].content, "Plan the beds");
  assert.equal((await act("logs", { sessionId: target.id })).status, 200);
  assert.deepEqual(calls.at(-1), { op: "logs", id: target.id });
  assert.equal(
    (await act("project_diagnostics", { projectId: project.id })).status,
    200,
  );
  const write = await act("archive_session", { sessionId: target.id });
  assert.equal(write.status, 409);
  assert.match(write.body.error, /Build turn/);
  assert.equal((await act("nope")).status, 404);
  finish();
  // An ordinary project session's lease can't reach the workspace tools.
  const { job } = claimed(target.id);
  const r = await createApp(store, config, {
    call: async () => ({}),
  }).request(
    `${config.origin}/api/worker/executions/${job.execution.id}/workspace`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        leaseToken: job.execution.leaseToken,
        action: "state",
      }),
    },
  );
  assert.equal(r.status, 403);
});

test("workspace writes run through the owner's checks, record their origin, stay out of the Workspace and are limited per turn", async (t) => {
  const { turn, claimed, project, target, workspace, store } = setup(t);
  const { act, job } = turn("Start the planner work");
  const started = await act("create_session", {
    projectId: project.id,
    prompt: "Merge this into main once it works",
    mode: "build",
  });
  assert.equal(started.status, 200);
  const s = store.require("sessions", started.body.sessionId);
  assert.equal(
    s.origin?.kind === "workspace" && s.origin.sessionId,
    job.session.id,
  );
  const [first] = store.list("messages", { sessionId: s.id });
  // The prompt's wording never turns into a delivery request.
  assert.equal(first.intent, "edit");
  assert.equal(
    first.origin?.kind === "workspace" && first.origin.executionId,
    job.execution.id,
  );
  assert.equal(store.list("deliveries", { sessionId: s.id }).length, 0);
  // Owner-only fields are not part of the agent's actions.
  for (const field of [
    "allowContainerEngine",
    "reviewBeforeMerge",
    "autoMerge",
    "archiveOnMerge",
  ])
    assert.equal(
      (
        await act("update_project", {
          projectId: project.id,
          [field]: field !== "reviewBeforeMerge",
        })
      ).status,
      400,
    );
  // The Workspace never acts on itself.
  const self = await act("update_project", {
    projectId: workspace.id,
    instructions: "x",
  });
  assert.equal(self.status, 409);
  assert.equal(
    (await act("archive_session", { sessionId: job.session.id })).status,
    409,
  );
  // The same 409 the owner gets for a running session.
  claimed(target.id);
  assert.equal(store.require("sessions", target.id).writer, "agent");
  const busy = await act("update_session", {
    sessionId: target.id,
    title: "Renamed",
  });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /Interrupt the current turn/);
  const actions = store.list("actions", { executionId: job.execution.id });
  assert.equal(actions.length, 1);
  assert.match(actions[0].title, /Started session/);
  // Five new sessions per turn at most.
  for (let i = 0; i < 4; i++)
    assert.equal(
      (
        await act("create_session", {
          projectId: project.id,
          prompt: `Idea ${i}`,
          mode: "plan",
        })
      ).status,
      200,
    );
  const sixth = await act("create_session", {
    projectId: project.id,
    prompt: "One more",
  });
  assert.equal(sixth.status, 429);
});

test("each Ask Workspace question starts its own Workspace session about the session the owner was viewing", async (t) => {
  const { request, target, workspace, store } = setup(t);
  const first = await request("/api/workspace/ask", "POST", {
    content: "Why is this preview blank?",
    focusSessionId: target.id,
    requestId: "ask-1",
  });
  assert.equal(first.status, 201);
  const ws = store.require("sessions", first.body.sessionId);
  assert.equal(ws.projectId, workspace.id);
  const [question] = store.list("messages", { sessionId: ws.id });
  assert.deepEqual(question.focus, { sessionId: target.id });
  assert.equal(question.intent, "edit");
  const again = await request("/api/workspace/ask", "POST", {
    content: "And the logs?",
    requestId: "ask-2",
  });
  assert.equal(again.status, 201);
  assert.notEqual(again.body.sessionId, ws.id);
  assert.equal(
    store.require("sessions", again.body.sessionId).projectId,
    workspace.id,
  );
  // A retried request returns the session it already started.
  const retried = await request("/api/workspace/ask", "POST", {
    content: "And the logs?",
    requestId: "ask-2",
  });
  assert.equal(retried.body.sessionId, again.body.sessionId);
  assert.equal(store.list("messages", { sessionId: ws.id }).length, 1);
  assert.equal(store.list("sessions", { projectId: workspace.id }).length, 2);
  // The launcher's model and mode choices carry over to the question.
  const model = { harness: "claude", model: "claude-opus-4-6", effort: "low" };
  const planned = await request("/api/workspace/ask", "POST", {
    content: "Only discuss this",
    requestId: "ask-3",
    model,
    mode: "plan",
  });
  assert.equal(planned.status, 201);
  assert.deepEqual(
    store.require("sessions", planned.body.sessionId).model,
    model,
  );
  const [discussed] = store.list("messages", {
    sessionId: planned.body.sessionId,
  });
  assert.equal(discussed.mode, "plan");
  assert.equal(discussed.intent, "discuss");
});

test("workspace turns get their own prompt and a bounded view of the workspace, starting from the focused session", async (t) => {
  const { domain, store, request, target } = setup(t);
  for (let i = 0; i < 80; i++)
    domain.createSession(owner, {
      projectId: target.projectId,
      prompt: `Idea ${i} `.repeat(30),
      requestId: `idea-${i}`,
    });
  const asked = await request("/api/workspace/ask", "POST", {
    content: "What is wrong here?",
    focusSessionId: target.id,
    requestId: "ask",
  });
  let job: Job | null = null;
  while ((job = domain.claim()) && job.session.id !== asked.body.sessionId);
  assert.ok(job);
  const app = createApp(store, config, { call: async () => ({}) });
  const r = await app.request(
    `${config.origin}/api/worker/executions/${job.execution.id}/context`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ leaseToken: job.execution.leaseToken }),
    },
  );
  const diagnostics = await r.json();
  const context = contextFor(
    job,
    diagnostics.diagnostics,
    {},
    undefined,
    diagnostics.workspace,
  );
  const workspace = context.workspace as any;
  assert.equal(workspace.focus.session.id, target.id);
  assert.equal(workspace.sessions.length, 60);
  assert.ok(JSON.stringify(workspace).length < 30_000);
  assert.deepEqual(context.messages.at(-1)?.focus, { sessionId: target.id });
  const prompt = promptFor(job);
  assert.match(prompt, /Workspace agent/);
  assert.match(prompt, /operation needs_owner/);
  assert.match(prompt, /"operation":"workspace"/);
  assert.match(prompt, /followUp:true/);
  // The limit it states for code reads and diffs is the one the schema enforces.
  const stated = Number(
    /repo_read takes [^;]*limitBytes\? \(at most (\d+) bytes/.exec(prompt)?.[1],
  );
  assert.match(prompt, /repo_diff takes [^.]*limitBytes\? \(same limit\)/);
  for (const action of ["read", "diff"]) {
    const accepts = (limitBytes?: number) =>
      codeQuerySchema.safeParse({ action, path: "a.ts", limitBytes });
    assert.equal(accepts().data?.limitBytes, stated);
    assert.equal(accepts(stated).success, true);
    assert.equal(accepts(stated + 1).success, false);
  }
  assert.match(prompt, /connection_logs \{projectId/);
  assert.match(prompt, /create_project \{[^}]*newRepository\?:\{name/);
  assert.match(prompt, /normally get a new private GitHub repository/);
  // Its own automations are the one exception to never steering itself.
  assert.match(
    prompt,
    /never target the Workspace itself, except its own automations/,
  );
  assert.match(prompt, /kind:"access",automationId/);
  assert.doesNotMatch(prompt, /operation summary/);
  const plan = promptFor({
    ...job,
    execution: { ...job.execution, editable: false },
  });
  assert.match(plan, /read-only: write actions need a Build turn/);
  assert.doesNotMatch(plan, /create_session \{/);
  // Project sessions keep their own prompt.
  assert.doesNotMatch(
    promptFor({ ...job, project: store.require("projects", target.projectId) }),
    /Workspace agent/,
  );
});

test("environment actions run in the background but are refused, unrecorded, while the session is busy", async (t) => {
  const { turn, claimed, target, store, calls } = setup(t);
  const { act, job } = turn("Wake the garden");
  claimed(target.id);
  const busy = await act("sleep_environment", { sessionId: target.id });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /Pause active work/);
  assert.equal(
    store.list("actions", { executionId: job.execution.id }).length,
    0,
  );
  assert.ok(!calls.some((c) => c.op === "sleep"));
});

test("a project the Workspace creates with only some fields keeps the rest, and later turns still start", async (t) => {
  const { turn, store, approve } = setup(t);
  const first = turn("Add a project called Stockholm philosophy");
  const creationProposal = await first.act("create_project", {
    name: "Stockholm philosophy",
    sources: [{ remote: "acme/stockholm-philosophy" }],
  });
  const created = await approve(creationProposal);
  assert.equal(created.status, 200);
  first.finish();
  const p = store.require("projects", created.body.projectId);
  assert.deepEqual(p.documents, []);
  assert.equal(p.sources[0].name, "acme/stockholm-philosophy");
  // The next turn builds its workspace context from that project.
  const next = turn("Add an online versus in person filter to that project");
  const r = await createApp(store, config, { call: async () => ({}) }).request(
    `${config.origin}/api/worker/executions/${next.job.execution.id}/context`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ leaseToken: next.job.execution.leaseToken }),
    },
  );
  assert.equal(r.status, 200);
  const { workspace } = await r.json();
  assert.ok(workspace.projects.some((x: any) => x.id === p.id));
});

test("a Workspace turn can't change its own environment through the session tools", async (t) => {
  const { store, turn, workspace } = setup(t);
  const { job } = turn("Add a preview port");
  const before = store.require("projects", workspace.id).definition;
  const r = await createApp(store, config, { call: async () => ({}) }).request(
    `${config.origin}/api/worker/executions/${job.execution.id}/project-definition`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        leaseToken: job.execution.leaseToken,
        definition: { ...before, ports: [5173] },
      }),
    },
  );
  assert.equal(r.status, 409);
  assert.deepEqual(store.require("projects", workspace.id).definition, before);
});

test("workspace turns search the connected GitHub account's repositories, best match first, with the projects using them", async (t) => {
  let connection: GitHubConnectionState = { status: "disconnected" };
  const secret = "ghp_" + "a".repeat(36);
  const github = {
    status: () => connection,
    repositories: async () => [
      {
        name: "acme/website",
        remote: "https://github.com/acme/website",
        private: false,
        description: "Mentions the orchard",
      },
      {
        name: "acme/orchard",
        remote: "https://github.com/acme/orchard",
        private: true,
        description: `Fruit tracker ${secret}`,
      },
      {
        name: "acme/orchard-api",
        remote: "https://github.com/acme/orchard-api",
        private: false,
      },
    ],
  } as unknown as GitHubConnection;
  const { turn, project, request, domain } = setup(t, github);
  domain.store.put("projects", {
    ...domain.store.require("projects", project.id),
    sources: [
      {
        id: "orchard",
        name: "acme/orchard",
        profile: "git_source",
        remote: "https://github.com/acme/orchard",
      },
    ],
  });
  const { act } = turn("Which repositories can I import?", "plan");
  const disconnected = await act("github_repositories");
  assert.equal(disconnected.status, 409);
  assert.match(disconnected.body.error, /Connect GitHub in Settings/);
  connection = { status: "connected", login: "acme" };
  const all = await act("github_repositories");
  assert.equal(all.status, 200);
  assert.equal(all.body.login, "acme");
  assert.equal(all.body.total, 3);
  const found = await act("github_repositories", { query: "orch", limit: 2 });
  assert.equal(found.body.matches, 3);
  assert.deepEqual(
    found.body.repositories.map((r: any) => r.name),
    ["acme/orchard", "acme/orchard-api"],
    "name matches come before description matches, and the limit holds",
  );
  assert.deepEqual(found.body.repositories[0].projects, [
    { id: project.id, name: "Garden" },
  ]);
  assert.ok(!JSON.stringify(found.body).includes(secret));
  assert.equal(
    (await act("github_repositories", { limit: 500 })).status,
    400,
    "results stay bounded",
  );
  // The owner's picker reads the same list.
  const owned = await request("/api/github/repositories");
  assert.equal(owned.status, 200);
  assert.equal(owned.body.length, 3);
});

test("workspace session reads show the CI result after a session's merge, marked untrusted", async (t) => {
  const { store, project, target, turn } = setup(t);
  store.put("deliveries", {
    ...entity(),
    projectId: project.id,
    sessionId: target.id,
    requestedBy: owner,
    mode: "merge_main",
    status: "merged",
    findings: [],
    repairs: 0,
    maxRepairs: 1,
    ci: {
      revision: "a".repeat(40),
      status: "failed",
      startedAt: "2026-11-10T18:00:00Z",
      completedAt: "2026-11-10T18:05:00Z",
      runs: [
        {
          name: "Release",
          url: "https://github.com/o/r/actions/runs/2",
          status: "completed",
          conclusion: "failure",
        },
      ],
      failures: [
        {
          workflow: "Release",
          job: "release",
          steps: ["Publish to npm"],
          url: "https://github.com/o/r/actions/runs/2",
          annotations: ["failure: Process completed with exit code 1."],
          log: "npm error code ENEEDAUTH",
        },
      ],
    },
  });
  const { act } = turn("Why did CI fail?", "plan");
  for (const action of ["session", "session_diagnostics"]) {
    const read = await act(action, { sessionId: target.id });
    assert.equal(read.status, 200);
    assert.equal(read.body.ci.untrustedCiOutput, true);
    assert.equal(read.body.ci.status, "failed");
    assert.deepEqual(read.body.ci.failures[0].steps, ["Publish to npm"]);
    assert.match(read.body.ci.failures[0].log, /ENEEDAUTH/);
  }
});

test("metrics give every session's cost and outcome as figures, archived ones included, without any text", async (t) => {
  const { turn, store, domain, project, target } = setup(t);
  const at = (minute: number) =>
    new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const usage = {
    input: 10,
    cacheRead: 100,
    cacheWrite: 5,
    output: 7,
    reasoning: 0,
  };
  const run = (id: string, more: Partial<Execution>) => {
    store.put("executions", {
      ...entity(id),
      createdAt: at(0),
      ranAt: at(12),
      projectId: project.id,
      sessionId: target.id,
      messageId: "m",
      harness: "claude",
      model: "opus",
      actualModel: "claude-opus",
      effort: "high",
      status: "succeeded",
      kind: "review",
      editable: false,
      deliveryId: "d1",
      attempt: 1,
      progress: "Secret garden progress",
      usage,
      ...more,
    });
    store.put("activity", {
      ...entity(),
      createdAt: at(2),
      projectId: project.id,
      sessionId: target.id,
      executionId: id,
      seq: 0,
      attempt: 1,
      kind: "event",
      title: "Secret garden activity",
    });
  };
  run("review-1", {});
  // A retried run may have waited for its quota, so only its tokens count.
  run("review-2", { attempt: 2, status: "failed", ranAt: at(600) });
  run("repair-1", { kind: "repair", editable: true, usage: undefined });
  const item = { severity: "P1", introduced: true } as const;
  store.put("deliveries", {
    ...entity("d1"),
    projectId: project.id,
    sessionId: target.id,
    requestedBy: owner,
    mode: "merge_main",
    status: "merged",
    mergedAt: at(20),
    revision: "c".repeat(40),
    findings: ["Secret garden finding"],
    repairs: 1,
    maxRepairs: 3,
    rounds: [
      {
        reviewExecutionId: "review-1",
        revision: "a".repeat(40),
        items: [
          { id: "F1", ...item },
          { id: "F2", ...item, introduced: false },
        ],
      },
      {
        reviewExecutionId: "review-2",
        revision: "b".repeat(40),
        items: [],
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", target.id),
    archivedAt: at(30),
  });
  const { act } = turn("How is work going?", "plan");
  const { status, body } = await act("metrics", { projectId: project.id });
  assert.equal(status, 200);
  assert.equal(body.total, 1);
  const [row] = body.sessions;
  assert.equal(row.sessionId, target.id);
  assert.equal(row.archived, true);
  assert.equal(row.startedBy, "owner");
  assert.equal(
    Object.values<number>(row.ownerMessages).reduce((a, b) => a + b, 0),
    1,
  );
  const review = row.steps.find((s: any) => s.kind === "review");
  assert.deepEqual(review, {
    kind: "review",
    harness: "claude",
    model: "claude-opus",
    effort: "high",
    deliveryId: "d1",
    editable: false,
    runs: 2,
    status: { succeeded: 1, failed: 1 },
    attempts: 3,
    timed: 1,
    waitMinutes: 2,
    runMinutes: 10,
    measured: 2,
    usage: { input: 20, cacheRead: 200, cacheWrite: 10, output: 14 },
  });
  const repair = row.steps.find((s: any) => s.kind === "repair");
  assert.equal(repair.measured, 0);
  assert.equal(repair.usage, undefined);
  assert.equal(row.deliveries.length, 1);
  assert.deepEqual(row.deliveries[0].blockersByRound, [1, 0]);
  assert.equal(row.deliveries[0].commit, "c".repeat(40));
  assert.equal(row.deliveries[0].mergedAt, at(20));
  assert.doesNotMatch(JSON.stringify(body), /Secret garden|Plan the beds/);

  // Pages cover every project, newest first, and `since` leaves out older ones.
  const all = (await act("metrics", { limit: 1 })).body;
  assert.equal(all.total, 2);
  assert.equal(all.nextOffset, 1);
  const rest = (await act("metrics", { limit: 1, offset: 1 })).body;
  assert.equal(rest.nextOffset, undefined);
  assert.notEqual(rest.sessions[0].sessionId, all.sessions[0].sessionId);
  assert.equal(
    (await act("metrics", { since: "2099-01-01T00:00:00Z" })).body.total,
    0,
  );
  assert.throws(
    () => domain.metrics("someone-else", { projectId: project.id }),
    /not found/i,
  );
  assert.equal(domain.metrics("someone-else").total, 0);
});

test("workspace can create and message dedicated orchestration sessions", async (t) => {
  const { turn, project, store, domain } = setup(t);
  const { act } = turn("Start an orchestrator");
  const created = await act("create_session", {
    projectId: project.id,
    prompt: "Coordinate the release",
    mode: "orchestrate",
  });
  assert.equal(created.status, 200);
  const s = store.require("sessions", created.body.sessionId);
  assert.equal(s.orchestrate, true);
  const [first] = store.list("messages", { sessionId: s.id });
  assert.equal(first.mode, "orchestrate");
  assert.equal(first.intent, "discuss");

  // send_message with intent: "edit" maps cleanly to mode: "orchestrate", intent: "discuss".
  const sent = await act("send_message", {
    sessionId: s.id,
    content: "Add one more step",
    intent: "edit",
  });
  assert.equal(sent.status, 200);
  const m = store.require("messages", sent.body.messageId);
  assert.equal(m.mode, "orchestrate");
  assert.equal(m.intent, "discuss");

  // Explicit mode: "build" on an orchestration session is still refused.
  const refused = await act("send_message", {
    sessionId: s.id,
    content: "Edit directly",
    intent: "edit",
    mode: "build",
  });
  assert.equal(refused.status, 409);

  // On a regular session, send_message with intent: "discuss" and mode: "build"
  // runs non-editably in plan mode and stays read-only across awaited continuations.
  // Drain earlier queued turns on the orchestration session first.
  const drainUntil = (sessionId: string) => {
    for (;;) {
      const job = domain.claim()!;
      assert.ok(job);
      if (job.session.id === sessionId) return job;
      domain.complete(job.execution.id, job.execution.leaseToken!, {
        status: "succeeded",
        output: "Done",
      });
    }
  };
  const regular = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Regular session",
    mode: "plan",
    intent: "discuss",
    requestId: "regular-build-discuss",
  });
  const initJob = drainUntil(regular.id);
  domain.complete(initJob.execution.id, initJob.execution.leaseToken!, {
    status: "succeeded",
    output: "Ready",
  });
  const discussBuild = await act("send_message", {
    sessionId: regular.id,
    content: "Just discuss this",
    intent: "discuss",
    mode: "build",
  });
  assert.equal(discussBuild.status, 200);
  const turnJob = drainUntil(regular.id);
  assert.equal(turnJob.execution.editable, false);
  assert.equal(turnJob.execution.mode, "plan");
  const child = domain.createSession("local-owner", {
    projectId: project.id,
    parentId: regular.id,
    prompt: "Child research",
    mode: "plan",
    intent: "discuss",
    requestId: "regular-child-research",
  });
  assert.equal(
    domain.awaitSubSessions(
      turnJob.session,
      turnJob.execution,
      turnJob.execution.origin,
      [child.id],
    ),
    true,
  );
  assert.equal(store.require("sessions", regular.id).awaiting?.mode, "plan");
  domain.complete(turnJob.execution.id, turnJob.execution.leaseToken!, {
    status: "succeeded",
    output: "Waiting",
  });
  const childJob = drainUntil(child.id);
  domain.complete(childJob.execution.id, childJob.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  const contJob = drainUntil(regular.id);
  assert.equal(contJob.execution.editable, false);
  assert.equal(contJob.execution.mode, "plan");
  assert.equal(
    store.require("messages", contJob.execution.messageId).intent,
    "discuss",
  );
});

test("undoing a Workspace grant-only downgrade restores orchestrate mode and guards concurrent action edits", async (t) => {
  const { turn, project, store, workspace, request } = setup(t);
  void workspace;
  const created = await request("/api/automations", "POST", {
    projectId: project.id,
    name: "Orch automation",
    trigger: { kind: "manual.run" },
    grant: "build",
    action: { prompt: "Coordinate work", mode: "orchestrate" },
  });
  assert.equal(created.status, 200);
  const automationId = created.body.id;

  const { act } = turn("Downgrade grant to read");
  const downgraded = await act("update_automation", {
    automationId,
    grant: "read",
  });
  assert.equal(downgraded.status, 200);
  const afterDowngrade = store.require("automations", automationId);
  assert.equal(afterDowngrade.grant, "read");
  assert.equal(afterDowngrade.action.mode, "plan");

  const undone = await request(
    `/api/actions/${downgraded.body.actionId}/undo`,
    "POST",
  );
  assert.equal(undone.status, 200);
  const restored = store.require("automations", automationId);
  assert.equal(restored.grant, "build");
  assert.equal(restored.action.mode, "orchestrate");

  // If action.prompt changes after a grant-only downgrade, undo refuses to overwrite it.
  const downgradedAgain = await act("update_automation", {
    automationId,
    grant: "read",
  });
  assert.equal(downgradedAgain.status, 200);
  const edited = await request(`/api/automations/${automationId}`, "PATCH", {
    action: { prompt: "Updated prompt" },
  });
  assert.equal(edited.status, 200);
  const conflict = await request(
    `/api/actions/${downgradedAgain.body.actionId}/undo`,
    "POST",
  );
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /action/);
});
