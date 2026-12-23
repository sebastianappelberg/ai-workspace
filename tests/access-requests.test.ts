// What finishes access: work asks for it and the owner signs it from the
// inbox; the inbox offers renewing a grant near its expiry; and a read that
// isn't built in runs only under access that covers it, checked by the
// application before a job is made and again when the runner takes it.
import test from "node:test";
import assert from "node:assert/strict";
import { owner, setup } from "./connections-fixture.ts";
import { putResource } from "./resource-fixture.ts";
import { entity } from "../server/store.ts";
import { accessResourcesNone, type AccessScope } from "../contract/access.ts";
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
const op = (id: string, kind: "read" | "write", more = {}): OperationSpec =>
  ({
    id,
    title: id,
    kind,
    destructive: false,
    reversible: true,
    fields: [],
    ...more,
  }) as OperationSpec;

/**
 * A service whose integration builds nothing in, as Drive will be: its
 * resource's reads run only under access.
 */
function world() {
  const f = setup();
  const connection = f.store.put("connections", {
    ...entity("conn-files"),
    ownerId: owner,
    adapter: "files",
    name: "Files",
    status: "connected",
    accounts: [],
    proven: [],
    missing: [],
    credentialVersion: 1,
  });
  const files = putResource(f.store, {
    ownerId: owner,
    projectId: "garden",
    name: "Notes",
    adapter: "files",
    type: "folder",
    connectionId: connection.id,
    baseUrl: "https://files.example/notes",
    capabilities: ["operations"],
    status: "connected",
    checks: {},
  } as any);
  f.data.catalogues.replace(
    files.id,
    {
      operations: [
        op("list", "read"),
        op("rename", "write"),
        op("trash", "write", { destructive: true }),
      ],
    },
    new Date().toISOString(),
  );
  f.automations.set("nightly", {
    id: "nightly",
    name: "Nightly",
    projectId: "garden",
    enabled: true,
    grant: "build",
  });
  const { access, approvals, jobs, reads } = f.connections;
  const held: Job[] = [];
  const take = (prefix: string) => {
    held.push(...f.claim());
    const found = held.filter((j) => j.id.startsWith(prefix));
    for (const j of found) held.splice(held.indexOf(j), 1);
    return found;
  };
  /** Signs a grant and has the runner verify it, as the browser and runner do. */
  const active = (
    scope: AccessScope,
    extra: { request?: string; expiresAt?: string } = {},
  ) => {
    const id = crypto.randomUUID();
    access.grant(owner, connection.id, {
      id,
      scope,
      expiresAt: extra.expiresAt ?? later(90),
      assertion,
      ...(extra.request && { request: extra.request }),
    });
    const [job] = take(`access:${id}`);
    jobs.report(job.id, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output: { ok: true },
    });
    return access.get(owner, id);
  };
  const read = (principal = { projectId: "garden" }) =>
    reads.request(
      owner,
      "garden",
      { operation: "list", input: {} },
      { kind: "owner" },
      principal,
    );
  return { ...f, connection, files, access, approvals, take, active, read };
}

test("work asks for access, and only the owner's signature turns it into a grant", () => {
  const w = world();
  const r = w.access.request(
    owner,
    "garden",
    {
      connectionId: w.connection.id,
      reads: ["list"],
      writes: ["rename"],
      autoApprove: ["rename"],
      reason: "To keep the notes tidy",
    },
    { projectId: "garden", automationId: "nightly" },
    { kind: "automation", automationId: "nightly" } as any,
  );
  // For the work that asked, and nobody else.
  assert.deepEqual(r.scope.to, { projects: [], automations: ["nightly"] });
  assert.equal(r.status, "pending");
  const [waiting] = w.approvals.list(owner, { status: "open" });
  assert.equal(waiting.id, r.id);
  assert.equal(waiting.kind, "access");
  assert.equal(waiting.needs, "passkey");
  assert.deepEqual(waiting.opens, {
    kind: "access",
    connectionId: w.connection.id,
    requestId: r.id,
  });
  assert.match(waiting.items[0].label, /tidy/);
  // It grants nothing yet.
  assert.throws(
    () => w.read({ projectId: "garden", automationId: "nightly" } as any),
    /Nothing grants access to read "list"/,
  );
  // The owner signs it, changed or not: the request is answered.
  const g = w.active(r.scope, { request: r.id });
  assert.equal(g.status, "active");
  assert.equal(w.access.getRequest(owner, r.id).status, "granted");
  assert.equal(w.access.getRequest(owner, r.id).grantId, g.id);
  assert.equal(w.approvals.get(owner, r.id)?.status, "applied");
  assert.equal(w.approvals.list(owner, { status: "open" }).length, 0);
  // A request answered once can't be answered again.
  assert.throws(() => w.active(r.scope, { request: r.id }), /already decided/);
});

