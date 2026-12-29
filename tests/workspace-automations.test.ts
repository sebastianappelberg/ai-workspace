import test from "node:test";
import assert from "node:assert/strict";
import { entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { config } from "./fixtures.ts";
import { setup, owner } from "./workspace-fixture.ts";

test("Workspace automation settings require Apply, support Undo and expose the independent default", async (t) => {
  const { turn, store, request, approve } = setup(t);
  const { act } = turn("Configure automation models");
  const before = store.require("settings", "settings");
  const automation = {
    harness: "claude",
    model: "automation-role",
    effort: "max",
  };
  const proposed = await act("update_settings", { automation });
  assert.equal(proposed.body.status, "proposed");
  assert.deepEqual(
    store.require("settings", "settings").automation,
    before.automation,
  );
  const applied = await approve(proposed);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(
    store.require("settings", "settings").automation,
    automation,
  );
  assert.deepEqual((await act("state")).body.settings.automation, automation);
  assert.deepEqual(
    store.require("settings", "settings").providers,
    before.providers,
  );
  assert.equal(
    (await request(`/api/actions/${applied.body.actionId}/undo`, "POST"))
      .status,
    200,
  );
  assert.deepEqual(
    store.require("settings", "settings").automation,
    before.automation,
  );
  const stale = await act("update_settings", { automation });
  store.put("settings", {
    ...store.require("settings", "settings"),
    automation: { ...before.automation, model: "changed" },
  });
  assert.equal((await approve(stale)).status, 409);
});

test("Workspace undo restores automation override absence, replacement and clearing", async (t) => {
  const { turn, store, project, request } = setup(t);
  const { act } = turn("Choose models for automation");
  const made = await act("create_automation", {
    projectId: project.id,
    name: "Audit",
    trigger: { kind: "ops.check_down" },
    action: { prompt: "Inspect" },
  });
  const id = made.body.automationId;
  const first = { harness: "claude", model: "first-model", effort: "high" };
  const second = { harness: "codex", model: "second-model", effort: "medium" };
  const update = (model: unknown) =>
    act("update_automation", { automationId: id, action: { model } });
  const undo = (changed: { body: any }) =>
    request(`/api/actions/${changed.body.actionId}/undo`, "POST");
  const added = await update(first);
  assert.equal(added.status, 200);
  assert.equal((await undo(added)).status, 200);
  assert.ok(!("model" in store.require("automations", id).action));
  await update(first);
  const replaced = await update(second);
  assert.deepEqual(store.require("automations", id).action.model, second);
  assert.equal((await undo(replaced)).status, 200);
  assert.deepEqual(store.require("automations", id).action.model, first);
  const cleared = await update(null);
  assert.ok(!("model" in store.require("automations", id).action));
  assert.equal((await undo(cleared)).status, 200);
  assert.deepEqual(store.require("automations", id).action.model, first);
  const stale = await update(null);
  await request(`/api/automations/${id}`, "PATCH", {
    action: { prompt: "Changed elsewhere" },
  });
  assert.equal((await undo(stale)).status, 409);
});

test("Workspace automation delegation inherits the running model with explicit child choices allowed", async (t) => {
  const { domain, store, claimed, workspace, project, request, turn } =
    setup(t);
  const inherited = {
    harness: "claude",
    model: "automation-model",
    effort: "max",
  };
  const explicit = {
    harness: "codex",
    model: "child-choice",
    effort: "medium",
  };
  const before = store.require("settings", "settings");
  const created = await request("/api/automations", "POST", {
    projectId: workspace.id,
    name: "Coordinate audit",
    trigger: { kind: "manual.run" },
    action: { prompt: "Start an audit", model: inherited },
    grant: "build",
  });
  assert.equal(created.status, 200);
  const ran = await request(`/api/automations/${created.body.id}/run`, "POST", {
    requestId: "now",
  });
  const sessionId = ran.body.sessionId;
  const { act, finish } = claimed(sessionId);
  store.put("settings", {
    ...before,
    automation: { ...before.automation, model: "next-run-only" },
  });
  const child = await act("create_session", {
    projectId: project.id,
    prompt: "Inspect",
    mode: "build",
  });
  assert.equal(child.status, 200, JSON.stringify(child.body));
  assert.deepEqual(
    store.require("sessions", child.body.sessionId).model,
    inherited,
  );
  assert.equal(
    store.require("sessions", child.body.sessionId).origin?.kind,
    "automation",
  );
  const other = await act("create_session", {
    projectId: project.id,
    prompt: "Inspect with a different model",
    model: explicit,
  });
  assert.equal(other.status, 200);
  assert.deepEqual(
    store.require("sessions", other.body.sessionId).model,
    explicit,
  );
  finish();
  // An ordinary Workspace turn keeps using the ordinary default.
  const normal = turn("Coordinate owner work");
  const ordinary = await normal.act("create_session", {
    projectId: project.id,
    prompt: "Discuss",
  });
  assert.deepEqual(
    domain.session(ordinary.body.sessionId, owner).model,
    domain.defaultModel("local-owner"),
  );
});

test("the Workspace writes automations up to build and proposes higher grants for the owner to apply", async (t) => {
  const { turn, store, project, request } = setup(t);
  const { act } = turn("Set up a nightly check");
  const automation = {
    projectId: project.id,
    name: "Nightly check",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 2 * * *", tz: "UTC" },
    action: { prompt: "Run the test suite and fix what fails" },
  };
  const built = await act("create_automation", {
    ...automation,
    grant: "build",
  });
  assert.equal(built.status, 200);
  assert.equal(built.body.undoable, true);
  const id = built.body.automationId;
  assert.equal(store.require("automations", id).grant, "build");
  // Raising it to a merge, or creating one that merges, is the owner's call.
  const raise = await act("update_automation", {
    automationId: id,
    grant: "merge_main",
  });
  assert.equal(raise.body.status, "proposed");
  assert.equal(store.require("automations", id).grant, "build");
  const merging = await act("create_automation", {
    ...automation,
    name: "Nightly merge",
    grant: "merge_main",
  });
  assert.equal(merging.body.status, "proposed");
  assert.equal(
    store.all("automations").filter((a) => a.name === "Nightly merge").length,
    0,
  );
  const applied = await request(
    `/api/artifacts/${raise.body.id}/apply`,
    "POST",
    {
      requestId: "apply-raise",
      expectedVersionId: raise.body.id,
    },
  );
  assert.equal(applied.status, 200);
  assert.equal(store.require("automations", id).grant, "merge_main");
  // Now above build, running or turning it on is proposed too; turning it off isn't.
  assert.equal(
    (await act("run_automation", { automationId: id })).body.status,
    "proposed",
  );
  const off = await act("enable_automation", {
    automationId: id,
    enabled: false,
  });
  assert.equal(off.status, 200);
  assert.equal(store.require("automations", id).enabled, false);
  // The owner can undo what the Workspace did.
  const undone = await request(
    `/api/actions/${off.body.actionId}/undo`,
    "POST",
  );
  assert.equal(undone.status, 200);
  assert.equal(store.require("automations", id).enabled, true);
  const listed = await act("automations", { projectId: project.id });
  assert.equal(listed.status, 200);
  assert.ok(listed.body.automations.some((a: any) => a.id === id));
});

test("the Workspace's own automations are the owner's to create, change, turn on and run; turning one off or deleting it acts at once", async (t) => {
  const { turn, store, workspace, request, approve, claimed } = setup(t);
  const { act } = turn("Review the events every morning");
  const daily = {
    projectId: workspace.id,
    name: "Daily event review",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 7 * * *", tz: "Europe/Stockholm" },
    action: { prompt: "Review events due for review and propose corrections" },
  };
  const named = (name: string) =>
    store.all("automations").filter((a) => a.name === name);
  // Whatever the grant, creating one in the Workspace is proposed.
  for (const grant of ["read", "build"]) {
    const made = await act("create_automation", { ...daily, grant });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.status, "proposed");
  }
  assert.equal(named(daily.name).length, 0);
  const proposed = await act("create_automation", {
    ...daily,
    grant: "build",
  });
  const card = await request(`/api/artifacts/${proposed.body.id}/proposal`);
  assert.equal(card.body.status, "pending");
  assert.match(card.body.title, /create automation — Workspace/);
  assert.match(card.body.warning, /Workspace sessions/);
  assert.equal((await approve(proposed)).status, 200);
  const [made] = named(daily.name);
  assert.equal(made.projectId, workspace.id);
  assert.equal(made.grant, "build");
  const id = made.id;
  // Changing it and turning it on are proposed too.
  const renamed = await act("update_automation", {
    automationId: id,
    name: "Morning review",
  });
  assert.equal(renamed.body.status, "proposed");
  assert.equal(store.require("automations", id).name, daily.name);
  assert.match(
    (await request(`/api/artifacts/${renamed.body.id}/proposal`)).body.title,
    /update automation — “Daily event review” in Workspace/,
  );
  // Turning it off acts at once, and the owner can undo it.
  const off = await act("enable_automation", {
    automationId: id,
    enabled: false,
  });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.undoable, true);
  assert.equal(store.require("automations", id).enabled, false);
  assert.equal(
    (await request(`/api/actions/${off.body.actionId}/undo`, "POST")).status,
    200,
  );
  assert.equal(store.require("automations", id).enabled, true);
  await act("enable_automation", { automationId: id, enabled: false });
  const on = await act("enable_automation", {
    automationId: id,
    enabled: true,
  });
  assert.equal(on.body.status, "proposed");
  assert.equal(store.require("automations", id).enabled, false);
  assert.equal((await approve(on)).status, 200);
  assert.equal(store.require("automations", id).enabled, true);
  // Running it is proposed; applied, it is the owner's Run now, in the Workspace.
  const run = await act("run_automation", { automationId: id });
  assert.equal(run.body.status, "proposed");
  assert.equal(store.all("runs", { automationId: id }).length, 0);
  const ran = await approve(run);
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.equal(ran.body.status, "started");
  const session = store.require("sessions", ran.body.sessionId);
  assert.equal(session.projectId, workspace.id);
  // Its own run changing it is proposed as well.
  const own = claimed(session.id);
  const raise = await own.act("update_automation", {
    automationId: id,
    limits: { perDay: 50 },
  });
  assert.equal(raise.body.status, "proposed", JSON.stringify(raise.body));
  assert.equal(store.require("automations", id).limits.perDay, 5);
  own.finish("Reviewed.");
  // Deleting one no access names acts at once, and undo makes it again.
  const deleted = await act("delete_automation", { automationId: id });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(store.get("automations", id), undefined);
  assert.equal(
    (await request(`/api/actions/${deleted.body.actionId}/undo`, "POST"))
      .status,
    200,
  );
  const [again] = named(daily.name);
  assert.equal(again.projectId, workspace.id);
  // Once access names it, deleting it is the owner's: undo couldn't restore that.
  const scope = {
    resources: "*" as const,
    reads: ["events.unreviewed"],
    writes: ["events.review"],
    autoApprove: ["events.review"],
    to: { projects: [], automations: [again.id] },
  };
  store.put("accessGrants", {
    ...entity(),
    ownerId: owner,
    connectionId: "conn",
    connectionName: "Philosophy",
    adapter: "ops-app",
    credential: "key",
    signed: scope,
    scope,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    assertion: {
      credentialId: "c",
      clientDataJSON: "d",
      authenticatorData: "a",
      signature: "s",
    },
    status: "active",
    version: 1,
    runnerVersion: 1,
  } as any);
  const guarded = await act("delete_automation", { automationId: again.id });
  assert.equal(guarded.body.status, "proposed", JSON.stringify(guarded));
  assert.ok(store.get("automations", again.id));
  assert.match(
    (await request(`/api/artifacts/${guarded.body.id}/proposal`)).body.warning,
    /Philosophy/,
  );
  // The built-in is the owner's safety net: turning it off is proposed.
  const builtIn = (await request("/api/automations")).body.find(
    (a: any) => a.builtIn === "fix-failed-updates",
  );
  const quiet = await act("enable_automation", {
    automationId: builtIn.id,
    enabled: false,
  });
  assert.equal(quiet.body.status, "proposed");
  assert.equal(store.require("automations", builtIn.id).enabled, true);
  // Every other write still never targets the Workspace.
  const steer = await act("create_session", {
    projectId: workspace.id,
    prompt: "Do it yourself",
  });
  assert.equal(steer.status, 409);
  assert.match(steer.body.error, /not the Workspace itself/);
});

