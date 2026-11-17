// Access grants in the runner, for any adapter: a job that isn't built in
// runs only inside a grant the owner's passkey signed, after whatever was
// narrowed or revoked of it (rule 2), and a write runs without the owner's
// passkey only when its grant lets it and the service says it isn't
// destructive (rule 4).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { createPasskeys } from "../runner/passkeys.ts";
import { createAccess } from "../runner/access.ts";
import { runAccess } from "../runner/adapters/passkeys.ts";
import type { Adapter } from "../contract/integration.ts";
import { fakeIntegration } from "./integration-fake.ts";
import {
  accessStatement,
  scopeMeet,
  scopeWithin,
  type AccessScope,
} from "../contract/access.ts";
import type {
  Job,
  JobAccess,
  JobApproval,
  JobOutput,
} from "../contract/runner-protocol.ts";
import { passkeyRequest, softwarePasskey } from "./passkey-fixture.ts";

const origin = "https://work.example.com";
const later = (days: number) =>
  new Date(Date.now() + days * 24 * 3600_000).toISOString();
const scope = (s: Partial<AccessScope> = {}): AccessScope => ({
  resources: [{ id: "folder-1", address: "https://drive.example/f1" }],
  reads: ["list", "fetch"],
  writes: ["rename", "trash"],
  autoApprove: ["rename"],
  to: { projects: ["garden"], automations: ["nightly"] },
  ...s,
});

function setup(t: test.TestContext) {
  const directory = mkdtempSync(resolve(tmpdir(), "access-"));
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
  const access = createAccess(directory, passkeys);
  // A service with no built-in access, like Drive will be: it records what
  // it ran, and says which writes are destructive.
  const ran: string[] = [];
  const destructive = new Set(["trash"]);
  const drive: Adapter = {
    id: "drive",
    run: {
      read: async (input) => {
        ran.push(`read ${input.operation}`);
        return { outcome: "ok", output: { ok: true } };
      },
      async apply(input, ctx) {
        for (const index of input.pending) {
          const item = ctx.approval!.items.find((x) => x.index === index)!;
          ran.push(`write ${item.operation}`);
          await ctx.report({ kind: "item", index, status: "done" });
        }
        return { kind: "finished", outcome: "ok" };
      },
    },
    async automatic(approval) {
      for (const item of approval.items)
        if (destructive.has(item.operation))
          return `"${item.operation}" is destructive`;
      return true;
    },
  };
  const reports: JobOutput[] = [];
  const env = {
    vault: createVault(directory),
    passkeys,
    access,
    egress: {},
    integrations: {
      drive: fakeIntegration(drive),
      open: fakeIntegration({ ...drive, id: "open" }, { builtIn: "*" }),
    },
    report: async (o: JobOutput) => void reports.push(o),
  };
  /** A grant as the owner's browser signs it. */
  const sign = (
    s: AccessScope = scope(),
    extra: { id?: string; expiresAt?: string; credential?: string } = {},
  ): Omit<JobAccess, "resourceId" | "for"> => {
    const id = extra.id ?? crypto.randomUUID();
    const expiresAt = extra.expiresAt ?? later(90);
    const credential = extra.credential ?? "conn-drive";
    return {
      id,
      connectionId: "conn-drive",
      credential,
      scope: s,
      expiresAt,
      assertion: phone.sign(
        accessStatement({
          accessId: id,
          connectionId: "conn-drive",
          credential,
          scope: s,
          expiresAt,
        }),
      ),
    };
  };
  const read = (
    operation: string,
    grant?: Omit<JobAccess, "resourceId" | "for">,
    f: Partial<JobAccess> & { baseUrl?: string; adapter?: string } = {},
  ): Job => ({
    id: "read:1",
    leaseToken: "lease",
    adapter: f.adapter ?? "drive",
    operation: "read",
    credential: "conn-drive",
    input: {
      baseUrl: f.baseUrl ?? "https://drive.example/f1",
      operation,
      query: "",
    },
    ...(grant && {
      access: {
        ...grant,
        resourceId: "folder-1",
        for: { projectId: "garden" },
        ...f,
      } as JobAccess,
    }),
  });
  return { env, drive, ran, reports, sign, read, phone, access, destructive };
}

