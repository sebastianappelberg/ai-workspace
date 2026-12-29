import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createApp } from "../server/app.ts";
import type { GitHubConnection } from "../server/github.ts";
import type { GitHubConnectionState } from "../shared/types.ts";
import { signals } from "../server/signals.ts";
import { config } from "./fixtures.ts";
import { proposalLifetimeMs } from "../contract/approvals.ts";
import { putResource } from "./resource-fixture.ts";
import { setup, owner } from "./workspace-fixture.ts";

test("the owner undoes a workspace action, unless what it changed has changed since", async (t) => {
  const { turn, project, request, store, approve } = setup(t);
  const { act, job } = turn("Tidy the garden instructions");
  const proposal = await act("update_project", {
    projectId: project.id,
    instructions: "Water at dawn",
    documents: [{ name: "Beds", content: "Four beds" }],
  });
  assert.equal(store.require("projects", project.id).instructions, "");
  const update = await approve(proposal);
  assert.equal(update.status, 200);
  assert.equal(
    store.require("projects", project.id).instructions,
    "Water at dawn",
  );
  const view = (await request(`/api/sessions/${job.session.id}`)).body;
  assert.equal(view.actions.length, 1);
  assert.equal(view.actions[0].id, update.body.actionId);
  const undone = await request(
    `/api/actions/${update.body.actionId}/undo`,
    "POST",
  );
  assert.equal(undone.status, 200);
  assert.ok(undone.body.undoneAt);
  const restored = store.require("projects", project.id);
  assert.equal(restored.instructions, "");
  assert.deepEqual(restored.documents, []);
  assert.equal(
    (await request(`/api/actions/${update.body.actionId}/undo`, "POST")).status,
    409,
  );
  // A later owner edit wins over undo.
  const renameProposal = await act("update_project", {
    projectId: project.id,
    name: "Allotment",
  });
  const rename = await approve(renameProposal);
  await request(`/api/projects/${project.id}`, "PATCH", { name: "Orchard" });
  const refused = await request(
    `/api/actions/${rename.body.actionId}/undo`,
    "POST",
  );
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /name changed since/);
  assert.equal(store.require("projects", project.id).name, "Orchard");
  // Archiving undoes to a restore.
  const archived = await act("archive_project", { projectId: project.id });
  assert.ok(store.require("projects", project.id).archivedAt);
  await request(`/api/actions/${archived.body.actionId}/undo`, "POST");
  assert.equal(store.require("projects", project.id).archivedAt, undefined);
  // Sent messages can't be undone.
  const sent = await act("send_message", {
    sessionId: store.list("sessions", { projectId: project.id })[0].id,
    content: "How is it going?",
    intent: "discuss",
  });
  assert.equal(sent.body.undoable, false);
  assert.equal(
    (await request(`/api/actions/${sent.body.actionId}/undo`, "POST")).status,
    409,
  );
});

test("an applied Workspace proposal stays applied, and other artifacts have no proposal", async (t) => {
  const { turn, project, domain, store, request, approve, target } = setup(t);
  const { act, job } = turn("Rename the garden");
  const proposal = await act("update_project", {
    projectId: project.id,
    name: "Allotment",
  });
  const artifact = async () =>
    (await request(`/api/sessions/${job.session.id}`)).body.artifacts.find(
      (a: any) => a.id === proposal.body.id,
    );
  assert.equal((await artifact()).appliedAt, undefined);
  assert.equal((await approve(proposal)).status, 200);
  assert.ok((await artifact()).appliedAt);
  assert.equal(
    (await request(`/api/artifacts/${proposal.body.id}/proposal`)).body.status,
    "applied",
  );
  const note = domain.artifact(store.require("sessions", target.id), {
    kind: "document",
    name: "Notes",
    mime: "text/markdown",
    content: "Beds",
  });
  const missing = await request(`/api/artifacts/${note.id}/proposal`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "Proposal not found");
});