test("a Workspace automation runs on a schedule or with Run now only", async (t) => {
  const { workspace, project, request } = setup(t);
  const body = (projectId: string, kind: string) => ({
    projectId,
    name: `On ${kind}`,
    trigger: { kind },
    action: { prompt: "Look around" },
    grant: "build",
  });
  const ci = await request(
    "/api/automations",
    "POST",
    body(workspace.id, "ci.failed_after_merge"),
  );
  assert.equal(ci.status, 400);
  assert.match(ci.body.error, /schedule or with Run now/);
  const manual = await request(
    "/api/automations",
    "POST",
    body(workspace.id, "manual.run"),
  );
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  const changed = await request(`/api/automations/${manual.body.id}`, "PATCH", {
    trigger: { kind: "ops.check_down" },
  });
  assert.equal(changed.status, 400);
  // A project's own automations keep every trigger.
  assert.equal(
    (
      await request(
        "/api/automations",
        "POST",
        body(project.id, "ci.failed_after_merge"),
      )
    ).status,
    200,
  );
});

test("the owner's Workspace turn asks for access for one of the Workspace's automations, and a run only for its own", async (t) => {
  const { turn, claimed, store, domain, workspace, project, request } =
    setup(t);
  const site = domain.createProject(owner, "Site");
  const account = store.put("connections", {
    ...entity(),
    ownerId: owner,
    adapter: "cloudflare",
    name: "Cloudflare",
    status: "connected",
    accounts: [{ id: "acc1", name: "Acme" }],
    proven: ["pages"],
    missing: [],
    credentialVersion: 1,
  });
  const create = async (name: string, projectId: string) =>
    (
      await request("/api/automations", "POST", {
        projectId,
        name,
        trigger: { kind: "schedule.fired" },
        schedule: { cron: "0 6 * * *", tz: "UTC" },
        action: { prompt: `${name}: look after the sites` },
        grant: "build",
      })
    ).body.id as string;
  const keeper = await create("Keeper", workspace.id);
  const sweeper = await create("Sweeper", workspace.id);
  const local = await create("Local", project.id);
  const ask = (act: (a: string, i?: unknown) => Promise<any>, id?: string) =>
    act("connection_propose", {
      projectId: site.id,
      kind: "access",
      connectionId: account.id,
      reads: ["deployments"],
      reason: "To follow the builds",
      ...(id && { automationId: id }),
    });
  const { act } = turn("Give Keeper what it needs");
  const asked = await ask(act, keeper);
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.status, "pending");
  assert.match(asked.body.note, /only the runs of automation “Keeper”/);
  const r = store.require("accessRequests", asked.body.requestId);
  assert.deepEqual(r.scope.to, { projects: [], automations: [keeper] });
  assert.equal(r.proposedBy?.kind, "workspace");
  assert.match(
    store.require("actions", asked.body.actionId).title,
    /for automation “Keeper”/,
  );
  // Only the Workspace's automations reach connections.
  const outside = await ask(act, local);
  assert.equal(outside.status, 409);
  assert.match(outside.body.error, /Only Workspace automations/);
  assert.equal((await ask(act, crypto.randomUUID())).status, 404);
  // A run asks for its own automation, never another's.
  const ran = await request(`/api/automations/${sweeper}/run`, "POST", {
    requestId: "now",
  });
  const run = claimed(store.require("runs", ran.body.id).sessionId!);
  const other = await ask(run.act, keeper);
  assert.equal(other.status, 409);
  assert.match(other.body.error, /only for its own/);
  for (const id of [sweeper, undefined]) {
    const mine = await ask(run.act, id);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.deepEqual(
      store.require("accessRequests", mine.body.requestId).scope.to,
      { projects: [], automations: [sweeper] },
    );
  }
});