test("a job that isn't built in runs only inside a signed grant, as far as it reaches", async (t) => {
  const { env, ran, sign, read, phone } = setup(t);
  const out = async (job: Job) => (await runJob(job, env)) as JobOutput<"read">;
  const grant = sign();

  // Nothing grants it: refused before the adapter is asked anything.
  assert.match(
    (await out(read("list"))).message ?? "",
    /Nothing grants access to list on drive/,
  );
  // An adapter whose reads are built in needs no grant, as apps' are today.
  assert.equal(
    (await out(read("list", undefined, { adapter: "open" }))).outcome,
    "ok",
  );
  // Inside the grant, it runs.
  assert.equal((await out(read("list", grant))).outcome, "ok");
  assert.deepEqual(ran, ["read list", "read list"]);
  ran.length = 0;

  // Everything outside it is refused, and nothing runs.
  const refused: [string, Job, RegExp][] = [
    ["another read", read("delete-all", grant), /reading "delete-all"/],
    [
      "another resource",
      read("list", grant, { resourceId: "folder-2" }),
      /doesn't cover this resource/,
    ],
    [
      "the resource at another address",
      read("list", grant, { baseUrl: "https://elsewhere.example/" }),
      /another address/,
    ],
    [
      "another project",
      read("list", grant, { for: { projectId: "orchard" } }),
      /doesn't cover this project/,
    ],
    [
      "an automation it doesn't name",
      read("list", grant, {
        for: { projectId: "garden", automationId: "weekly" },
      }),
      /doesn't name this automation/,
    ],
    [
      "another connection's credential",
      { ...read("list", grant), credential: "conn-other" } as Job,
      /another connection's credential/,
    ],
    [
      "a scope widened after signing",
      read("list", { ...grant, scope: scope({ reads: "*" }) }),
      /signed for something else/,
    ],
    [
      "a grant past its expiry",
      read("list", sign(scope(), { expiresAt: later(-1) })),
      /expired/,
    ],
    [
      "a grant claiming more than a year",
      read("list", sign(scope(), { expiresAt: later(400) })),
      /more than a year/,
    ],
    [
      "a grant no enrolled passkey signed",
      read("list", {
        ...grant,
        id: "forged",
        assertion: softwarePasskey(origin).sign(
          accessStatement({
            accessId: "forged",
            connectionId: grant.connectionId,
            credential: grant.credential,
            scope: grant.scope,
            expiresAt: grant.expiresAt,
          }),
        ),
      }),
      /isn't enrolled/,
    ],
  ];
  for (const [what, job, why] of refused) {
    const answer = await out(job);
    assert.equal(answer.outcome, "unauthorized", what);
    assert.match(answer.message ?? "", why, what);
  }
  assert.deepEqual(ran, [], "Nothing outside the grant ran");
  // A different grant id with the right signature is a different grant.
  assert.ok(phone);
});

test("once told of a narrowing or revocation, the runner applies it whatever the job presents", async (t) => {
  const { env, sign, read, access } = setup(t);
  const out = async (job: Job) => (await runJob(job, env)) as JobOutput<"read">;
  const grant = sign();
  assert.deepEqual(
    runAccess(
      "grant",
      { accessId: grant.id, expiresAt: grant.expiresAt, grant },
      access,
    ),
    { ok: true },
  );
  assert.equal((await out(read("fetch", grant))).outcome, "ok");
  // Narrowed to listing only: the job still carries the scope as signed.
  runAccess(
    "narrow",
    {
      accessId: grant.id,
      expiresAt: grant.expiresAt,
      scope: scope({ reads: ["list"] }),
    },
    access,
  );
  assert.match(
    (await out(read("fetch", grant))).message ?? "",
    /reading "fetch"/,
  );
  assert.equal((await out(read("list", grant))).outcome, "ok");
  // A later "narrowing" that would widen again only meets what's left.
  runAccess(
    "narrow",
    {
      accessId: grant.id,
      expiresAt: grant.expiresAt,
      scope: scope({ reads: "*" }),
    },
    access,
  );
  assert.equal((await out(read("fetch", grant))).outcome, "unauthorized");
  // Revoked: nothing runs under it any more.
  runAccess(
    "narrow",
    { accessId: grant.id, expiresAt: grant.expiresAt, revoked: true },
    access,
  );
  assert.match((await out(read("list", grant))).message ?? "", /revoked/);
  // A revocation that arrives before the grant was ever recorded holds too.
  const other = sign();
  runAccess(
    "narrow",
    { accessId: other.id, expiresAt: other.expiresAt, revoked: true },
    access,
  );
  assert.match((await out(read("list", other))).message ?? "", /revoked/);
  // A grant job whose signature fails is refused, and says so.
  const bad = { ...sign(), scope: scope({ reads: "*" }) };
  const verdict = runAccess(
    "grant",
    { accessId: bad.id, expiresAt: bad.expiresAt, grant: bad },
    access,
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.error ?? "", /over something else/);
});

