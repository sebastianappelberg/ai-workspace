import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createAutomations } from "../server/automations.ts";
import { createSnippets } from "../server/snippets.ts";
import {
  fillSnippets,
  matchSnippets,
  renameSnippet,
  typedSnippet,
  usesSnippet,
} from "../shared/snippets.ts";
import { configured, model } from "./fixtures.ts";

const owner = "owner";
function fixture() {
  const store = new Store();
  const domain = new Domain(store);
  configured(store);
  const snippets = createSnippets(store);
  const automations = createAutomations(store, domain);
  const project = domain.createProject(owner, "Shop");
  return { store, domain, snippets, automations, project };
}

test("filling in replaces known names in one pass and leaves the rest as written", () => {
  const snippets = [
    {
      name: "Weekly maintenance",
      text: "Update dependencies and run $& the tests.",
    },
    { name: "Tone", text: "Be brief. {{Weekly maintenance}}" },
  ];
  assert.equal(
    fillSnippets("Start. {{weekly maintenance}} Then {{ Tone }}", snippets),
    // Names match without case or outer spaces; $ patterns stay literal; the
    // text a snippet brings is never read again, so they don't nest.
    "Start. Update dependencies and run $& the tests. Then Be brief. {{Weekly maintenance}}",
  );
  assert.equal(
    fillSnippets("{{Tone}}{{Tone}}", snippets),
    "Be brief. {{Weekly maintenance}}Be brief. {{Weekly maintenance}}",
  );
  // Template code and unknown names are left alone.
  assert.equal(
    fillSnippets("<p>{{ title }}</p> {{Missing}}", snippets),
    "<p>{{ title }}</p> {{Missing}}",
  );
  assert.equal(fillSnippets("{{Tone}}", []), "{{Tone}}");
  assert.ok(usesSnippet("Use {{ tone }} here", "Tone"));
  assert.ok(!usesSnippet("Use {Tone} here", "Tone"));
  assert.equal(
    renameSnippet("{{tone}} and {{Other}}", "Tone", "Voice"),
    "{{Voice}} and {{Other}}",
  );
});

test("completion finds the reference being typed and offers matching names", () => {
  assert.deepEqual(typedSnippet("Do {{wee", 8), { start: 3, query: "wee" });
  assert.deepEqual(typedSnippet("{{", 2), { start: 0, query: "" });
  // A closed reference, a line break or a lone brace ends it.
  assert.equal(typedSnippet("{{Tone}} more", 13), undefined);
  assert.equal(typedSnippet("{{Tone\nmore", 11), undefined);
  assert.equal(typedSnippet("{ Tone", 6), undefined);
  const names = [
    { name: "Tone" },
    { name: "Weekly maintenance" },
    { name: "Stone" },
  ];
  assert.deepEqual(
    matchSnippets(names, "ton").map((s) => s.name),
    ["Tone", "Stone"],
  );
  assert.equal(matchSnippets(names, "").length, 3);
});

test("a message keeps the text it was sent with, and each turn gets project instructions as they are now", () => {
  const { store, domain, snippets, project } = fixture();
  const tone = snippets.create(owner, {
    name: "Tone",
    text: "Answer in one paragraph.",
  });
  store.put("projects", {
    ...store.require("projects", project.id),
    instructions: "House rules: {{Tone}}",
  });
  const s = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Explain the cart. {{tone}}",
    requestId: "first",
  });
  const first = store.all("messages", { sessionId: s.id })[0];
  assert.equal(first.content, "Explain the cart. Answer in one paragraph.");
  const job = domain.claim()!;
  assert.equal(
    job.project.instructions,
    "House rules: Answer in one paragraph.",
  );
  // The stored project keeps the reference; the job got it filled in.
  assert.equal(
    store.require("projects", project.id).instructions,
    "House rules: {{Tone}}",
  );
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  snippets.update(owner, tone.id, { text: "Answer in a list." });
  assert.equal(
    store.require("messages", first.id).content,
    "Explain the cart. Answer in one paragraph.",
  );
  domain.message(s.id, owner, {
    content: "And the checkout?",
    attachments: [],
    requestId: "second",
  });
  assert.equal(
    domain.claim()!.project.instructions,
    "House rules: Answer in a list.",
  );
});