test("work a Workspace automation run delegates keeps the run's authority, and stops when it changes", async (t) => {
  const { domain, store, claimed, workspace, request } = setup(t);
  const shop = domain.createProject(owner, "Shop");
  store.put("projects", {
    ...shop,
    sources: [
      {
        id: "repo",
        name: "acme/shop",
        profile: "git_source",
        remote: "https://github.com/acme/shop",
      },
    ],
  });
  const cart = domain.createSession(owner, {
    projectId: shop.id,
    prompt: "Fix the cart total",
    requestId: "cart",
  });
  claimed(cart.id).finish("Fixed.");
  const created = await request("/api/automations", "POST", {
    projectId: workspace.id,
    name: "Ship what's ready",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 6 * * *", tz: "UTC" },
    action: { prompt: "Merge finished work to main", mode: "build" },
    grant: "merge_main",
  });
  assert.equal(created.status, 200);
  const id = created.body.id;
  const ran = await request(`/api/automations/${id}/run`, "POST", {
    requestId: "now",
  });
  const run = store.require("runs", ran.body.id);
  const { act } = claimed(run.sessionId!);
  const merged = await act("merge_main", { sessionId: cart.id });
  assert.equal(merged.status, 200);
  const [delivery] = store.list("deliveries", { sessionId: cart.id });
  // The delivery holds the automation's run, not the Workspace's own say.
  assert.equal(delivery.origin?.kind, "automation");
  assert.equal(
    delivery.origin?.kind === "automation" && delivery.origin.runId,
    run.id,
  );
  const started = await act("create_session", {
    projectId: shop.id,
    prompt: "Tidy the checkout",
    mode: "build",
    followUp: true,
  });
  const delegated = store.require("sessions", started.body.sessionId);
  assert.equal(delegated.origin?.kind, "automation");
  assert.equal(
    delegated.origin?.kind === "automation" && delegated.origin.via?.sessionId,
    run.sessionId,
  );

  // Turned off: the merge stops, and the delegated Build turn is held.
  await request(`/api/automations/${id}`, "PATCH", { enabled: false });
  for (let i = 0; i < 5; i++) if (!domain.claim()) break;
  assert.equal(store.require("deliveries", delivery.id).status, "blocked");
  const [held] = store.list("executions", { sessionId: delegated.id });
  assert.equal(held.status, "paused");
  // The Workspace turn itself may no longer act either.
  const refused = await act("merge_main", { sessionId: cart.id });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /may only read/);
});

