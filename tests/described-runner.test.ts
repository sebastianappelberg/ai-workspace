// The runner, for an integration that lists its own reads and writes in its
// description: it runs only those, a write only under an approval or grant
// signed for the very resource the job names, and one without the owner's
// passkey only when the description says it isn't destructive, external or
// secret.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { createPasskeys } from "../runner/passkeys.ts";
import { createAccess } from "../runner/access.ts";
import { statementOf } from "../runner/approvals.ts";
import { accessStatement, type AccessScope } from "../contract/access.ts";
import { resourceKey } from "../contract/resource-key.ts";
import type { Adapter } from "../contract/integration.ts";
import type {
  Job,
  JobAccess,
  JobApproval,
  JobOutput,
  ResourceIdentity,
} from "../contract/runner-protocol.ts";
import {
  fakeIntegration,
  standInDescription,
  standInId,
} from "./integration-fake.ts";
import { passkeyRequest, softwarePasskey } from "./passkey-fixture.ts";

const origin = "https://work.example.com";
const connectionId = "conn-s";
const garden: ResourceIdentity = {
  resourceType: "repository",
  externalAccountId: "acme",
  name: "garden",
};
const orchard: ResourceIdentity = { ...garden, name: "orchard" };
const idOf = (r: ResourceIdentity) =>
  resourceKey(connectionId, {
    type: r.resourceType,
    externalAccountId: r.externalAccountId,
    name: r.name,
  });
const later = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