test("Workspace configuration needs exact owner Apply, rejects stale/replayed proposals and preserves omitted definition fields", async (t) => {
  const { turn, project, store, request, approve } = setup(t);
  const { act, job } = turn("Configure the project");
  const original = store.require("projects", project.id);
  const proposed = await act("update_project", {
    projectId: project.id,
    instructions: "Reviewed instructions",
    definition: { test: "npm test" },
    documents: [{ name: "Brief", content: "Context" }],
    sources: [{ remote: "acme/garden" }],
  });
  assert.equal(proposed.status, 200);
  assert.equal(proposed.body.status, "proposed");
  assert.equal(
    store.require("projects", project.id).instructions,
    original.instructions,
  );
  assert.equal(
    store.list("actions", { executionId: job.execution.id }).length,
    0,
  );
  const view = await request(`/api/artifacts/${proposed.body.id}/proposal`);
  assert.equal(view.body.status, "pending");
  assert.equal(view.body.after.definition.start, original.definition.start);
  assert.equal(
    view.body.after.sources[0].remote,
    "https://github.com/acme/garden",
  );
  assert.ok(view.body.after.documents[0].id);
  const applied = await approve(proposed);
  assert.equal(applied.status, 200);
  assert.equal(
    store.require("projects", project.id).definition.test,
    "npm test",
  );
  assert.equal(
    store.require("projects", project.id).instructions,
    "Reviewed instructions",
  );
  assert.equal((await approve(proposed)).body.actionId, applied.body.actionId);
  assert.equal(
    (
      await request(`/api/artifacts/${proposed.body.id}/apply`, "POST", {
        requestId: "replay",
        expectedVersionId: proposed.body.id,
      })
    ).status,
    409,
  );
  assert.equal(
    store.list("actions", { executionId: job.execution.id }).length,
    1,
  );
  const stale = await act("update_project", {
    projectId: project.id,
    instructions: "Outdated proposal",
  });
  await request(`/api/projects/${project.id}`, "PATCH", {
    instructions: "Owner wrote this",
  });
  assert.equal(
    (await request(`/api/artifacts/${stale.body.id}/proposal`)).body.status,
    "stale",
  );
  assert.equal((await approve(stale)).status, 409);
  assert.equal(
    store.require("projects", project.id).instructions,
    "Owner wrote this",
  );
  assert.equal(
    (
      await act("update_project", {
        projectId: project.id,
        allowContainerEngine: true,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await act("update_project", {
        projectId: project.id,
        definition: { variables: { DB_PASSWORD: "[redacted]" } },
      })
    ).status,
    400,
  );
});

test("project proposals go stale only when a part they change was changed", async (t) => {
  const { turn, project, store, request, approve } = setup(t);
  const { act } = turn("Configure in parts");
  const stored = () => store.require("projects", project.id);
  const status = async (p: { body: any }) =>
    (await request(`/api/artifacts/${p.body.id}/proposal`)).body.status;
  const seeded = await request(`/api/projects/${project.id}`, "PATCH", {
    documents: [
      { id: randomUUID(), name: "One", content: "1", version: 1 },
      { id: randomUUID(), name: "Two", content: "2", version: 1 },
    ],
  });
  assert.equal(seeded.status, 200);
  const [one, two] = stored().documents.map(({ id, name, content }) => ({
    id,
    name,
    content,
  }));
  // Different definition keys and different documents both apply.
  const setup1 = await act("update_project", {
    projectId: project.id,
    definition: { test: "npm test" },
    documents: [{ id: one.id, name: "One", content: "1 edited" }, two],
  });
  const setup2 = await act("update_project", {
    projectId: project.id,
    definition: { setup: "npm ci" },
    documents: [one, { id: two.id, name: "Two", content: "2 edited" }],
  });
  // Repeats the first one's environment and adds a design document.
  const design = await act("update_project", {
    projectId: project.id,
    definition: { test: "npm test" },
    documents: [one, two, { name: "Design", content: "Plan" }],
  });
  // The same values as the first, already applied by then.
  const repeat = await act("update_project", {
    projectId: project.id,
    definition: { test: "npm test" },
  });
  // A different value for the same key.
  const conflict = await act("update_project", {
    projectId: project.id,
    definition: { test: "npm run check" },
  });
  // Stored before parts: the whole snapshot still decides.
  const legacy = await act("update_project", {
    projectId: project.id,
    instructions: "Legacy",
  });
  const { parts: _, ...old } = store.require("proposals", legacy.body.id);
  store.put("proposals", old);

  assert.equal((await approve(setup1)).status, 200);
  assert.equal(await status(setup2), "pending");
  // The card shows what Apply writes: its parts over the project as it is now.
  const view = (await request(`/api/artifacts/${setup2.body.id}/proposal`))
    .body;
  assert.equal(view.after.definition.test, "npm test");
  assert.equal(view.after.definition.setup, "npm ci");
  assert.deepEqual(
    view.after.documents.map((d: any) => d.content),
    ["1 edited", "2 edited"],
  );
  assert.equal((await approve(setup2)).status, 200);
  assert.equal(await status(design), "pending");
  assert.equal((await approve(design)).status, 200);
  assert.equal(stored().definition.test, "npm test");
  assert.equal(stored().definition.setup, "npm ci");
  assert.deepEqual(
    stored().documents.map((d) => [d.id, d.content]),
    [
      [one.id, "1 edited"],
      [two.id, "2 edited"],
      [stored().documents[2].id, "Plan"],
    ],
  );
  assert.equal(await status(repeat), "in_effect");
  assert.equal((await approve(repeat)).status, 409);
  assert.equal(await status(conflict), "stale");
  assert.equal((await approve(conflict)).status, 409);
  assert.equal(stored().definition.test, "npm test");
  // A legacy proposal is stale once anything it read changed, and the exact
  // version check still holds for one that applies.
  assert.equal(await status(legacy), "pending");
  const wrong = await request(
    `/api/artifacts/${legacy.body.id}/apply`,
    "POST",
    { requestId: "wrong-version", expectedVersionId: setup1.body.id },
  );
  assert.equal(wrong.status, 409);
  assert.equal((await approve(legacy)).status, 200);
  assert.equal(stored().instructions, "Legacy");
  const legacyStale = await act("update_project", {
    projectId: project.id,
    definition: { start: "npm start" },
  });
  const { parts: __, ...older } = store.require(
    "proposals",
    legacyStale.body.id,
  );
  store.put("proposals", older);
  await request(`/api/projects/${project.id}`, "PATCH", {
    definition: { ...stored().definition, setup: "npm install" },
  });
  assert.equal(await status(legacyStale), "stale");
});

test("project proposal documents keep whole-list writes when parts would be ambiguous or invalid", async (t) => {
  const { turn, project, store, request, approve } = setup(t);
  const { act } = turn("Documents in parts");
  const stored = () => store.require("projects", project.id);
  const listed = () =>
    stored().documents.map(({ id, name, content }) => ({ id, name, content }));
  const view = async (p: { body: any }) =>
    (await request(`/api/artifacts/${p.body.id}/proposal`)).body;
  await request(`/api/projects/${project.id}`, "PATCH", {
    documents: [
      { id: randomUUID(), name: "One", content: "1", version: 1 },
      { id: randomUUID(), name: "Two", content: "2", version: 1 },
    ],
  });
  const [one, two] = listed();
  // Two different values for one document are refused when proposed.
  const twice = await act("update_project", {
    projectId: project.id,
    documents: [one, { ...one, content: "other" }, two],
  });
  assert.equal(twice.status, 400);
  // A swap applies as the proposed order.
  const swap = await act("update_project", {
    projectId: project.id,
    documents: [two, one],
  });
  assert.equal((await view(swap)).status, "pending");
  assert.equal((await approve(swap)).status, 200);
  assert.deepEqual(
    listed().map((d) => d.name),
    ["Two", "One"],
  );
  // A new document replacing one under its name, and two new documents
  // sharing a name, are written as proposed.
  const replacement = { id: randomUUID(), name: "One", content: "new" };
  const replace = await act("update_project", {
    projectId: project.id,
    documents: [two, replacement],
  });
  assert.equal((await approve(replace)).status, 200);
  assert.deepEqual(listed(), [two, replacement]);
  const same = [
    { id: randomUUID(), name: "Same", content: "a" },
    { id: randomUUID(), name: "Same", content: "b" },
  ];
  const pair = await act("update_project", {
    projectId: project.id,
    documents: [two, replacement, ...same],
  });
  assert.equal((await approve(pair)).status, 200);
  assert.deepEqual(listed(), [two, replacement, ...same]);
  // Two proposals that each fit, but not together: the second goes stale.
  const many = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `${prefix} ${i}`,
      content: "x",
    }));
  const base = listed();
  const first = await act("update_project", {
    projectId: project.id,
    documents: [...base, ...many("A", 50)],
  });
  const second = await act("update_project", {
    projectId: project.id,
    documents: [...base, ...many("B", 50)],
  });
  assert.equal((await approve(first)).status, 200);
  const late = await view(second);
  assert.equal(late.status, "stale");
  assert.equal(late.after.documents.length, 54);
  assert.equal((await approve(second)).status, 409);
  assert.equal(stored().documents.length, 54);
  // An applied card keeps showing what it wrote after the project moves on.
  const edit = await act("update_project", {
    projectId: project.id,
    documents: listed().map((d) =>
      d.id === two.id ? { ...d, content: "2 edited" } : d,
    ),
  });
  assert.equal((await approve(edit)).status, 200);
  await request(`/api/projects/${project.id}`, "PATCH", { documents: [] });
  const applied = await view(edit);
  assert.equal(applied.status, "applied");
  assert.equal(
    applied.after.documents.find((d: any) => d.id === two.id).content,
    "2 edited",
  );
  // Two documents taking a new document's name make it stale in any order.
  const design = await act("update_project", {
    projectId: project.id,
    instructions: "Designed",
    documents: [{ name: "Design", content: "Plan" }],
  });
  const matching = { id: randomUUID(), name: "Design", content: "Plan" };
  const other = { id: randomUUID(), name: "Design", content: "Other" };
  for (const order of [
    [other, matching],
    [matching, other],
  ]) {
    await request(`/api/projects/${project.id}`, "PATCH", {
      documents: order.map((d) => ({ ...d, version: 1 })),
    });
    assert.equal((await view(design)).status, "stale");
  }
  assert.equal((await approve(design)).status, 409);
  assert.notEqual(stored().instructions, "Designed");
});

