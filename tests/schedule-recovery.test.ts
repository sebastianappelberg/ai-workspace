// The server's recovery tick fires Workspace schedules: wired as
// server/index.ts wires it, on the application's own Domain.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { startLeaseRecovery } from "../server/recovery.ts";
import { ensureWorkspace } from "../server/workspace-project.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import { closeAfterTest, config, configured } from "./fixtures.ts";

const owner = "local-owner";
const created = Date.parse("2026-11-18T17:21:51.518Z");
const slot = "2026-11-19T06:00:00.000Z";

/** "Stockholm philosophy daily review", as the owner's proposal created it. */
async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: created });
  const store = closeAfterTest(t, new Store());
  const app = createApp(store, config, { call: async () => ({}) });
  configured(store);
  const workspace = ensureWorkspace(store, owner);
  const response = await app.request(`${config.origin}/api/automations`, {
    method: "POST",
    headers: {
      origin: config.origin,
      "content-type": "application/json",
      cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`,
    },
    body: JSON.stringify({
      projectId: workspace.id,
      name: "Stockholm philosophy daily review",
      trigger: { kind: "schedule.fired" },
      schedule: { cron: "0 7 * * *", tz: "Europe/Stockholm" },
      action: {
        prompt: "Review today's philosophy events in Stockholm",
        model: { harness: "claude", model: "haiku", effort: "high" },
      },
      grant: "read",
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const { id } = (await response.json()) as { id: string };
  const automation = store.require("automations", id);
  assert.equal(automation.schedule?.lastSlot, new Date(created).toISOString());
  const runs = () => store.all("runs", { automationId: id });
  return { store, app, id, runs };
}

test("the server's recovery fires a Workspace schedule's first slot once", async (t) => {
  const { store, app, id, runs } = await fixture(t);
  t.mock.timers.setTime(Date.parse(slot) + 3000);
  const stop = startLeaseRecovery(app.domain);
  t.after(stop);
  assert.equal(store.require("automations", id).schedule?.lastSlot, slot);
  const [run] = runs();
  assert.equal(run?.status, "started", run?.reason);
  assert.equal(run.signal.dedupeKey, `${id}:${slot}`);
  assert.ok(run.sessionId);
  // Later ticks the same morning fire nothing more.
  t.mock.timers.tick(60_000);
  assert.equal(runs().length, 1);
});

test("recovery on a Domain without the schedule tick says so instead of nothing", async (t) => {
  const { store, runs } = await fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  t.mock.timers.setTime(Date.parse(slot) + 3000);
  // What server/index.ts did: recovery on a second Domain of its own.
  const stop = startLeaseRecovery(new Domain(store));
  t.after(stop);
  t.mock.timers.tick(15_000);
  assert.equal(runs().length, 0);
  const said = errors.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(
    said.filter((m) => /no schedule tick is installed/.test(m)).length,
    1,
    said.join("\n"),
  );
});

test("the server starts recovery on the application's own Domain", () => {
  const index = readFileSync(
    new URL("../server/index.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(index, /new Domain\(/);
  assert.match(index, /\{ domain \} = app/);
  assert.match(index, /startLeaseRecovery\(domain\)/);
});

test("a slot that can't fire leaves one skipped run with its reason and keeps the others firing", async (t) => {
  const { store, app, id, runs } = await fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  const broken = store.put("automations", {
    ...store.require("automations", id),
    id: "broken-schedule",
    name: "Broken",
    schedule: {
      cron: "0 7 * * *",
      tz: "Nowhere/Invalid",
      lastSlot: new Date(created).toISOString(),
    },
  });
  t.mock.timers.setTime(Date.parse(slot) + 3000);
  const stop = startLeaseRecovery(app.domain);
  t.after(stop);
  t.mock.timers.tick(15_000);
  assert.equal(runs()[0]?.status, "started");
  const skipped = store.all("runs", { automationId: broken.id });
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].status, "skipped");
  assert.match(skipped[0].reason!, /schedule can't be read/);
  assert.equal(
    errors.mock.calls.filter((c) => /Broken/.test(String(c.arguments[0])))
      .length,
    1,
  );
});
