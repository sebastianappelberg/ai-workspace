import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import { migrate, migrations } from "../server/migrations.ts";
import { contextFor, promptFor, skillFiles } from "../server/turn-context.ts";
import type { Job, Skill } from "../shared/types.ts";
import {
  parseSkillMarkdown,
  parseSkillProposal,
  rankSkills,
  removeTrigger,
  skillFileProblem,
  skillFormat,
  skillName,
  skillPreview,
  skillTrigger,
  typedSkillName,
  type SkillSummary,
} from "../shared/skills.ts";

const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  dataDir: "/tmp/test",
};
const owner = "local-owner";
const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
const model = (harness: "codex" | "claude") => ({
  harness,
  model: "test-model",
  effort: "high" as const,
});
function setup() {
  const domain = new Domain(new Store()),
    store = domain.store;
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: { codex: model("codex"), claude: model("claude") },
    review: model("codex"),
    capacity: 16,
  });
  const project = domain.createProject(owner, "Garden");
  const session = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Plan the beds",
    requestId: "first",
  });
  const gateway: Gateway = { call: async () => ({ ok: true }) };
  const app = createApp(store, config, gateway);
  const request = async (path: string, method = "GET", body?: unknown) => {
    const r = await app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const skill = async (name: string, extra: Record<string, unknown> = {}) => {
    const r = await request("/api/skills", "POST", {
      name,
      content: `# ${name}\n\nDo it well.`,
      ...extra,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body as Skill;
  };
  /** A workspace turn's tool caller. */
  function workspaceTurn(prompt: string) {
    const ws = domain.createSession(owner, {
      projectId: domain.workspace(owner).id,
      prompt,
      mode: "build",
      requestId: `ws-${prompt}`,
    });
    let job: Job | null = null;
    for (let i = 0; i < 10 && job?.session.id !== ws.id; i++)
      job = domain.claim();
    assert.equal(job?.session.id, ws.id);
    return async (action: string, input: unknown = {}) => {
      const r = await app.request(
        `${config.origin}/api/worker/executions/${job!.execution.id}/workspace`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.workerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            leaseToken: job!.execution.leaseToken,
            action,
            input,
          }),
        },
      );
      return { status: r.status, body: await r.json() };
    };
  }
  return {
    domain,
    store,
    project,
    session,
    app,
    request,
    skill,
    workspaceTurn,
  };
}

test("names, previews, SKILL.md files and supporting file paths", () => {
  assert.equal(skillName("Review PRs — Our Way!"), "review-prs-our-way");
  assert.equal(skillName("Café déjà vu"), "cafe-deja-vu");
  assert.equal(skillName("!!!"), "");
  // While typing, a trailing hyphen stays so the next word can follow.
  assert.equal(typedSkillName("Review "), "review-");
  assert.equal(typedSkillName(" -Ship It"), "ship-it");
  assert.equal(
    skillPreview("\n# Review **every** change\n\nMore"),
    "Review every change",
  );
  assert.equal(skillPreview("---\n- [ ] `tests` pass"), "[ ] tests pass");
  // Other tools' descriptions aren't needed: the owner turns skills on.
  assert.deepEqual(
    parseSkillMarkdown(
      '---\nname: "PDF Tools"\ndescription: >\n  Fill PDF forms\n---\n# PDF\nBody',
    ),
    { name: "pdf-tools", content: "# PDF\nBody" },
  );
  assert.deepEqual(parseSkillMarkdown("Just text"), { content: "Just text" });
  assert.equal(skillFileProblem("references/style.md"), undefined);
  for (const bad of [
    "../x",
    "/etc/passwd",
    "a//b",
    "a/./b",
    "SKILL.md",
    "sp ace",
    "",
  ])
    assert.ok(skillFileProblem(bad), bad);
});

test("the slash trigger finds a query at the caret but leaves paths alone", () => {
  assert.deepEqual(skillTrigger("/rev", 4), { query: "rev", start: 0, end: 4 });
  assert.deepEqual(skillTrigger("fix it /Rev", 11), {
    query: "rev",
    start: 7,
    end: 11,
  });
  assert.deepEqual(skillTrigger("/", 1), { query: "", start: 0, end: 1 });
  // Mid-word, after a second slash, or with the caret inside a word.
  assert.equal(skillTrigger("a/rev", 5), undefined);
  assert.equal(skillTrigger("/repo/x", 7), undefined);
  assert.equal(skillTrigger("/repo/", 6), undefined);
  assert.equal(skillTrigger("/review", 3), undefined);
  assert.equal(skillTrigger("/rev later", 4)?.query, "rev");
  assert.equal(skillTrigger("/rev ", 5), undefined);
  assert.deepEqual(removeTrigger("fix /rev", { start: 4, end: 8 }), {
    text: "fix",
    caret: 3,
  });
  assert.deepEqual(removeTrigger("/rev now", { start: 0, end: 4 }), {
    text: " now",
    caret: 0,
  });
  assert.deepEqual(removeTrigger("a /rev b", { start: 2, end: 6 }), {
    text: "a b",
    caret: 1,
  });
});