test("project creation, settings and unlocking have no mutation before owner Apply", async (t) => {
  const { turn, project, target, store, approve } = setup(t);
  const { act } = turn("Create and configure");
  const count = store.all("projects").length;
  const creation = await act("create_project", {
    name: "New project",
    instructions: "Instructions",
    sources: [{ remote: "acme/new" }],
  });
  assert.equal(creation.body.projectId, undefined);
  assert.equal(store.all("projects").length, count);
  const created = await approve(creation);
  assert.equal(created.status, 200);
  const made = store.require("projects", created.body.projectId);
  assert.equal(made.instructions, "Instructions");
  assert.deepEqual(
    made.sources.map(({ id, ...s }) => s),
    [
      {
        name: "acme/new",
        profile: "git_source",
        remote: "https://github.com/acme/new",
      },
    ],
  );
  // Sources are the only name: the old field is refused, not dropped.
  const renamed = await act("create_project", {
    name: "Old name",
    repositories: [{ remote: "acme/old" }],
  });
  assert.equal(renamed.status, 400);
  const capacity = store.require("settings", "settings").capacity;
  const setting = await act("update_settings", { capacity: 2 });
  assert.equal(store.require("settings", "settings").capacity, capacity);
  assert.equal((await approve(setting)).status, 200);
  assert.equal(store.require("settings", "settings").capacity, 2);
  store.put("sessions", {
    ...store.require("sessions", target.id),
    readOnly: true,
  });
  const unlock = await act("update_session", {
    sessionId: target.id,
    readOnly: false,
  });
  assert.equal(store.require("sessions", target.id).readOnly, true);
  assert.equal((await approve(unlock)).status, 200);
  assert.equal(store.require("sessions", target.id).readOnly, false);
  assert.equal(
    store.require("projects", project.id).allowContainerEngine,
    undefined,
  );
});