test("an automation's run that runs another automation starts the next link of its chain, under all its limits", async (t) => {
  const { store, project, claimed, workspace, request } = setup(t);
  const create = async (name: string, limits: object, projectId = project.id) =>
    (
      await request("/api/automations", "POST", {
        projectId,
        name,
        trigger: { kind: "schedule.fired" },
        schedule: { cron: "0 6 * * *", tz: "UTC" },
        action: { prompt: `${name}: look around`, mode: "build" },
        grant: "build",
        limits,
      })
    ).body.id as string;
  const leader = await create("Leader", {}, workspace.id);
  const shallow = await create("Shallow", { maxDepth: 1 });
  const deep = await create("Deep", { maxDepth: 2, perDay: 1 });
  const ran = await request(`/api/automations/${leader}/run`, "POST", {
    requestId: "now",
  });
  const run = store.require("runs", ran.body.id);
  const { act } = claimed(run.sessionId!);
  // At depth 1 already, so Shallow (chain limit 1) is skipped.
  const skipped = await act("run_automation", { automationId: shallow });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.status, "skipped");
  assert.equal(skipped.body.reason, "chain");
  // Deep may go one link further, and its run carries the chain.
  const second = await act("run_automation", { automationId: deep });
  assert.equal(second.body.status, "started");
  const child = store.require("runs", second.body.runId);
  assert.deepEqual(child.signal.cause, { runId: run.id, depth: 1 });
  const session = store.require("sessions", child.sessionId!);
  assert.equal(
    session.origin?.kind === "automation" && session.origin.depth,
    2,
  );
  // Not the owner's own Run now: Deep's daily limit holds it.
  claimed(child.sessionId!).finish("Looked.");
  const third = await act("run_automation", { automationId: deep });
  assert.equal(third.body.status, "skipped");
  assert.equal(third.body.reason, "daily limit");
  // The owner's own Run now still ignores the daily limit.
  const own = await request(`/api/automations/${deep}/run`, "POST", {
    requestId: "own",
  });
  assert.equal(own.status, 200);
  assert.equal(own.body.status, "started");
});