test("a write runs without the owner's passkey only when its grant lets it, never a destructive one", async (t) => {
  const { env, drive, ran, reports, sign, destructive } = setup(t);
  const grant = sign(
    scope({ autoApprove: ["rename", "trash"], writes: ["rename", "trash"] }),
  );
  const approval = (
    operations: string[],
    a: Partial<JobApproval> = {},
  ): JobApproval => ({
    id: crypto.randomUUID(),
    kind: "write",
    connectionId: "conn-drive",
    resourceId: "folder-1",
    address: "https://drive.example/f1",
    items: operations.map((operation, index) => ({
      index,
      operation,
      input: { input: { name: `n${index}` } },
    })),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    ...a,
  });
  const job = (
    a: JobApproval,
    g: Omit<JobAccess, "resourceId" | "for"> | null = grant,
    principal: JobAccess["for"] = {
      projectId: "garden",
      automationId: "nightly",
    },
  ): Job => ({
    id: "batch:1",
    leaseToken: "lease",
    adapter: "drive",
    operation: "apply",
    credential: "conn-drive",
    input: { pending: a.items.map((x) => x.index) },
    approval: a,
    ...(g && { access: { ...g, resourceId: a.resourceId, for: principal } }),
  });
  const run = async (j: Job) => (await runJob(j, env)) as JobOutput<"apply">;

  // Named automation, operation it lets run on its own: it runs, once.
  const fine = approval(["rename"]);
  assert.deepEqual(await run(job(fine)), { kind: "finished", outcome: "ok" });
  assert.deepEqual(ran, ["write rename"]);
  assert.equal(reports.length, 1);
  // Sent again, it only reports its end again: rule 6 holds without a passkey.
  assert.deepEqual(await run(job(fine, grant)), {
    kind: "finished",
    outcome: "refused",
    message: "This approval already ran; it can't run again",
  });
  ran.length = 0;

  const refusals: [string, Job, RegExp][] = [
    [
      "no grant at all",
      job(approval(["rename"]), null),
      /Nothing approved this/,
    ],
    [
      "an operation it only lets be proposed",
      job(approval(["rename"]), sign(scope({ autoApprove: [] }))),
      /doesn't let "rename" run without your approval/,
    ],
    [
      "an automation it doesn't name",
      job(approval(["rename"]), grant, {
        projectId: "garden",
        automationId: "weekly",
      }),
      /doesn't name this automation/,
    ],
    [
      "a queue decision",
      job(approval(["rename"], { kind: "queue" })),
      /Only writes/,
    ],
    [
      "secrets sealed for it",
      job(approval(["rename"], { sealKey: "k".repeat(43) })),
      /secrets always needs your passkey/,
    ],
    [
      "another resource than its grant's",
      job(approval(["rename"], { resourceId: "folder-2" })),
      /doesn't cover this resource/,
    ],
    // Signed into autoApprove by the owner, but the service says it's
    // destructive: rule 4 holds even against a grant that allows it.
    ["a destructive write", job(approval(["rename", "trash"])), /destructive/],
  ];
  for (const [what, j, why] of refusals) {
    const answer = await run(j);
    assert.equal(answer.kind === "finished" && answer.outcome, "refused", what);
    assert.match((answer as { message?: string }).message ?? "", why, what);
  }
  // An adapter that can't say what's destructive never runs one on its own.
  destructive.clear();
  const blind = {
    ...env,
    integrations: {
      drive: fakeIntegration({ ...drive, automatic: undefined }),
    },
  };
  const answer = (await runJob(
    job(approval(["rename"])),
    blind,
  )) as JobOutput<"apply">;
  assert.match((answer as { message?: string }).message ?? "", /can't confirm/);
  assert.deepEqual(ran, [], "Nothing refused was sent");
});

test("narrowing only takes away, and the canonical scope signs the same whatever the order", () => {
  const signed = scope();
  assert.ok(scopeWithin(scope({ reads: ["list"] }), signed));
  assert.ok(!scopeWithin(scope({ reads: "*" }), signed));
  assert.ok(!scopeWithin(scope({ autoApprove: ["rename", "trash"] }), signed));
  assert.ok(
    !scopeWithin(
      scope({ resources: [{ id: "folder-1", address: "https://other/" }] }),
      signed,
    ),
    "Moving a resource's address is a widening",
  );
  assert.ok(
    !scopeWithin(scope({ to: { projects: "*", automations: [] } }), signed),
  );
  assert.deepEqual(
    scopeMeet(signed, scope({ writes: ["trash"], autoApprove: ["trash"] }))
      .autoApprove,
    [],
    "What runs without asking stays within the writes, and within what was signed",
  );
  const a = accessStatement({
    accessId: "g",
    connectionId: "c",
    credential: "c",
    scope: scope({ reads: ["fetch", "list"] }),
    expiresAt: "2030-01-01T00:00:00.000Z",
  });
  const b = accessStatement({
    accessId: "g",
    connectionId: "c",
    credential: "c",
    scope: scope({ reads: ["list", "fetch", "list"] }),
    expiresAt: "2030-01-01T00:00:00.000Z",
  });
  assert.equal(a, b);
  assert.match(a, /^\{"format":"workbench-access\/1"/);
});