test("a Workspace project proposal can create a GitHub repository through the owner's creation path", async (t) => {
  let connection: GitHubConnectionState = { status: "disconnected" };
  const github = { status: () => connection } as unknown as GitHubConnection;
  const { turn, store, request } = setup(t, github);
  const { act } = turn("Create Reasons, Anyway with a repository");
  const projects = () => store.all("projects").length;
  const count = projects();
  const combined = await act("create_project", {
    name: "Reasons, Anyway",
    sources: [{ remote: "acme/reasons" }],
    newRepository: { name: "reasons-anyway" },
  });
  assert.equal(combined.status, 400);
  assert.match(JSON.stringify(combined.body), /cannot also select existing/);
  const invalid = await act("create_project", {
    name: "Reasons, Anyway",
    newRepository: { name: "not a name" },
  });
  assert.equal(invalid.status, 400);
  const proposal = await act("create_project", {
    name: "Reasons, Anyway",
    instructions: "Essays",
    newRepository: { name: "reasons-anyway", description: "Essays" },
  });
  assert.equal(proposal.status, 200);
  assert.equal(proposal.body.status, "proposed");
  assert.equal(projects(), count);
  const view = await request(`/api/artifacts/${proposal.body.id}/proposal`);
  assert.equal(view.body.status, "pending");
  assert.match(view.body.title, /new private GitHub repository reasons-anyway/);
  assert.match(view.body.warning, /creates the private repository/);
  assert.deepEqual(view.body.after.newRepository, {
    name: "reasons-anyway",
    description: "Essays",
    private: true,
  });
  const apply = (requestId: string) =>
    request(`/api/artifacts/${proposal.body.id}/apply`, "POST", {
      requestId,
      expectedVersionId: proposal.body.id,
    });
  // Without GitHub nothing is created and the proposal stays applicable.
  const refused = await apply("apply-disconnected");
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Connect GitHub in Settings/);
  assert.equal(projects(), count);
  assert.equal(store.list("repositoryCreations").length, 0);
  connection = { status: "connected", login: "fixture-owner" };
  const applied = await apply("apply-connected");
  assert.equal(applied.status, 200);
  assert.equal(applied.body.repositoryCreation, "queued");
  const p = store.require("projects", applied.body.projectId);
  assert.equal(p.name, "Reasons, Anyway");
  assert.equal(p.instructions, "Essays");
  assert.deepEqual(p.sources, []);
  assert.deepEqual(
    (({ owner, name, description, private: hidden, status }) => ({
      owner,
      name,
      description,
      private: hidden,
      status,
    }))(p.repositoryCreation!),
    {
      owner: "fixture-owner",
      name: "reasons-anyway",
      description: "Essays",
      private: true,
      status: "queued",
    },
  );
  // A retried Apply returns the same project; a new one is refused.
  const retried = await apply("apply-connected");
  assert.equal(retried.status, 200);
  assert.equal(retried.body.projectId, p.id);
  assert.equal((await apply("apply-again")).status, 409);
  assert.equal(projects(), count + 1);
  assert.equal(store.list("repositoryCreations").length, 1);
  // The project was keyed by the proposal version, the way the dialog keys it.
  const replay = await request("/api/projects", "POST", {
    name: "Reasons, Anyway",
    instructions: "Essays",
    documents: [],
    sources: [],
    definition: p.definition,
    newRepository: {
      name: "reasons-anyway",
      description: "Essays",
      private: true,
    },
    requestId: `workspace-proposal-${proposal.body.id}`,
  });
  assert.equal(replay.body.id, p.id);
  assert.equal(projects(), count + 1);
  assert.equal(store.list("repositoryCreations").length, 1);
});

