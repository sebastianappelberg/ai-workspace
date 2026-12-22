import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity, observePasses } from "../server/store.ts";
import type { Tables } from "../shared/types.ts";

const meta = (id: string, value: string) => ({ ...entity(id), value });

test("observers see records other observers wrote, each change once, before the commit", () => {
  const store = new Store();
  const seen: string[] = [];
  store.observe("meta", (before, after) => {
    seen.push(`${after.id}:${before?.value ?? "-"}>${after.value}`);
    // A record an observer writes is observed in the next pass.
    if (after.id === "a") store.put("meta", meta("b", after.value));
    if (after.id === "b" && after.value === "1")
      store.put("meta", meta("b", "2"));
  });
  store.put("meta", meta("a", "1"));
  assert.deepEqual(seen, ["a:->1", "b:->1", "b:1>2"]);
  assert.equal(store.get("meta", "b")?.value, "2");
});

test("a throwing observer rolls back only its own writes", () => {
  const store = new Store();
  const logged: string[] = [];
  const error = console.error;
  console.error = (m: string) => logged.push(m);
  try {
    store.observe("meta", (_before, after) => {
      if (after.id !== "a") return;
      store.put("meta", meta("half-done", "x"));
      throw new Error("observer broke");
    });
    store.observe("meta", (_before, after) => {
      if (after.id === "a") store.put("meta", meta("other", "kept"));
    });
    store.put("meta", meta("a", "1"));
  } finally {
    console.error = error;
  }
  assert.equal(store.get("meta", "a")?.value, "1");
  assert.equal(store.get("meta", "half-done"), undefined);
  assert.equal(store.get("meta", "other")?.value, "kept");
  assert.ok(logged.some((m) => m.includes("observer broke")));
});

test("observers that keep changing each other stop after the pass limit without failing the change", () => {
  const store = new Store();
  const logged: string[] = [];
  const error = console.error;
  console.error = (m: string) => logged.push(m);
  let calls = 0;
  try {
    store.observe("meta", (_before, after) => {
      calls++;
      store.put("meta", meta("loop", String(Number(after.value) + 1)));
    });
    store.put("meta", meta("loop", "0"));
  } finally {
    console.error = error;
  }
  assert.equal(calls, observePasses);
  assert.equal(store.get("meta", "loop")?.value, String(observePasses));
  assert.ok(logged.some((m) => m.includes("meta") && m.includes("passes")));
});

test("a savepoint keeps the transaction open after a failure", () => {
  const store = new Store();
  store.transaction(() => {
    store.put("meta", meta("kept", "1"));
    assert.throws(() =>
      store.savepoint(() => {
        store.put("meta", meta("dropped", "1"));
        throw new Error("no");
      }),
    );
    store.put("meta", meta("after", "1"));
  });
  assert.ok(store.get("meta", "kept"));
  assert.ok(store.get("meta", "after"));
  assert.equal(store.get("meta", "dropped"), undefined);
});

/** The query plan of the SQL each read really prepares, and what it returned. */
function planned<T>(store: Store, read: () => T) {
  const prepare = store.db.prepare.bind(store.db);
  let plan = "";
  store.db.prepare = ((sql: string) => {
    plan += prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...sql.match(/\?/g)!.map(() => 1))
      .map((r) => String(r.detail))
      .join(" | ");
    return prepare(sql);
  }) as typeof store.db.prepare;
  try {
    return { result: read(), plan };
  } finally {
    store.db.prepare = prepare;
  }
}
const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
/** Stores minimal records in the given order, whatever their creation times. */
function seed(store: Store, kind: keyof Tables, records: object[]) {
  for (const r of records) store.put(kind, r as Tables[typeof kind]);
}
const ids = (records: { id: string }[]) => records.map((r) => r.id);

