// Access grants in the connections module: a grant names only what exists
// and becomes active once the runner verifies its signature; narrowing and
// revoking need no passkey and reach the runner by a job; and a proposed
// write is approved on its own only for work a grant names, while that work
// may still write on its own (the `connection_write` rows).
import test from "node:test";
import assert from "node:assert/strict";
import { owner, setup } from "./connections-fixture.ts";
import { putResource } from "./resource-fixture.ts";
import type { AccessScope } from "../contract/access.ts";
import type { Job, JobOf } from "../contract/runner-protocol.ts";
import type { OperationSpec } from "../contract/operations.ts";

const assertion = {
  credentialId: "cred",
  clientDataJSON: "data",
  authenticatorData: "auth",
  signature: "sig",
};
const later = (days: number) =>
  new Date(Date.now() + days * 24 * 3600_000).toISOString();
const write = (id: string, more: Partial<OperationSpec> = {}): OperationSpec =>
  ({
    id,
    title: id,
    kind: "write",
    reversible: true,
    destructive: false,
    fields: [{ name: "value", kind: "string", required: true }],
    ...more,
  }) as OperationSpec;

function world() {
  const f = setup();
  const base = "https://garden.example/ops";
  const app = putResource(f.store, {
    ownerId: owner,
    projectId: "garden",
    name: "Garden app",
    adapter: "ops-app",
    baseUrl: base,
    capabilities: ["health", "operations"],
    status: "connected",
    checks: {},
  } as any);
  const catalogue = (operations: OperationSpec[]) =>
    f.data.catalogues.replace(app.id, { operations }, new Date().toISOString());
  catalogue([
    write("greet"),
    write("wipe", { destructive: true, reversible: false }),
    write("mint", { secretOutputs: ["token"] }),
    write("mail", { external: true }),
  ]);
  f.automations.set("nightly", {
    id: "nightly",
    name: "Nightly",
    projectId: "garden",
    enabled: true,
    grant: "build",
  });
  f.automations.set("weekly", {
    id: "weekly",
    name: "Weekly",
    projectId: "garden",
    enabled: true,
    grant: "build",
  });
  const { access, batches, jobs } = f.connections;
  const scope = (s: Partial<AccessScope> = {}): AccessScope => ({
    resources: [{ id: app.id, address: base }],
    reads: "*",
    writes: ["greet", "wipe"],
    autoApprove: ["greet"],
    to: { projects: ["garden"], automations: ["nightly"] },
    ...s,
  });
  const sign = (s = scope(), extra: { replaces?: string } = {}) =>
    access.grant(owner, app.connectionId, {
      id: crypto.randomUUID(),
      scope: s,
      expiresAt: later(90),
      assertion,
      ...extra,
    });
  // Jobs claimed and not yet taken, as a runner holds them.
  const held: Job[] = [];
  const take = (id: string) => {
    held.push(...f.claim());
    const found = held.filter((j) => j.id === id);
    for (const j of found) held.splice(held.indexOf(j), 1);
    return found;
  };
  const jobsFor = (id: string) => take(`access:${id}`);
  /** What the runner does: verify, then say so. */
  const runner = (id: string, ok = true) => {
    const [job] = jobsFor(id);
    assert.ok(job, `A job for access ${id}`);
    jobs.report(job.id, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output: ok
        ? { ok: true }
        : { ok: false, error: "The passkey's signature doesn't verify" },
    });
    return job as JobOf<"grant" | "narrow">;
  };
  const active = (s = scope()) => {
    const g = sign(s);
    runner(g.id);
    return access.get(owner, g.id);
  };
  const propose = (
    items: { operation: string; input?: Record<string, unknown> }[],
    auto?: { projectId: string; automationId?: string },
  ) =>
    batches.proposeOperations(
      owner,
      "garden",
      {
        requestId: crypto.randomUUID(),
        items: items.map((i) => ({
          operation: i.operation,
          input: i.input ?? { value: "hello" },
          reason: "Asked for",
        })),
      },
      { kind: "automation", automationId: auto?.automationId ?? "x" },
      auto,
    );
  const batchJob = (id: string) =>
    take(`batch:${id}`)[0] as JobOf<"apply"> | undefined;
  return {
    ...f,
    app,
    base,
    catalogue,
    access,
    scope,
    sign,
    runner,
    active,
    propose,
    batchJob,
    jobsFor,
  };
}