test("only latest registered Workspace artifacts execute; Plan proposals are allowed but agent approval is not", async (testContext) => {
  const { turn, project, store, request } = setup(testContext);
  const t = turn("Propose an engine", "plan");
  const evidence = async (artifact: any) => {
    const r = await createApp(store, config, {
      call: async () => ({}),
    }).request(
      `${config.origin}/api/worker/executions/${t.job.execution.id}/evidence`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.workerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          leaseToken: t.job.execution.leaseToken,
          artifact,
        }),
      },
    );
    return { status: r.status, body: await r.json() };
  };
  const content = JSON.stringify({
    format: "workbench-action/2",
    action: "allow_container_engine",
    input: { projectId: project.id, allow: true },
  });
  const first = await evidence({
    action: "create",
    requestId: "engine1",
    kind: "document",
    name: "Engine",
    mime: "application/vnd.workbench.action+json",
    content,
  });
  assert.equal(first.status, 200);
  const a = first.body.artifact;
  const newer = await evidence({
    action: "update",
    requestId: "engine2",
    artifactId: a.artifactId,
    expectedVersionId: a.id,
    kind: "document",
    mime: "application/vnd.workbench.action+json",
    content,
  });
  assert.equal(newer.status, 200);
  assert.equal(
    (
      await request(`/api/artifacts/${a.id}/apply`, "POST", {
        requestId: "old",
        expectedVersionId: a.id,
      })
    ).status,
    409,
  );
  const r = await createApp(store, config, { call: async () => ({}) }).request(
    `${config.origin}/api/artifacts/${newer.body.artifact.id}/apply`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        requestId: "not-owner",
        expectedVersionId: newer.body.artifact.id,
      }),
    },
  );
  assert.equal(r.status, 401);
  assert.equal(
    (
      await request(`/api/artifacts/${newer.body.artifact.id}/apply`, "POST", {
        requestId: "owner",
        expectedVersionId: newer.body.artifact.id,
      })
    ).status,
    200,
  );
  const replay = await evidence({
    action: "update",
    requestId: "engine3",
    artifactId: a.artifactId,
    expectedVersionId: newer.body.artifact.id,
    kind: "document",
    mime: "application/vnd.workbench.action+json",
    content,
  });
  assert.equal(replay.status, 409);
});