test("a request is answered only once the runner verifies its signature", () => {
  const w = world();
  const r = w.access.request(
    owner,
    "garden",
    { connectionId: w.connection.id, reads: ["list"], reason: "To list notes" },
    { projectId: "garden" },
  );
  const pending = () => {
    assert.equal(w.access.getRequest(owner, r.id).status, "pending");
    assert.equal(w.access.getRequest(owner, r.id).grantId, undefined);
    assert.equal(w.approvals.get(owner, r.id)?.status, "pending");
  };
  const listed = () =>
    w.access.overview(owner).requests.some((x) => x.id === r.id);
  const sign = (expiresAt = later(90)) => {
    const id = crypto.randomUUID();
    w.access.grant(owner, w.connection.id, {
      id,
      scope: r.scope,
      expiresAt,
      assertion,
      request: r.id,
    });
    return id;
  };
  const answer = (id: string, ok: boolean) => {
    const [job] = w.take(`access:${id}`);
    w.connections.jobs.report(job.id, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output: ok ? { ok } : { ok, error: "Bad signature" },
    });
    return w.access.get(owner, id);
  };

  // Signed, it waits for the runner: still open, but not offered twice.
  const refused = sign();
  pending();
  assert.equal(listed(), false, "Not offered for signing while it's checked");
  assert.throws(() => sign(), /being checked/);
  // The runner refuses the signature: the request waits to be signed again.
  assert.equal(answer(refused, false).status, "refused");
  pending();
  assert.equal(listed(), true);

  // Revoked before the runner checked it: still waiting.
  const revoked = sign();
  w.access.revoke(owner, revoked);
  pending();
  assert.equal(listed(), true);
  w.take(`access:${revoked}`);

  // Signed again and verified: now it's answered, by that grant.
  const g = answer(sign(), true);
  assert.equal(g.status, "active");
  assert.equal(w.access.getRequest(owner, r.id).status, "granted");
  assert.equal(w.access.getRequest(owner, r.id).grantId, g.id);
  assert.equal(w.approvals.get(owner, r.id)?.status, "applied");
  assert.equal(listed(), false);
});