test("access names only what exists, and is active only once the runner verified its signature", () => {
  const w = world();
  const refused: [string, Partial<AccessScope>, RegExp][] = [
    [
      "a destructive write on its own",
      { autoApprove: ["greet", "wipe"] },
      /Destructive/,
    ],
    [
      "a write that gives secrets on its own",
      { writes: ["mint"], autoApprove: ["mint"] },
      /secrets/,
    ],
    [
      "a write that acts outside the app on its own",
      { writes: ["mail"], autoApprove: ["mail"] },
      /outside the app/,
    ],
    [
      "on its own but not a write",
      { writes: [], autoApprove: ["greet"] },
      /one of the writes/,
    ],
    [
      "a resource of another connection",
      { resources: [{ id: "elsewhere" }] },
      /no resource/,
    ],
    [
      "a resource at an old address",
      { resources: [{ id: w.app.id, address: "https://old.example" }] },
      /address changed/,
    ],
    [
      "an automation that doesn't exist",
      { to: { projects: [], automations: ["ghost"] } },
      /Automation not found/,
    ],
    [
      "no one",
      { to: { projects: [], automations: [] } },
      /projects or automations/,
    ],
  ];
  for (const [what, s, why] of refused)
    assert.throws(() => w.sign(w.scope(s)), why, what);
  assert.throws(
    () =>
      w.access.grant(owner, w.app.connectionId, {
        id: crypto.randomUUID(),
        scope: w.scope(),
        expiresAt: later(400),
        assertion,
      }),
    /a year at most/,
  );

  const g = w.sign();
  assert.equal(g.status, "verifying");
  // The runner gets exactly what was signed, bound to the connection's key.
  const job = w.runner(g.id);
  assert.equal(job.adapter, "passkeys");
  assert.equal(job.operation, "grant");
  assert.equal(job.input.grant?.credential, "garden");
  assert.deepEqual(job.input.grant?.scope, w.scope());
  assert.equal(w.access.get(owner, g.id).status, "active");
  assert.equal(w.jobsFor(g.id).length, 0, "Nothing more to tell the runner");
  // One whose signature the runner refused never covers anything.
  const bad = w.sign();
  w.runner(bad.id, false);
  assert.equal(w.access.get(owner, bad.id).status, "refused");
  assert.match(w.access.get(owner, bad.id).error ?? "", /doesn't verify/);
  // The same grant sent again, after a lost reply, is the same grant.
  const again = w.access.grant(owner, w.app.connectionId, {
    id: g.id,
    scope: w.scope(),
    expiresAt: g.expiresAt,
    assertion,
  });
  assert.equal(again.status, "active");
  assert.equal(w.access.list(owner).length, 2);
});

test("narrowing and revoking need no passkey, can't widen, and reach the runner", () => {
  const w = world();
  const g = w.active();
  assert.throws(
    () =>
      w.access.narrow(owner, g.id, {
        scope: w.scope({ autoApprove: ["greet", "wipe"] }),
      }),
    /needs your passkey/,
  );
  const narrowed = w.access.narrow(owner, g.id, {
    scope: w.scope({ autoApprove: [], writes: ["greet"] }),
  });
  assert.equal(narrowed.syncing, true);
  const told = w.runner(g.id);
  assert.equal(told.operation, "narrow");
  assert.deepEqual(told.input.scope?.writes, ["greet"]);
  assert.equal(w.access.get(owner, g.id).syncing, false);

  // Renewing or widening is a new signature, which ends the old one.
  const wider = w.sign(w.scope({ writes: ["greet", "wipe"] }), {
    replaces: g.id,
  });
  w.runner(wider.id);
  assert.equal(w.access.get(owner, g.id).status, "revoked");
  assert.equal(w.runner(g.id).input.revoked, true);

  // A deleted automation leaves every grant that named it: one with
  // nobody else left ends.
  const only = w.active(
    w.scope({ to: { projects: [], automations: ["nightly"] } }),
  );
  w.access.forgetAutomation(owner, "nightly");
  assert.deepEqual(w.access.get(owner, wider.id).scope.to.automations, []);
  assert.equal(w.access.get(owner, only.id).status, "revoked");
  assert.equal(w.runner(only.id).input.revoked, true);
  assert.deepEqual(w.runner(wider.id).input.scope?.to, {
    projects: ["garden"],
    automations: [],
  });

  // A connection's grants end with it.
  w.access.forgetConnection(owner, w.app.connectionId);
  assert.equal(w.access.get(owner, wider.id).status, "revoked");
  assert.throws(() => w.access.revoke("someone-else", wider.id), /not found/);
});

test("a write runs on its own only for work its access names, and only while that work may", () => {
  const w = world();
  const g = w.active();
  const nightly = { projectId: "garden", automationId: "nightly" };

  // Named, and its operation runs on its own: approved, nothing asked.
  const ran = w.propose([{ operation: "greet" }], nightly);
  assert.equal(ran.status, "approved");
  const job = w.batchJob(ran.id);
  assert.ok(job);
  assert.equal(job.approval?.assertion, undefined, "No passkey");
  assert.deepEqual(job.access?.for, nightly);
  assert.equal(job.access?.id, g.id);
  assert.deepEqual(job.approval?.items, [
    {
      index: 0,
      operation: "greet",
      input: { input: { value: "hello" }, reason: "Asked for" },
    },
  ]);
  // The project's own and the Workspace's turns, which the grant lists.
  assert.equal(
    w.propose([{ operation: "greet" }], { projectId: "garden" }).status,
    "approved",
  );

  // Everything else waits for the owner's passkey, as before access.
  const waits: [string, ReturnType<typeof w.propose>][] = [
    [
      "an automation it doesn't name",
      w.propose([{ operation: "greet" }], {
        projectId: "garden",
        automationId: "weekly",
      }),
    ],
    [
      "work whose authority never writes on its own, such as a report-back turn",
      w.propose([{ operation: "greet" }]),
    ],
    [
      "a write it only lets be proposed",
      w.propose([{ operation: "wipe", input: { value: "x" } }], nightly),
    ],
    [
      "any batch with one such write",
      w.propose([{ operation: "greet" }, { operation: "wipe" }], nightly),
    ],
  ];
  for (const [what, b] of waits) assert.equal(b.status, "proposed", what);
  w.automations.get("nightly")!.enabled = false;
  assert.equal(
    w.propose([{ operation: "greet" }], nightly).status,
    "proposed",
    "an automation turned off",
  );
  w.automations.get("nightly")!.enabled = true;
  w.automations.get("nightly")!.grant = "read";
  assert.equal(
    w.propose([{ operation: "greet" }], nightly).status,
    "proposed",
    "an automation lowered to read",
  );
  w.automations.get("nightly")!.grant = "build";
  // The app now says it's destructive: never on its own, whatever was signed.
  w.catalogue([
    write("greet", { destructive: true }),
    write("wipe", { destructive: true }),
  ]);
  assert.equal(
    w.propose([{ operation: "greet" }], nightly).status,
    "proposed",
    "a write now destructive",
  );
  // Or that it acts outside the app.
  w.catalogue([
    write("greet", { external: true }),
    write("wipe", { destructive: true }),
  ]);
  const outside = w.propose([{ operation: "greet" }], nightly);
  assert.equal(outside.status, "proposed", "a write now external");
  assert.equal(
    w.store.require("approvals", outside.id).items[0].external,
    true,
  );
  w.catalogue([write("greet"), write("wipe", { destructive: true })]);
  // A record that says a write is external stops it at claim, unsent.
  const marked = w.propose([{ operation: "greet" }], nightly);
  assert.equal(marked.status, "approved");
  const record = w.store.require("approvals", marked.id);
  w.store.put("approvals", {
    ...record,
    items: record.items.map((item) => ({ ...item, external: true })),
  });
  assert.equal(w.batchJob(marked.id), undefined);
  assert.match(
    w.store.require("approvals", marked.id).error ?? "",
    /destructive or external/,
  );

  // Approved, then the automation is turned off before the runner takes it:
  // it stops, and nothing is sent.
  const off = w.propose([{ operation: "greet" }], nightly);
  w.automations.get("nightly")!.enabled = false;
  assert.equal(w.batchJob(off.id), undefined);
  assert.equal(w.store.require("approvals", off.id).status, "failed");
  assert.match(w.store.require("approvals", off.id).error ?? "", /turned off/);
  assert.equal(
    w.store.require("approvals", off.id).items[0].status,
    "pending",
    "Not sent",
  );
  w.automations.get("nightly")!.enabled = true;
  // Approved, then the access is revoked before the runner takes it.
  const revoked = w.propose([{ operation: "greet" }], nightly);
  w.access.revoke(owner, g.id);
  assert.equal(w.batchJob(revoked.id), undefined);
  assert.match(w.store.require("approvals", revoked.id).error ?? "", /revoked/);
  // And with it revoked, nothing more runs on its own.
  assert.equal(w.propose([{ operation: "greet" }], nightly).status, "proposed");
});