test("the Workspace writes new snippets, and changing text already in use is the owner's to apply", async (t) => {
  const { turn, store, project, request } = setup(t);
  // The owner's own routes: a snippet, listed with where it is used.
  const tone = await request("/api/snippets", "POST", {
    name: "Tone",
    text: "Be brief.",
  });
  assert.equal(tone.status, 200);
  const instructions = await request(`/api/projects/${project.id}`, "PATCH", {
    instructions: "{{Tone}}",
  });
  assert.equal(instructions.status, 200);
  const listed = (await request("/api/snippets")).body;
  assert.deepEqual(listed[0].usedIn.projects, [
    { id: project.id, name: "Garden" },
  ]);
  // The state names them for completion, without their text.
  const state = (await request("/api/state")).body;
  assert.deepEqual(state.snippets, [
    { id: tone.body.id, name: "Tone", preview: "Be brief." },
  ]);
  const tooLong = await request("/api/snippets", "POST", {
    name: "Long",
    text: "x".repeat(20_000),
  });
  assert.equal(tooLong.status, 200);
  const over = await request(`/api/projects/${project.id}`, "PATCH", {
    instructions: "{{Long}}".repeat(6),
  });
  assert.equal(over.status, 400);
  assert.match(
    over.body.error,
    /Project instructions would be 120,000 characters/,
  );
  const { act } = turn("Share the upkeep instructions");
  // A new name nothing uses yet is the Workspace's to create, and undo.
  const upkeep = await act("create_snippet", {
    name: "Upkeep",
    text: "Update dependencies.",
  });
  assert.equal(upkeep.status, 200, JSON.stringify(upkeep.body));
  assert.equal(upkeep.body.undoable, true);
  const id = upkeep.body.snippetId;
  assert.equal(
    (await act("update_snippet", { snippetId: id, text: "Upgrade." })).status,
    200,
  );
  assert.equal(store.require("snippets", id).text, "Upgrade.");
  const read = await act("snippets");
  assert.ok(read.body.snippets.some((s: any) => s.name === "Upkeep"));
  // Changing one that project instructions use is proposed, not applied.
  const change = await act("update_snippet", {
    snippetId: tone.body.id,
    text: "Be thorough.",
  });
  assert.equal(change.body.status, "proposed");
  assert.equal(store.require("snippets", tone.body.id).text, "Be brief.");
  // So is creating a snippet under a name instructions already say.
  await request(`/api/projects/${project.id}`, "PATCH", {
    instructions: "{{Tone}} {{Voice}}",
  });
  const voice = await act("create_snippet", { name: "Voice", text: "Warm." });
  assert.equal(voice.body.status, "proposed");
  assert.ok(!store.all("snippets").some((s) => s.name === "Voice"));
  const applied = await request(
    `/api/artifacts/${change.body.id}/apply`,
    "POST",
    {
      requestId: "apply-tone",
      expectedVersionId: change.body.id,
    },
  );
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(store.require("snippets", tone.body.id).text, "Be thorough.");
  // A snippet in use can't be deleted, by the Workspace or anyone.
  const removing = await act("delete_snippet", { snippetId: tone.body.id });
  assert.equal(removing.status, 409);
  assert.match(removing.body.error, /used in the instructions of Garden/);
  const undone = await request(
    `/api/actions/${upkeep.body.actionId}/undo`,
    "POST",
  );
  assert.equal(undone.status, 409, "the snippet changed since it was created");
});