test("lookups by automation use its index beyond kind and keep their order", () => {
  const store = new Store();
  const run = (
    id: string,
    automationId: string,
    status: string,
    n: number,
  ) => ({
    id,
    automationId,
    status,
    createdAt: day(n),
    signal: { dedupeKey: `key-${n}` },
  });
  // Creation times run against insertion order, which decides the results'.
  seed(store, "runs", [
    run("r1", "a", "started", 5),
    run("r2", "b", "started", 4),
    run("r3", "a", "skipped", 3),
    run("r4", "a", "pending", 2),
    run("r5", "a", "succeeded", 1),
  ]);
  const byAutomation = /INDEX automation_runs \(kind=\? AND <expr>=\?/;
  const byStatus =
    /INDEX automation_runs \(kind=\? AND <expr>=\? AND <expr>=\?/;
  const active = planned(store, () =>
    store.all("runs", { automationId: "a", status: ["pending", "started"] }),
  );
  assert.deepEqual(ids(active.result), ["r1", "r4"]);
  assert.match(active.plan, byStatus);
  const today = planned(store, () =>
    store.all("runs", {
      automationId: "a",
      status: ["pending", "started", "succeeded"],
      createdSince: day(2),
    }),
  );
  assert.deepEqual(ids(today.result), ["r1", "r4"]);
  assert.match(
    today.plan,
    /INDEX automation_runs \(kind=\? AND <expr>=\? AND <expr>=\? AND <expr>>\?\)/,
  );
  const signalled = planned(store, () =>
    store.all("runs", {
      automationId: "a",
      where: { "signal.dedupeKey": "key-3" },
      newest: true,
    }),
  );
  assert.deepEqual(ids(signalled.result), ["r3"]);
  assert.match(signalled.plan, byAutomation);
  const newest = planned(store, () =>
    store.list("runs", { automationId: "a", newest: true, limit: 2 }),
  );
  assert.deepEqual(ids(newest.result), ["r5", "r4"]);
  assert.match(newest.plan, byAutomation);
  const newestStarted = planned(store, () =>
    store.list("runs", {
      automationId: "a",
      status: ["started"],
      newest: true,
      limit: 1,
    }),
  );
  assert.deepEqual(ids(newestStarted.result), ["r1"]);
  assert.match(newestStarted.plan, byStatus);
});

test("lookups by execution and by delivery use an index beyond kind and keep their order", () => {
  const store = new Store();
  for (const kind of ["actions", "proposals", "artifacts"] as const) {
    seed(store, kind, [
      { id: "1", executionId: "e", createdAt: day(3) },
      { id: "2", executionId: "other", createdAt: day(2) },
      { id: "3", executionId: "e", createdAt: day(1) },
      { id: "4", createdAt: day(1) },
    ]);
    for (const newest of [false, true]) {
      const { result, plan } = planned(store, () =>
        store.list(kind, { executionId: "e", newest, limit: 20 }),
      );
      assert.deepEqual(ids(result), newest ? ["3", "1"] : ["1", "3"]);
      assert.match(plan, /INDEX execution_records \(kind=\? AND <expr>=\?\)/);
    }
  }
  seed(store, "executions", [
    { id: "1", deliveryId: "d", status: "queued", createdAt: day(3) },
    { id: "2", deliveryId: "d", status: "succeeded", createdAt: day(1) },
    { id: "3", status: "queued", createdAt: day(1) },
  ]);
  const last = planned(store, () =>
    store.list("executions", { deliveryId: "d", newest: true, limit: 1 }),
  );
  assert.deepEqual(ids(last.result), ["2"]);
  assert.match(last.plan, /INDEX delivery_steps \(kind=\? AND <expr>=\?\)/);
  const queued = planned(store, () =>
    store.list("executions", { deliveryId: "d", status: "queued", limit: 1 }),
  );
  assert.deepEqual(ids(queued.result), ["1"]);
  assert.match(queued.plan, /INDEX \w+ \(kind=\? AND <expr>=\?\)/);
});

test("lookups by delivery flag read only the flagged records", () => {
  const store = new Store();
  for (const [flag, index] of [
    ["ciWatching", "delivery_ci"],
    ["descriptionUpdateRequested", "delivery_descriptions"],
  ]) {
    seed(store, "deliveries", [
      { id: `${flag}-2`, [flag]: true },
      { id: `${flag}-off`, [flag]: false },
      { id: `${flag}-1`, [flag]: true },
      { id: `${flag}-unset` },
    ]);
    const { result, plan } = planned(store, () =>
      store.all("deliveries", { flag }),
    );
    assert.deepEqual(ids(result), [`${flag}-2`, `${flag}-1`]);
    // A partial index: holding only flagged records is what narrows it.
    assert.match(plan, new RegExp(`INDEX ${index} `));
    store.put("deliveries", { ...result[0], [flag]: false });
    assert.deepEqual(ids(store.all("deliveries", { flag })), [`${flag}-1`]);
  }
});