test("skills rank by name, then name words, then their first line; empty queries put active and recent first", () => {
  const s = (id: string, name: string, preview = "") =>
    ({
      id,
      name,
      preview,
      version: 1,
      updatedAt: "",
      fileCount: 0,
    }) as SkillSummary;
  const all = [
    s("a", "release-notes", "Write notes when publishing"),
    s("b", "review", "Check the code"),
    s("c", "migrate", "Change the schema before a release"),
  ];
  assert.deepEqual(
    rankSkills(all, "rev").map((x) => x.id),
    ["b"],
  );
  // Both names start with "re"; ties go by name.
  assert.deepEqual(
    rankSkills(all, "re").map((x) => x.id),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    rankSkills(all, "release").map((x) => x.id),
    ["a", "c"],
  );
  assert.deepEqual(
    rankSkills(all, "/notes").map((x) => x.id),
    ["a"],
  );
  assert.deepEqual(
    rankSkills(all, "releasenotes").map((x) => x.id),
    ["a"],
  );
  assert.deepEqual(
    rankSkills(all, "", { active: ["c"], recent: ["b"] }).map((x) => x.id),
    ["c", "b", "a"],
  );
});

test("skill proposals need the format, a name and instructions, and safe file paths", () => {
  const ok = parseSkillProposal(
    JSON.stringify({
      format: skillFormat,
      name: "Write tests",
      content: "Write a failing test first.",
      files: [{ path: "examples/test.ts", content: "test()" }],
    }),
  );
  assert.ok("proposal" in ok);
  assert.equal(ok.proposal.name, "write-tests");
  assert.equal(ok.proposal.files.length, 1);
  assert.ok("error" in parseSkillProposal("{"));
  assert.ok("error" in parseSkillProposal(JSON.stringify({ name: "x" })));
  assert.ok(
    "error" in
      parseSkillProposal(
        JSON.stringify({ format: skillFormat, name: "!!!", content: "z" }),
      ),
  );
  assert.ok(
    "error" in
      parseSkillProposal(
        JSON.stringify({
          format: skillFormat,
          name: "x",
          content: "z",
          files: [{ path: "../escape", content: "" }],
        }),
      ),
  );
});