test("one approvals inbox lists Workspace proposals and agent batches, newest first, and discards either", async (t) => {
  const { turn, store, domain, operationsData, request, approve, project } =
    setup(t);
  const waiting: any[] = [];
  signals(store).subscribe("inbox-test", (signal) => {
    if (signal.kind === "approval.waiting") waiting.push(signal);
  });
  const agora = domain.createProject(owner, "Agora");
  const c = putResource(store, {
    ownerId: owner,
    projectId: agora.id,
    name: "Agora app",
    adapter: "ops-app",
    baseUrl: "https://agora.example/ops",
    origin: "owner",
    capabilities: ["health", "queues"],
    status: "connected",
    checks: {},
    queues: {
      okAt: new Date().toISOString(),
      list: [
        {
          id: "duplicates",
          title: "Possible duplicates",
          open: 1,
          collected: 1,
        },
      ],
    },
  });
  operationsData.queues.replace(
    c.id,
    [
      {
        id: "duplicates",
        items: [
          {
            id: "pair-1",
            title: "Kant lecture",
            fields: [],
            sections: [],
            actions: [{ id: "merge", label: "Merge", reversible: false }],
          },
        ],
      },
    ],
    new Date().toISOString(),
  );
  const { act, finish } = turn("Tidy up");
  const proposed = await act("update_project", {
    projectId: project.id,
    instructions: "Reviewed instructions",
  });
  assert.equal(proposed.body.status, "proposed");
  const batch = await act("connection_propose", {
    projectId: agora.id,
    queue: "duplicates",
    items: [{ itemId: "pair-1", action: "merge", reason: "Same lecture" }],
  });
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  finish("Proposed both.");
  const artifactId = store.require("artifacts", proposed.body.id).artifactId;

  // Both wait, the newest first, each saying how it's applied and where.
  const open = (await request("/api/approvals?status=open")).body;
  assert.deepEqual(
    open.map((a: any) => [a.provider, a.kind, a.needs, a.status]),
    [
      ["connections", "queue", "passkey", "pending"],
      ["workspace", "action", "apply", "pending"],
    ],
  );
  const [queued, action] = open;
  assert.equal(queued.id, batch.body.batchId);
  assert.equal(queued.title, "1 decision on Possible duplicates in Agora app");
  assert.equal(queued.projectId, agora.id);
  assert.deepEqual(queued.items, [
    { label: "Merge: Kant lecture", detail: "Same lecture" },
  ]);
  assert.equal(queued.proposedBy.kind, "workspace");
  assert.deepEqual(queued.opens, { kind: "operations", projectId: agora.id });
  assert.ok(queued.expiresAt);
  assert.equal(action.id, artifactId);
  assert.equal(action.title, `Update project — ${project.name}`);
  assert.equal(action.projectId, project.id);
  assert.deepEqual(action.items, [{ label: "Sets instructions" }]);
  assert.deepEqual(action.opens, {
    kind: "artifact",
    sessionId: store.require("artifacts", proposed.body.id).sessionId,
    artifactId,
    versionId: proposed.body.id,
  });
  assert.equal((await request("/api/state")).body.approvalsWaiting, 2);
  assert.deepEqual(
    (await request(`/api/approvals?projectId=${agora.id}`)).body.map(
      (a: any) => a.id,
    ),
    [queued.id],
  );
  assert.equal(
    (await request(`/api/approvals?status=open&limit=1&offset=1`)).body[0].id,
    artifactId,
  );
  // Only the agent's batch asks for the passkey with a push.
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].facts.approvalId, queued.id);
  assert.match(
    waiting[0].summary,
    /A decision on Possible duplicates in Agora app waits for your passkey/,
  );

  // Discarding a proposal means it can't be applied, here or on its card.
  const discarded = await request(
    `/api/approvals/${artifactId}/discard`,
    "POST",
  );
  assert.equal(discarded.status, 200, JSON.stringify(discarded.body));
  assert.equal(discarded.body.status, "discarded");
  assert.ok(discarded.body.decidedAt);
  assert.equal(
    (await request(`/api/artifacts/${proposed.body.id}/proposal`)).body.status,
    "discarded",
  );
  assert.equal((await approve(proposed)).status, 409);
  assert.equal(
    store.require("projects", project.id).instructions,
    project.instructions,
  );
  assert.equal(
    (await request(`/api/approvals/${artifactId}/discard`, "POST")).status,
    409,
  );
  // A batch is discarded through its own provider.
  assert.equal(
    (await request(`/api/approvals/${queued.id}/discard`, "POST")).body.status,
    "discarded",
  );
  assert.equal(store.require("approvals", queued.id).status, "discarded");
  assert.equal((await request("/api/approvals/missing")).status, 404);

  // An applied proposal and one whose target changed are decided.
  const next = turn("Rename");
  const applied = await next.act("update_project", {
    projectId: project.id,
    instructions: "Applied instructions",
  });
  const stale = await next.act("update_project", {
    projectId: agora.id,
    instructions: "Outdated",
  });
  next.finish("Proposed two.");
  assert.equal((await approve(applied)).status, 200);
  await request(`/api/projects/${agora.id}`, "PATCH", {
    instructions: "Owner wrote this",
  });
  assert.equal((await request("/api/approvals?status=open")).body.length, 0);
  assert.equal((await request("/api/state")).body.approvalsWaiting, 0);
  const decided = (await request("/api/approvals?status=decided")).body;
  assert.deepEqual(decided.map((a: any) => a.status).sort(), [
    "applied",
    "discarded",
    "discarded",
    "expired",
  ]);
  assert.equal(
    decided.find((a: any) => a.status === "applied").id,
    store.require("artifacts", applied.body.id).artifactId,
  );
  assert.equal(
    decided.find((a: any) => a.status === "expired").id,
    store.require("artifacts", stale.body.id).artifactId,
  );

  // A proposal left a week expires like a batch: out of Waiting, into
  // Decided at its expiry, and Apply and Discard refuse it.
  const late = turn("Later");
  const old = await late.act("update_project", {
    projectId: project.id,
    instructions: "Forgotten",
  });
  late.finish("Proposed.");
  const oldId = store.require("artifacts", old.body.id).artifactId;
  const fresh = (await request(`/api/approvals/${oldId}`)).body;
  assert.equal(fresh.status, "pending");
  assert.equal(
    Date.parse(fresh.expiresAt) - Date.parse(fresh.createdAt),
    proposalLifetimeMs,
  );
  const published = new Date(
    Date.now() - proposalLifetimeMs - 60_000,
  ).toISOString();
  store.put("proposals", {
    ...store.require("proposals", old.body.id),
    createdAt: published,
  });
  assert.equal((await request("/api/state")).body.approvalsWaiting, 0);
  const expired = (await request(`/api/approvals/${oldId}`)).body;
  assert.equal(expired.status, "expired");
  assert.equal(expired.expiresAt, undefined);
  assert.equal(
    expired.decidedAt,
    new Date(Date.parse(published) + proposalLifetimeMs).toISOString(),
  );
  assert.ok(
    (await request("/api/approvals?status=decided")).body.some(
      (a: any) => a.id === oldId,
    ),
  );
  assert.equal(
    (await request(`/api/artifacts/${old.body.id}/proposal`)).body.status,
    "expired",
  );
  const refused = await approve(old);
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /expired/);
  assert.equal(
    store.require("projects", project.id).instructions,
    "Applied instructions",
  );
  assert.equal(
    (await request(`/api/approvals/${oldId}/discard`, "POST")).status,
    409,
  );
});