test("a delegated automation turn reports back to the Workspace session that asked", async (t) => {
  const { domain, store, claimed, workspace, request } = setup(t);
  const shop = domain.createProject(owner, "Shop");
  const created = await request("/api/automations", "POST", {
    projectId: workspace.id,
    name: "Morning look",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 6 * * *", tz: "UTC" },
    action: { prompt: "Ask Shop how it is going", mode: "build" },
    grant: "build",
  });
  const ran = await request(`/api/automations/${created.body.id}/run`, "POST", {
    requestId: "now",
  });
  const run = store.require("runs", ran.body.id);
  const { act, finish } = claimed(run.sessionId!);
  const started = await act("create_session", {
    projectId: shop.id,
    prompt: "How is it going?",
    followUp: true,
  });
  finish("Asked Shop.");
  claimed(started.body.sessionId).finish("All good.");
  const report = store
    .list("messages", { sessionId: run.sessionId! })
    .find((m) => m.origin?.kind === "report");
  assert.ok(report, "the Workspace session hears back");
  assert.match(report.content, /All good/);
  const [asked] = store.list("messages", { sessionId: started.body.sessionId });
  assert.ok(
    asked.origin?.kind === "automation" &&
      asked.origin.via?.reportBack?.reportedAt,
    "reported once",
  );
});