test("a request whose grant expired before the runner checked it still waits", () => {
  const w = world();
  const r = w.access.request(
    owner,
    "garden",
    { connectionId: w.connection.id, reads: ["list"], reason: "To list notes" },
    { projectId: "garden" },
  );
  const id = crypto.randomUUID();
  w.access.grant(owner, w.connection.id, {
    id,
    scope: r.scope,
    expiresAt: later(1),
    assertion,
    request: r.id,
  });
  // Its expiry passes before the runner takes it.
  const g = w.store.get("accessGrants", id)!;
  w.store.put("accessGrants", {
    ...g,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal(w.take(`access:${id}`).length, 0);
  assert.equal(w.access.get(owner, id).status, "refused");
  assert.equal(w.access.getRequest(owner, r.id).status, "pending");
  assert.equal(w.approvals.get(owner, r.id)?.status, "pending");
  assert.ok(w.access.overview(owner).requests.some((x) => x.id === r.id));
});

test("a request can't ask for what could never be granted, and can be turned down", () => {
  const w = world();
  const ask = (more: Record<string, unknown>) =>
    w.access.request(
      owner,
      "garden",
      { connectionId: w.connection.id, reason: "Because", ...more },
      { projectId: "garden" },
    );
  assert.throws(
    () => ask({ writes: ["trash"], autoApprove: ["trash"] }),
    /Destructive/,
  );
  assert.throws(() => ask({ resourceIds: ["elsewhere"] }), /no resource/);
  // Naming none is never all of them by omission.
  assert.throws(
    () => ask({ resourceIds: [], reads: ["list"] }),
    (e: Error) => e.message.includes(accessResourcesNone),
  );
  assert.throws(() => ask({}), /Choose what it may read or write/);
  const r = ask({ reads: ["list"] });
  assert.deepEqual(r.scope.to, { projects: ["garden"], automations: [] });
  const turned = w.approvals.discard(owner, r.id);
  assert.equal(turned.status, "discarded");
  assert.equal(w.access.getRequest(owner, r.id).status, "discarded");
  assert.throws(
    () => w.active(r.scope, { request: r.id }),
    /already decided/,
    "A turned-down request can't be signed",
  );
});

test("the inbox offers renewing a grant near its expiry, until it's renewed or turned down", () => {
  const w = world();
  const scope: AccessScope = {
    resources: "*",
    reads: ["list"],
    writes: [],
    autoApprove: [],
    to: { projects: ["garden"], automations: [] },
  };
  const far = w.active(scope);
  const near = w.active(scope, { expiresAt: later(5) });
  const open = w.approvals.list(owner, { status: "open" });
  assert.deepEqual(
    open.map((a) => a.id),
    [`renew-${near.id}`],
    "Only the grant close to expiring",
  );
  assert.equal(open[0].title, "Renew access to Files");
  assert.deepEqual(open[0].opens, {
    kind: "access",
    connectionId: w.connection.id,
    grantId: near.id,
  });
  assert.equal(w.approvals.get(owner, `renew-${far.id}`), undefined);
  // Turned down, it isn't offered again; the grant itself is untouched.
  w.approvals.discard(owner, `renew-${near.id}`);
  assert.equal(w.approvals.list(owner, { status: "open" }).length, 0);
  assert.equal(w.access.get(owner, near.id).status, "active");
});

test("a read that isn't built in runs only under access that covers it, checked again when the runner takes it", () => {
  const w = world();
  assert.throws(() => w.read(), /Nothing grants access/);
  assert.equal(w.take("read:").length, 0, "Nothing went to the runner");
  const g = w.active({
    resources: [{ id: w.files.id, address: w.files.baseUrl }],
    reads: ["list"],
    writes: [],
    autoApprove: [],
    to: { projects: ["garden"], automations: [] },
  });
  // Another project's work, or an automation it doesn't name, still can't.
  assert.throws(
    () => w.read({ projectId: "garden", automationId: "nightly" } as any),
    /Nothing grants access/,
  );
  const queued = w.read();
  assert.equal(queued.access?.accessId, g.id);
  const [job] = w.take("read:") as JobOf<"read">[];
  assert.equal(job.access?.id, g.id, "The job carries the grant as signed");
  assert.deepEqual(job.access?.for, { projectId: "garden" });
  // Narrowed after a read was queued: that read fails instead of running.
  const waiting = w.read();
  w.access.narrow(owner, g.id, {
    scope: { ...g.scope, reads: [], writes: [] },
  });
  assert.equal(
    w.take("read:").filter((j) => j.id === `read:${waiting.id}`).length,
    0,
  );
  assert.match(
    w.connections.reads.get(owner, waiting.id).error ?? "",
    /narrowed, revoked or expired/,
  );
  assert.throws(() => w.read(), /Nothing grants access/);
});

test("signing again after a lost answer never passes other choices for what was signed", () => {
  const w = world();
  const scope: AccessScope = {
    resources: "*",
    reads: ["list"],
    writes: ["rename"],
    autoApprove: ["rename"],
    to: { projects: ["garden"], automations: [] },
  };
  const first = {
    id: crypto.randomUUID(),
    scope,
    expiresAt: later(90),
    assertion,
  };
  const sign = (more: object = {}) =>
    w.access.grant(owner, w.connection.id, { ...first, ...more });
  sign();
  // The same again, with a new signature, is the same grant.
  assert.equal(
    sign({ assertion: { ...assertion, signature: "again" } }).id,
    first.id,
  );
  // Anything else is refused, and the first stands as signed.
  for (const other of [
    { scope: { ...scope, writes: [], autoApprove: [] } },
    { expiresAt: later(30) },
    { replaces: crypto.randomUUID() },
  ])
    assert.throws(() => sign(other), {
      status: 409,
      message: /earlier signature was received/,
    });
  assert.deepEqual(w.access.get(owner, first.id).scope, scope);
  assert.equal(w.access.list(owner).length, 1);
});

test("access isn't narrowed while a signature replacing it is checked", () => {
  const w = world();
  const scope: AccessScope = {
    resources: "*",
    reads: ["list"],
    writes: ["rename"],
    autoApprove: [],
    to: { projects: ["garden"], automations: [] },
  };
  const g = w.active(scope);
  const wider = crypto.randomUUID();
  w.access.grant(owner, w.connection.id, {
    id: wider,
    scope: { ...scope, autoApprove: ["rename"] },
    expiresAt: later(90),
    assertion,
    replaces: g.id,
  });
  const narrow = () =>
    w.access.narrow(owner, g.id, { scope: { ...scope, writes: [] } });
  assert.throws(narrow, { status: 409, message: /is being checked/ });
  // Refused, it replaces nothing, and narrowing goes on.
  const [job] = w.take(`access:${wider}`);
  w.connections.jobs.report(job.id, {
    leaseToken: job.leaseToken,
    operation: job.operation,
    output: { ok: false, error: "Bad signature" },
  });
  assert.deepEqual(narrow().scope.writes, []);
});
