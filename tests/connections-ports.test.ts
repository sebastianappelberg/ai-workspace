// The connections module runs on its ports alone: no application domain, no
// project or session records. Storage is a bare store; projects and sessions
// are fakes. This is what extracting it relies on.
import test from "node:test";
import assert from "node:assert/strict";
import { owner, setup } from "./connections-fixture.ts";

test("the module checks a project only through its projects port", () => {
  const t = setup();
  const { operations } = t.connections;
  assert.throws(
    () =>
      operations.addProbe("someone-else", "garden", {
        url: "https://a.example/",
      }),
    /Project not found/,
  );
  t.known.set("ws", { ...t.garden, id: "ws", workspace: true });
  assert.throws(
    () => operations.addProbe(owner, "ws", { url: "https://a.example/" }),
    /no production/,
  );
  const probe = operations.addProbe(owner, "garden", {
    url: "https://garden.example/healthz",
  });
  assert.equal(operations.overview(owner, "garden").resources[0].id, probe.id);
  // Collected while its project is in use, and not once the host says it's
  // archived.
  assert.ok(t.claim().some((w) => w.operation === "probe"));
  t.known.set("garden", { ...t.garden, archived: true });
  t.store.put("resources", {
    ...t.store.get("resources", probe.id)!,
    nextDueAt: new Date(0).toISOString(),
    leaseToken: undefined,
    leaseExpiresAt: undefined,
  });
  assert.deepEqual(
    t.claim().filter((w) => w.operation === "probe"),
    [],
  );
});

test("make operable starts its session through the sessions port", () => {
  const t = setup();
  const { operations } = t.connections;
  const made = operations.makeOperable(owner, "garden", {
    baseUrl: "https://garden.example/ops/",
    requestId: "operable-1",
  });
  assert.equal(t.started.length, 0, "It waits for the runner's key");
  const key = t.claim().find((w) => w.operation === "key");
  assert.ok(key);
  operations.report(made.id, {
    kind: "key",
    leaseToken: key.leaseToken,
    publicKey: "A".repeat(43),
    keyId: "kid-1",
  });
  assert.equal(t.started.length, 1);
  assert.equal(t.started[0].projectId, "garden");
  assert.match(t.started[0].prompt, /Garden/);
  assert.equal(t.store.get("resources", made.id)?.sessionId, "session-1");
});