test("the library keeps versions, unique names and safe files, and the state lists it without instructions", async () => {
  const { request, skill } = setup();
  // Any text becomes a name of lowercase words joined by hyphens.
  const review = await skill("Review PRs");
  assert.equal(review.name, "review-prs");
  assert.equal(review.version, 1);
  assert.equal("description" in review, false);
  assert.equal(
    (
      await request("/api/skills", "POST", {
        name: "review-prs",
        content: "c",
      })
    ).status,
    409,
  );
  for (const bad of [
    { name: "x", content: " " },
    { name: "!!!", content: "c" },
    { name: "x", content: "c", description: "not a field" },
    { name: "x", content: "c", files: [{ path: "../x", content: "" }] },
    {
      name: "x",
      content: "c",
      files: [
        { path: "a.md", content: "" },
        { path: "a.md", content: "" },
      ],
    },
    {
      name: "x",
      content: "c",
      files: [
        { path: "refs", content: "" },
        { path: "refs/a.md", content: "" },
      ],
    },
  ])
    assert.equal(
      (await request("/api/skills", "POST", bad)).status,
      400,
      JSON.stringify(bad),
    );
  const updated = await request(`/api/skills/${review.id}`, "PATCH", {
    content: "Second version",
    files: [{ path: "checklist.md", content: "- [ ] tests" }],
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.version, 2);
  // An unchanged save makes no version.
  const same = await request(`/api/skills/${review.id}`, "PATCH", {
    content: "Second version",
  });
  assert.equal(same.body.version, 2);
  const renamed = await request(`/api/skills/${review.id}`, "PATCH", {
    name: "Review",
  });
  assert.equal(renamed.body.name, "review");
  assert.equal(renamed.body.version, 3);
  const revisions = await request(`/api/skills/${review.id}/revisions`);
  assert.deepEqual(
    revisions.body.map((r: any) => [r.version, r.name, r.content]),
    [
      [3, "review", "Second version"],
      [2, "review-prs", "Second version"],
      [1, "review-prs", "# Review PRs\n\nDo it well."],
    ],
  );
  const state = (await request("/api/state")).body;
  assert.deepEqual(
    state.skills.map((s: any) => [
      s.name,
      s.preview,
      s.version,
      s.fileCount,
      "content" in s,
    ]),
    [["review", "Second version", 3, 1, false]],
  );
  assert.equal((await request("/api/skills/missing")).status, 404);
});

test("sessions start without skills, turn them on any time, refuse unknown skills, and deleting a skill turns it off everywhere", async () => {
  const { request, skill, session, store, domain, project } = setup();
  assert.deepEqual(session.activeSkillIds, []);
  const review = await skill("Review");
  const tests = await skill("Tests");
  const on = await request(`/api/sessions/${session.id}`, "PATCH", {
    activeSkillIds: [tests.id, review.id],
  });
  assert.equal(on.status, 200);
  assert.deepEqual(on.body.activeSkillIds, [tests.id, review.id]);
  // A running turn doesn't stop the owner from changing skills, only other settings.
  const job = domain.claim();
  assert.equal(job?.session.id, session.id);
  assert.deepEqual(
    job!.skills!.map((k) => k.name),
    ["tests", "review"],
  );
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        activeSkillIds: [review.id],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        title: "Renamed",
        activeSkillIds: [review.id],
      })
    ).status,
    409,
  );
  for (const ids of [["missing"], [review.id, review.id]])
    assert.notEqual(
      (
        await request(`/api/sessions/${session.id}`, "PATCH", {
          activeSkillIds: ids,
        })
      ).status,
      200,
    );
  // Another owner's skill is unknown here.
  store.put("skills", {
    ...review,
    id: "foreign",
    ownerId: "someone-else",
    name: "foreign",
  });
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        activeSkillIds: ["foreign"],
      })
    ).status,
    404,
  );
  // A new session can start with skills on.
  const started = await request("/api/sessions", "POST", {
    projectId: project.id,
    prompt: "Ship it",
    requestId: "with-skills",
    activeSkillIds: [review.id],
  });
  assert.equal(started.status, 201);
  assert.deepEqual(started.body.activeSkillIds, [review.id]);
  // Deleting removes the skill and its versions and turns it off everywhere.
  assert.equal(
    (await request(`/api/skills/${review.id}`, "DELETE")).status,
    200,
  );
  assert.deepEqual(store.require("sessions", session.id).activeSkillIds, []);
  assert.deepEqual(
    store.require("sessions", started.body.id).activeSkillIds,
    [],
  );
  assert.equal(store.get("skills", review.id), undefined);
  assert.deepEqual(store.all("skillRevisions", { skillId: review.id }), []);
  assert.equal((await request(`/api/skills/${review.id}`)).status, 404);
  assert.equal(
    (await request(`/api/skills/${review.id}`, "DELETE")).status,
    404,
  );
  assert.equal(
    (
      await request(`/api/sessions/${session.id}`, "PATCH", {
        activeSkillIds: [review.id],
      })
    ).status,
    404,
  );
  // The name is free again.
  assert.equal(
    (await request("/api/skills", "POST", { name: "review", content: "x" }))
      .status,
    201,
  );
  const asked = await request("/api/workspace/ask", "POST", {
    content: "What changed?",
    requestId: "ask-with-skills",
    activeSkillIds: [tests.id],
  });
  assert.equal(asked.status, 201);
  assert.deepEqual(
    store.require("sessions", asked.body.sessionId).activeSkillIds,
    [tests.id],
  );
});

test("turns get their active skills' instructions in context and supporting files on disk; reviews get none", async () => {
  const { domain, skill, session, request } = setup();
  const review = await skill("Review", {
    files: [{ path: "refs/checklist.md", content: "- tests" }],
  });
  await request(`/api/sessions/${session.id}`, "PATCH", {
    activeSkillIds: [review.id],
  });
  const job = domain.claim()!;
  const context = contextFor(job, {}, {});
  assert.deepEqual(context.skills, [
    {
      id: review.id,
      name: "review",
      version: 1,
      instructions: "# Review\n\nDo it well.",
      files: ["/context/skills/review/refs/checklist.md"],
    },
  ]);
  assert.deepEqual(skillFiles(job), [
    { path: "skills/review/refs/checklist.md", content: "- tests" },
  ]);
  // The owner turned them on, so the agent follows every one.
  const prompt = promptFor(job);
  assert.match(prompt, /Follow all of them throughout this turn/);
  assert.match(prompt, /application\/vnd\.workbench\.skill\+json/);
  // Without skills, a fresh turn says nothing about them; a resumed one says none are on.
  const none = { ...job, skills: [] };
  assert.doesNotMatch(promptFor(none), /turned on skills|No skills are on/);
  assert.match(
    promptFor({ ...none, continuation: { nativeId: "native" } }),
    /No skills are on in this session now/,
  );
  // An independent review judges the revision without skills.
  const reviewJob = {
    ...job,
    execution: { ...job.execution, kind: "review" as const },
  };
  assert.equal(contextFor(reviewJob, {}, {}).skills, undefined);
  assert.doesNotMatch(promptFor(reviewJob), /skill/i);
});

