import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity, observePasses } from "../server/store.ts";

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