function setup(t: test.TestContext) {
  const directory = mkdtempSync(resolve(tmpdir(), "described-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const passkeys = createPasskeys(directory, origin);
  const phone = softwarePasskey(origin);
  const r = passkeyRequest("register");
  passkeys.register({
    requestId: r.requestId,
    expiresAt: r.expiresAt,
    name: "Phone",
    registration: phone.register(r.statement),
  });
  // It records what it ran and for which resource; it has no `automatic`.
  const ran: string[] = [];
  const adapter: Adapter = {
    id: standInId,
    run: {
      read: async (input) => {
        ran.push(`read ${input.operation} ${input.resource?.name}`);
        return { outcome: "ok", output: { input: input.input ?? {} } };
      },
      async apply(input, ctx) {
        for (const index of input.pending) {
          const item = ctx.approval!.items.find((x) => x.index === index)!;
          ran.push(`write ${item.operation} ${input.resource?.name}`);
          await ctx.report({ kind: "item", index, status: "done" });
        }
        return { kind: "finished", outcome: "ok" };
      },
    },
  };
  const env = {
    vault: createVault(directory),
    passkeys,
    access: createAccess(directory, passkeys),
    egress: {},
    integrations: {
      [standInId]: fakeIntegration(adapter, standInDescription()),
    },
    report: async () => {},
  };
  const grant = (s: Partial<AccessScope> = {}) => {
    const scope: AccessScope = {
      resources: [{ id: idOf(garden) }],
      reads: "*",
      writes: ["create_tag", "delete_tag"],
      autoApprove: ["create_tag", "delete_tag"],
      to: { projects: ["garden"], automations: [] },
      ...s,
    };
    const id = crypto.randomUUID();
    const expiresAt = later(60 * 24);
    return {
      id,
      connectionId,
      credential: connectionId,
      scope,
      expiresAt,
      assertion: phone.sign(
        accessStatement({
          accessId: id,
          connectionId,
          credential: connectionId,
          scope,
          expiresAt,
        }),
      ),
    } satisfies Omit<JobAccess, "resourceId" | "for">;
  };
  const read = (
    operation: string,
    resource: ResourceIdentity | undefined,
    g?: Omit<JobAccess, "resourceId" | "for">,
    baseUrl?: string,
  ): Job => ({
    id: "read:1",
    leaseToken: "lease",
    adapter: standInId,
    operation: "read",
    credential: connectionId,
    input: {
      ...(resource && { resource }),
      ...(baseUrl && { baseUrl }),
      operation,
      query: "",
      input: { limit: 5 },
    },
    ...(g && {
      access: { ...g, resourceId: idOf(garden), for: { projectId: "garden" } },
    }),
  });
  const approval = (
    operations: string[],
    signed = phone as typeof phone | null,
  ): JobApproval => {
    const a: Omit<JobApproval, "assertion"> = {
      id: crypto.randomUUID(),
      kind: "write",
      connectionId,
      resourceId: idOf(garden),
      items: operations.map((operation, index) => ({
        index,
        operation,
        input: { input: { name: `v1.${index}` }, reason: "Release" },
      })),
      expiresAt: later(5),
    };
    return signed
      ? { ...a, assertion: signed.sign(statementOf(a as JobApproval)) }
      : a;
  };
  const apply = (
    a: JobApproval,
    resource: ResourceIdentity | undefined,
    g?: Omit<JobAccess, "resourceId" | "for">,
  ): Job => ({
    id: "batch:1",
    leaseToken: "lease",
    adapter: standInId,
    operation: "apply",
    credential: connectionId,
    input: {
      pending: a.items.map((x) => x.index),
      ...(resource && { resource }),
    },
    approval: a,
    ...(g && {
      access: { ...g, resourceId: a.resourceId, for: { projectId: "garden" } },
    }),
  });
  return { env, ran, grant, read, approval, apply };
}

test("a listed read runs through the runner; one it doesn't list, or for another resource than its grant's, doesn't", async (t) => {
  const { env, ran, grant, read } = setup(t);
  const out = async (job: Job) => (await runJob(job, env)) as JobOutput<"read">;
  // Built in, with its checked input as the adapter gets it.
  assert.deepEqual(await out(read("tags", garden)), {
    outcome: "ok",
    output: { input: { limit: 5 } },
  });
  // Not listed: refused before the adapter is asked.
  assert.equal((await out(read("secrets", garden))).outcome, "not_found");
  // A write's id isn't a read.
  assert.equal((await out(read("create_tag", garden))).outcome, "not_found");
  // Not built in: only inside a grant, for the resource it was signed for.
  assert.match(
    (await out(read("releases", garden))).message ?? "",
    /Nothing grants access to releases/,
  );
  const g = grant();
  assert.equal((await out(read("releases", garden, g))).outcome, "ok");
  const elsewhere = await out(read("releases", orchard, g));
  assert.equal(elsewhere.outcome, "unauthorized");
  assert.match(elsewhere.message ?? "", /one resource/);
  // Naming none, or an address beside it, never passes for the resource.
  for (const job of [
    read("releases", undefined, g),
    read("releases", garden, g, "https://elsewhere.example.com"),
  ]) {
    const answer = await out(job);
    assert.equal(answer.outcome, "unauthorized");
    assert.match(answer.message ?? "", /one resource/);
  }
  assert.deepEqual(ran, ["read tags garden", "read releases garden"]);
});

test("a listed write runs under a passkey only for the resource it was signed for", async (t) => {
  const { env, ran, approval, apply } = setup(t);
  const run = async (j: Job) => (await runJob(j, env)) as JobOutput<"apply">;
  const refusedWith = async (j: Job, why: RegExp) => {
    const answer = await run(j);
    assert.equal(answer.kind === "finished" && answer.outcome, "refused");
    assert.match((answer as { message?: string }).message ?? "", why);
  };
  const signed = approval(["create_tag"]);
  // The same approval pointed at another repository is refused, unused...
  await refusedWith(apply(signed, orchard), /one resource/);
  // ...or at none at all...
  await refusedWith(apply(signed, undefined), /one resource/);
  // ...or at one with another connection's id for it.
  await refusedWith(
    apply({ ...signed, connectionId: "conn-other" }, garden),
    /one resource|signed for something else/,
  );
  assert.deepEqual(ran, []);
  // An operation the description doesn't list never runs, even signed.
  await refusedWith(apply(approval(["drop_repository"]), garden), /lists no/);
  // As signed, it runs once.
  assert.deepEqual(await run(apply(signed, garden)), {
    kind: "finished",
    outcome: "ok",
  });
  assert.deepEqual(ran, ["write create_tag garden"]);
});

test("a listed write runs without a passkey only when its description says it may", async (t) => {
  const { env, ran, grant, approval, apply } = setup(t);
  const run = async (j: Job) => (await runJob(j, env)) as JobOutput<"apply">;
  const g = grant();
  // Not destructive, external or secret: its grant lets it run on its own.
  assert.deepEqual(
    await run(apply(approval(["create_tag"], null), garden, g)),
    { kind: "finished", outcome: "ok" },
  );
  // Destructive, though the grant was signed to let it.
  const destructive = await run(
    apply(approval(["create_tag", "delete_tag"], null), garden, g),
  );
  assert.equal(
    destructive.kind === "finished" && destructive.outcome,
    "refused",
  );
  assert.match(
    (destructive as { message?: string }).message ?? "",
    /delete_tag: Destructive/,
  );
  // Never for a job that names no resource...
  const unnamed = await run(
    apply(approval(["create_tag"], null), undefined, g),
  );
  assert.match((unnamed as { message?: string }).message ?? "", /one resource/);
  // ...and never for another resource than the grant's.
  const elsewhere = await run(
    apply(
      { ...approval(["create_tag"], null), resourceId: idOf(orchard) },
      orchard,
      g,
    ),
  );
  assert.match(
    (elsewhere as { message?: string }).message ?? "",
    /doesn't cover this resource/,
  );
  assert.deepEqual(ran, ["write create_tag garden"]);
});

test("a built-in read names exactly one resource, as a granted one does", async (t) => {
  const { env, ran, read } = setup(t);
  const out = async (job: Job) => (await runJob(job, env)) as JobOutput<"read">;
  // "tags" is built in: no grant is asked for, but the target still is.
  for (const job of [
    read("tags", undefined),
    read("tags", garden, undefined, "https://elsewhere.example.com"),
  ]) {
    const answer = await out(job);
    assert.equal(answer.outcome, "unauthorized");
    assert.match(answer.message ?? "", /exactly one resource/);
  }
  assert.deepEqual(ran, [], "The adapter never ran");
  assert.equal((await out(read("tags", garden))).outcome, "ok");
  assert.deepEqual(ran, ["read tags garden"]);
});