test("Workspace manages skills and turns them on through owner actions it can undo", async () => {
  const { workspaceTurn, request, session, store } = setup();
  const act = workspaceTurn("Make a release skill");
  const created = await act("create_skill", {
    name: "Release steps",
    content: "Tag, then publish.",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.name, "release-steps");
  const id = created.body.skillId;
  const listed = await act("skills");
  assert.deepEqual(
    listed.body.map((s: any) => s.name),
    ["release-steps"],
  );
  assert.equal(
    (await act("skill", { skillId: id })).body.content,
    "Tag, then publish.",
  );
  const updated = await act("update_skill", {
    skillId: id,
    content: "Tag, test, publish.",
  });
  assert.equal(updated.status, 200);
  const turnedOn = await act("update_session", {
    sessionId: session.id,
    activeSkillIds: [id],
  });
  assert.equal(turnedOn.status, 200);
  assert.deepEqual(store.require("sessions", session.id).activeSkillIds, [id]);
  // Undoing the update restores the earlier instructions as a new version.
  const undone = await request(
    `/api/actions/${updated.body.actionId}/undo`,
    "POST",
  );
  assert.equal(undone.status, 200, JSON.stringify(undone.body));
  const k = store.require("skills", id);
  assert.equal(k.content, "Tag, then publish.");
  assert.equal(k.version, 3);
  // Deleting can be undone: the skill comes back with its instructions and
  // files, turned off and without its history.
  const deleted = await act("delete_skill", { skillId: id });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal(deleted.body.undoable, true);
  assert.equal(store.get("skills", id), undefined);
  assert.deepEqual(store.require("sessions", session.id).activeSkillIds, []);
  assert.equal(
    (await request(`/api/actions/${deleted.body.actionId}/undo`, "POST"))
      .status,
    200,
  );
  const restored = store
    .all("skills", { ownerId: owner })
    .find((x) => x.name === "release-steps")!;
  assert.equal(restored.content, "Tag, then publish.");
  assert.equal(restored.version, 1);
  assert.deepEqual(store.require("sessions", session.id).activeSkillIds, []);
  // Undoing the creation deletes the skill; once it's gone, that undo fails.
  const another = await act("create_skill", { name: "scratch", content: "x" });
  assert.equal(
    (await request(`/api/actions/${another.body.actionId}/undo`, "POST"))
      .status,
    200,
  );
  assert.equal(store.get("skills", another.body.skillId), undefined);
  // Once the owner has edited it, undoing the creation is refused: it would
  // delete their changes along with the skill.
  const kept = await act("create_skill", { name: "kept", content: "first" });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(
    (
      await request(`/api/skills/${kept.body.skillId}`, "PATCH", {
        content: "edited by the owner",
      })
    ).status,
    200,
  );
  const refused = await request(
    `/api/actions/${kept.body.actionId}/undo`,
    "POST",
  );
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /the skill changed since this action/);
  const still = store.require("skills", kept.body.skillId);
  assert.equal(still.content, "edited by the owner");
  assert.equal(still.version, 2);
  assert.equal(
    store.all("skillRevisions", { skillId: kept.body.skillId }).length,
    2,
  );
  assert.equal(
    (await request(`/api/actions/${created.body.actionId}/undo`, "POST"))
      .status,
    404,
  );
});

test("skill proposals from any session can be marked applied", async () => {
  const { request, store, session } = setup();
  const a = store.put("artifacts", {
    id: "proposal",
    artifactId: "proposal",
    createdAt: "2026-10-31T00:00:00.000Z",
    updatedAt: "2026-10-31T00:00:00.000Z",
    projectId: session.projectId,
    sessionId: session.id,
    kind: "document",
    name: "Skill",
    mime: "application/vnd.workbench.skill+json",
    content: JSON.stringify({ format: skillFormat, name: "x", content: "z" }),
    version: 1,
  } as any);
  const r = await request(`/api/artifacts/${a.id}/applied`, "POST");
  assert.equal(r.status, 200);
  assert.ok(r.body.appliedAt);
});

test("the migration gives existing sessions an empty skill list", () => {
  const store = new Store();
  migrate(store, undefined, migrations.slice(0, 7));
  store.put("sessions", {
    id: "old",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastInteractionAt: "2026-01-01T00:00:00.000Z",
    ownerId: owner,
    projectId: "p",
    title: "Old",
    status: "idle",
    model: model("codex"),
    readOnly: false,
    writer: null,
    panelRevision: 0,
    contextDocumentIds: [],
  });
  migrate(store);
  assert.deepEqual(store.require("sessions", "old").activeSkillIds, []);
});