test("a Workspace automation run's delegated work proposes definitions, and its own turn delivers nothing", async (t) => {
  const { store, project, claimed, workspace, request } = setup(t);
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: "repo",
        name: "acme/garden",
        profile: "git_source",
        remote: "https://github.com/acme/garden",
      },
    ],
  });
  const created = await request("/api/automations", "POST", {
    projectId: workspace.id,
    name: "Keep Garden building",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 6 * * *", tz: "UTC" },
    action: { prompt: "Make Garden's tests pass" },
    grant: "merge_main",
  });
  const ran = await request(`/api/automations/${created.body.id}/run`, "POST", {
    requestId: "now",
  });
  const run = store.require("runs", ran.body.id);
  const ws = claimed(run.sessionId!);
  const started = await ws.act("create_session", {
    projectId: project.id,
    prompt: "Make the tests pass",
    mode: "build",
  });
  const delegated = claimed(started.body.sessionId),
    e = delegated.job.execution;
  // A changed default stays a proposal in the Workspace session that asked.
  const previous = store.require("projects", project.id).definition;
  const r = await createApp(store, config, { call: async () => ({}) }).request(
    `${config.origin}/api/worker/executions/${e.id}/project-definition`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        leaseToken: e.leaseToken,
        definition: { ...previous, test: "npm run everything" },
      }),
    },
  );
  assert.equal(r.status, 200);
  const result = await r.json();
  assert.equal(result.savedToProject, false);
  assert.deepEqual(store.require("projects", project.id).definition, previous);
  assert.equal(
    store.require("artifacts", result.proposal.id).sessionId,
    run.sessionId,
  );
  // The Workspace session has no code: its succeeded turn ends the run.
  ws.finish("Started the fix.");
  const after = store.require("runs", run.id);
  assert.equal(after.status, "succeeded");
  assert.equal(after.requested, undefined);
  assert.equal(
    store.list("deliveries", { sessionId: run.sessionId! }).length,
    0,
  );
});