test("an automation's run starts with its snippets as they are when it runs", () => {
  const { store, snippets, automations, project } = fixture();
  const upkeep = snippets.create(owner, {
    name: "Upkeep",
    text: "Update dependencies and fix what breaks.",
  });
  const a = automations.create(owner, {
    projectId: project.id,
    name: "Weekly upkeep",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 6 * * 1", tz: "UTC" },
    action: {
      prompt: "{{Upkeep}} Then report.",
      mode: "build",
      model: model(),
    },
    grant: "build",
  });
  // The automation keeps the reference, so editing the snippet reaches it.
  snippets.update(owner, upkeep.id, { text: "Run the upgrade script." });
  assert.equal(
    store.require("automations", a.id).action.prompt,
    "{{Upkeep}} Then report.",
  );
  const run = automations.runNow(owner, a.id, "now");
  const sent = store.all("messages", { sessionId: run.sessionId! })[0].content;
  assert.match(sent, /Run the upgrade script\. Then report\.$/);
  assert.doesNotMatch(sent, /\{\{/);
});

test("renaming a snippet rewrites every place that uses it, and one in use can't be deleted", () => {
  const { store, snippets, automations, project } = fixture();
  const upkeep = snippets.create(owner, { name: "Upkeep", text: "Upgrade." });
  store.put("projects", {
    ...store.require("projects", project.id),
    instructions: "Always: {{upkeep}}. Never: {{Other}}.",
  });
  const a = automations.create(owner, {
    projectId: project.id,
    name: "Weekly upkeep",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 6 * * 1", tz: "UTC" },
    action: { prompt: "{{Upkeep}}", mode: "build" },
    grant: "build",
  });
  assert.deepEqual(snippets.list(owner)[0].usedIn, {
    projects: [{ id: project.id, name: "Shop" }],
    automations: [{ id: a.id, name: "Weekly upkeep", projectId: project.id }],
  });
  assert.throws(
    () => snippets.remove(owner, upkeep.id),
    /“Upkeep” is used in the instructions of Shop, automation “Weekly upkeep”/,
  );
  snippets.update(owner, upkeep.id, { name: "Maintenance" });
  assert.equal(
    store.require("projects", project.id).instructions,
    "Always: {{Maintenance}}. Never: {{Other}}.",
  );
  assert.equal(
    store.require("automations", a.id).action.prompt,
    "{{Maintenance}}",
  );
  store.put("projects", {
    ...store.require("projects", project.id),
    instructions: "",
  });
  automations.update(owner, a.id, { action: { prompt: "Upgrade." } });
  assert.deepEqual(snippets.remove(owner, upkeep.id), {
    id: upkeep.id,
    deleted: true,
  });
  assert.equal(store.all("snippets").length, 0);
});

test("snippet names are unique, hold no braces, and a snippet holds no other", () => {
  const { snippets } = fixture();
  snippets.create(owner, { name: "Tone", text: "Be brief." });
  assert.throws(
    () => snippets.create(owner, { name: " tone ", text: "Other" }),
    /already a snippet named/,
  );
  assert.throws(
    () => snippets.create(owner, { name: "a{b", text: "x" }),
    /braces/,
  );
  assert.throws(
    () => snippets.create(owner, { name: "Rules", text: "Follow {{Tone}}" }),
    /can't contain other snippets/,
  );
  assert.throws(
    () => snippets.create(owner, { name: "Self", text: "{{Self}}" }),
    /can't contain other snippets/,
  );
  // Other owners' snippets are theirs alone.
  assert.equal(snippets.list("someone-else").length, 0);
  assert.throws(
    () => snippets.get("someone-else", snippets.list(owner)[0].id),
    /not found/,
  );
});

test("text must still fit its field once snippets are filled in", () => {
  const { store, domain, snippets, automations, project } = fixture();
  const long = snippets.create(owner, {
    name: "Long",
    text: "x".repeat(15_000),
  });
  const a = automations.create(owner, {
    projectId: project.id,
    name: "Uses it",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 6 * * 1", tz: "UTC" },
    action: { prompt: "Do: {{Long}}", mode: "build" },
    grant: "build",
  });
  assert.throws(
    () =>
      automations.update(owner, a.id, {
        action: { prompt: "{{Long}}{{Long}}" },
      }),
    /instructions would be 30,000 characters with snippets filled in; the most is 20,000/,
  );
  // A snippet change that would push a place using it over is refused whole.
  assert.throws(
    () =>
      snippets.update(owner, long.id, {
        text: "y".repeat(20_000),
        name: "Longer",
      }),
    /The instructions of automation “Uses it” would be 20,004 characters/,
  );
  assert.equal(store.require("snippets", long.id).name, "Long");
  assert.equal(
    store.require("automations", a.id).action.prompt,
    "Do: {{Long}}",
  );
  const s = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Short",
    requestId: "s",
  });
  assert.throws(
    () =>
      domain.message(s.id, owner, {
        content: "{{Long}}".repeat(7),
        attachments: [],
        requestId: "too-long",
      }),
    /This message would be 105,000 characters/,
  );
});