test("Workspace create_session and update_session support reviewModel with undo", async (t) => {
  const { turn, project, store, request } = setup(t);
  const { job, act } = turn("Change review model");
  const initialReview = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "high" as const,
  };
  const updatedReview = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "medium" as const,
  };
  const created = await act("create_session", {
    projectId: project.id,
    prompt: "Audit with custom reviewer",
    reviewModel: initialReview,
  });
  assert.equal(created.status, 200);
  const sid = created.body.sessionId as string;
  assert.deepEqual(store.require("sessions", sid).reviewModel, initialReview);

  const read = await act("session", { sessionId: sid });
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.session.reviewModel, initialReview);

  const changed = await act("update_session", {
    sessionId: sid,
    reviewModel: updatedReview,
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(store.require("sessions", sid).reviewModel, updatedReview);

  const [action] = store
    .list("actions", { executionId: job.execution.id })
    .filter((a) => a.title.includes("review model"));
  assert.ok(action);
  const undone = await request(`/api/actions/${action.id}/undo`, "POST");
  assert.equal(undone.status, 200);
  assert.deepEqual(store.require("sessions", sid).reviewModel, initialReview);
});

test("undoing a cleared review model restores it, but never over a newer choice", async (t) => {
  const { turn, project, store, request } = setup(t);
  const { job, act } = turn("Clear review models");
  const original = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "medium" as const,
  };
  const newer = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "high" as const,
  };
  const cleared = async () => {
    const created = await act("create_session", {
      projectId: project.id,
      prompt: "Audit with custom reviewer",
      reviewModel: original,
    });
    const id = created.body.sessionId as string;
    const change = await act("update_session", {
      sessionId: id,
      reviewModel: null,
    });
    assert.equal(change.status, 200);
    assert.equal(store.require("sessions", id).reviewModel, undefined);
    const action = store
      .list("actions", { executionId: job.execution.id })
      .find(
        (a) => a.title.includes("review model") && a.target.sessionId === id,
      );
    assert.ok(action);
    const undo = () => request(`/api/actions/${action.id}/undo`, "POST");
    return { id, undo };
  };
  const untouched = await cleared();
  assert.equal((await untouched.undo()).status, 200);
  assert.deepEqual(
    store.require("sessions", untouched.id).reviewModel,
    original,
  );

  const changed = await cleared();
  const patched = await request(`/api/sessions/${changed.id}`, "PATCH", {
    reviewModel: newer,
  });
  assert.equal(patched.status, 200);
  assert.equal((await changed.undo()).status, 409);
  assert.deepEqual(store.require("sessions", changed.id).reviewModel, newer);
});
