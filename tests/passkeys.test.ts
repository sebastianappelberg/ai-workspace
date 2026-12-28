// The runner's passkey checks: what it accepts, and everything it refuses.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempDisposableSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createPasskeys, PasskeyRefused } from "../runner/passkeys.ts";
import { runPasskey } from "../runner/adapters/passkeys.ts";
import type { JobApproval } from "../contract/runner-protocol.ts";
import { statementOf } from "../runner/approvals.ts";
import { passkeyRequest, softwarePasskey } from "./passkey-fixture.ts";

const origin = "https://work.example.com";
function setup(t: test.TestContext, at = origin) {
  const directory = mkdtempSync(resolve(tmpdir(), "passkeys-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, passkeys: createPasskeys(directory, at) };
}
const enroll = (
  passkeys: ReturnType<typeof createPasskeys>,
  key: ReturnType<typeof softwarePasskey>,
  approver?: ReturnType<typeof softwarePasskey>,
  faults: Parameters<typeof key.register>[1] = {},
) => {
  const r = passkeyRequest("register");
  const registration = key.register(r.statement, faults);
  const confirm = passkeyRequest("enroll", {
    requestId: r.requestId,
    expiresAt: r.expiresAt,
    credentialId: registration.credentialId,
    publicKey: registration.publicKey,
  });
  passkeys.register({
    ...r,
    name: "Phone",
    registration,
    ...(approver && { assertion: approver.sign(confirm.statement) }),
  });
};
const refused = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(
    fn,
    (e: unknown) =>
      e instanceof PasskeyRefused && pattern.test((e as Error).message),
  );

test("the first passkey enrolls on its own; any other needs one already enrolled", (t) => {
  const { passkeys, directory } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  assert.deepEqual(
    passkeys.list().map((p) => p.credentialId),
    [phone.credentialId],
  );
  // Taking over the application isn't enough to add a passkey of one's own.
  const laptop = softwarePasskey(origin, "ed25519");
  refused(
    () => enroll(passkeys, laptop),
    /Confirm with a passkey you already have/,
  );
  const stranger = softwarePasskey(origin);
  refused(() => enroll(passkeys, laptop, stranger), /isn't enrolled/);
  enroll(passkeys, laptop, phone);
  assert.equal(passkeys.list().length, 2);
  // Only public keys are kept, in the runner's own folder: one list for the
  // installation, which nothing the application sends can choose.
  assert.deepEqual(readdirSync(resolve(directory, "passkeys")).sort(), [
    "journal.json",
    "owner.json",
  ]);
  const stored = readFileSync(
    resolve(directory, "passkeys", "owner.json"),
    "utf8",
  );
  assert.ok(stored.includes(phone.publicKey));
  assert.ok(!/PRIVATE/.test(stored));
});

test("a registration is refused from anywhere but the workbench, or without the owner", (t) => {
  const { passkeys } = setup(t);
  const key = softwarePasskey(origin);
  // A preview's hostname is a sibling of the workbench's, and gets nothing.
  refused(
    () =>
      enroll(passkeys, key, undefined, {
        origin: "https://s-1-p-3000.preview.example.com",
      }),
    /not the workbench/,
  );
  refused(
    () => enroll(passkeys, key, undefined, { rpId: "example.com" }),
    /different site/,
  );
  refused(
    () => enroll(passkeys, key, undefined, { noVerification: true }),
    /without Face ID/,
  );
  refused(
    () => enroll(passkeys, key, undefined, { type: "webauthn.get" }),
    /different ceremony/,
  );
  refused(
    () => enroll(passkeys, key, undefined, { crossOrigin: true }),
    /inside another site/,
  );
  // Signed over one request, sent as another.
  const r = passkeyRequest("register");
  const registration = key.register(r.statement);
  refused(
    () =>
      passkeys.register({
        ...r,
        requestId: crypto.randomUUID(),
        name: "x",
        registration,
      }),
    /something else/,
  );
  // An id that isn't the one in the authenticator's data.
  refused(
    () =>
      passkeys.register({
        ...r,
        name: "x",
        registration: { ...registration, credentialId: "AAAA" },
      }),
    /different credential/,
  );
  // A key that doesn't match the algorithm it claims.
  refused(
    () =>
      passkeys.register({
        ...r,
        name: "x",
        registration: { ...registration, algorithm: -8 },
      }),
    /doesn't match its algorithm/,
  );
  const old = passkeyRequest("register", {
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  refused(
    () =>
      passkeys.register({
        ...old,
        name: "x",
        registration: key.register(old.statement),
      }),
    /expired/,
  );
  const forever = passkeyRequest("register", {
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  refused(
    () =>
      passkeys.register({
        ...forever,
        name: "x",
        registration: key.register(forever.statement),
      }),
    /too long/,
  );
  assert.equal(passkeys.list().length, 0);
  // Without its own address, the runner checks nothing at all.
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "passkeys-"));
  const blind = createPasskeys(dir.path);
  refused(() => enroll(blind, key), /RUNNER_APP_ORIGIN/);
});

test("trying a passkey checks its signature once; removing one needs a passkey", (t) => {
  const { passkeys } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  const attempt = passkeyRequest("try");
  passkeys.try({ ...attempt, assertion: phone.sign(attempt.statement) });
  assert.ok(passkeys.list()[0].lastUsedAt);
  // The same signature again is a replay.
  refused(
    () =>
      passkeys.try({
        ...attempt,
        assertion: phone.sign(attempt.statement),
      }),
    /already used/,
  );
  const other = passkeyRequest("try");
  const damaged = phone.sign(other.statement);
  const bytes = Buffer.from(damaged.signature, "base64url");
  bytes[10] ^= 1;
  refused(
    () =>
      passkeys.try({
        ...other,
        assertion: { ...damaged, signature: bytes.toString("base64url") },
      }),
    /doesn't verify/,
  );
  refused(
    () =>
      passkeys.try({
        ...other,
        assertion: phone.sign(other.statement, { noVerification: true }),
      }),
    /without Face ID/,
  );
  const removal = passkeyRequest("remove", {
    credentialId: phone.credentialId,
  });
  // A signature for removing something else doesn't remove this.
  const elsewhere = passkeyRequest("remove", { credentialId: "other" });
  refused(
    () =>
      passkeys.remove({
        ...removal,
        credentialId: phone.credentialId,
        assertion: phone.sign(elsewhere.statement),
      }),
    /something else/,
  );
  passkeys.remove({
    ...removal,
    credentialId: phone.credentialId,
    assertion: phone.sign(removal.statement),
  });
  assert.equal(passkeys.list().length, 0);
});

test("an approval runs once: a restart resumes it, a replay is refused", (t) => {
  const { passkeys } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  // Each item by its operation and the hash of its input; "leave" runs
  // nothing, so the browser doesn't list it.
  const decide = (
    index: number,
    item: string,
    action: string,
    reason?: string,
  ) => ({
    index,
    operation: "decide",
    input: { queue: "duplicates", item, action, ...(reason && { reason }) },
  });
  const merge = decide(0, "pair-1", "merge", "Same");
  const reject = decide(2, "pair-3", "reject");
  const approval: Omit<JobApproval, "assertion"> = {
    id: "batch-1",
    kind: "queue",
    connectionId: "ops-app:p",
    resourceId: "app",
    address: "https://app.example.com/ops",
    items: [merge, reject],
    expiresAt,
  };
  const statement = statementOf({ ...approval, assertion: {} as any });
  assert.ok(!statement.includes("pair-"), "Inputs are signed by their hash");
  assert.match(statement, /"format":"workbench-approve\/1"/);
  assert.match(statement, /\[0,"decide","[\w-]{43}"\]/);
  const signed = { ...phone.sign(statement), expiresAt };
  const of = (a: Omit<JobApproval, "assertion">) =>
    statementOf({ ...a, assertion: {} as any });
  // Any change to what would run fails the signature: another action, another
  // reason, another address, resource, connection, kind, approval or key, and
  // an item added.
  for (const changed of [
    { ...approval, items: [decide(0, "pair-1", "reject"), reject] },
    { ...approval, items: [decide(0, "pair-1", "merge", "Changed"), reject] },
    { ...approval, address: "https://elsewhere.example.com/ops" },
    { ...approval, resourceId: "other-app" },
    { ...approval, connectionId: "ops-app:q" },
    { ...approval, kind: "write" as const },
    { ...approval, sealKey: "x".repeat(43) },
    {
      ...approval,
      items: [
        ...approval.items,
        {
          index: 3,
          operation: "accounts.delete",
          input: { input: { account: 1 } },
        },
      ],
    },
  ])
    refused(
      () => passkeys.approve(changed.id, of(changed), signed),
      /something else/,
    );
  refused(
    () =>
      passkeys.approve("batch-2", of({ ...approval, id: "batch-2" }), signed),
    /something else/,
  );
  assert.equal(passkeys.approve("batch-1", statement, signed), "start");
  // A restart picks the same approval up again with no second prompt.
  assert.equal(passkeys.approve("batch-1", statement, signed), "resume");
  // Another statement for the same approval, even one the owner signed, isn't it.
  const other = {
    ...approval,
    expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
  };
  const otherSigned = { ...phone.sign(of(other)), expiresAt: other.expiresAt };
  refused(
    () => passkeys.approve("batch-1", of(other), otherSigned),
    /signed for something else/,
  );
  // Once finished it can only report again; the runner runs nothing more.
  passkeys.finish("batch-1", statement, expiresAt);
  assert.equal(passkeys.approve("batch-1", statement, signed), "finished");
  refused(
    () => passkeys.approve("batch-1", of(other), otherSigned),
    /already ran/,
  );
  // An approval that waited too long never starts.
  const late = {
    ...approval,
    id: "batch-3",
    expiresAt: new Date(Date.now() - 1).toISOString(),
  };
  refused(
    () =>
      passkeys.approve("batch-3", of(late), {
        ...phone.sign(of(late)),
        expiresAt: late.expiresAt,
      }),
    /expired/,
  );
  // From another origin, such as a preview, it's refused.
  const fresh = { ...approval, id: "batch-4" };
  refused(
    () =>
      passkeys.approve("batch-4", of(fresh), {
        ...phone.sign(of(fresh), {
          origin: "https://s-1-p-3000.preview.example.com",
        }),
        expiresAt,
      }),
    /not the workbench/,
  );
});

test("a used approval is remembered until it can't run again, and apply/2 batches are forgotten", (t) => {
  const { directory, passkeys } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  const journal = resolve(directory, "passkeys", "journal.json");
  const read = () => JSON.parse(readFileSync(journal, "utf8"));
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const approval: JobApproval = {
    id: "a",
    kind: "write",
    connectionId: "ops-app:p",
    resourceId: "app",
    address: "https://app.example.com/ops",
    items: [
      { index: 0, operation: "settings.set", input: { input: { x: 1 } } },
    ],
    expiresAt,
    assertion: {} as any,
  };
  const statement = statementOf(approval);
  passkeys.approve("a", statement, { ...phone.sign(statement), expiresAt });
  const kept = Date.parse(read()["approval:a"].keepUntil);
  // Seven days past its expiry: as long as apps keep an idempotency key.
  assert.equal(kept, Date.parse(expiresAt) + 7 * 24 * 3600_000);
  // An entry from before workbench-approve/1 goes on the next read.
  writeFileSync(
    journal,
    JSON.stringify({
      ...read(),
      "batch:old": {
        state: "finished",
        statement: "x",
        keepUntil: new Date(Date.now() + 300 * 24 * 3600_000).toISOString(),
      },
    }),
  );
  passkeys.finish("a", statement, expiresAt);
  assert.deepEqual(
    Object.keys(read()).filter((k) => !k.startsWith("passkey:")),
    ["approval:a"],
  );
  assert.equal(read()["approval:a"].state, "finished");
});

test("the application can't pick an owner with no passkeys to enroll one of its own", (t) => {
  const { passkeys } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  // Requests naming another owner reach the same, installation-wide list.
  const intruder = softwarePasskey(origin);
  const r = passkeyRequest("register");
  const outcome = runPasskey(
    "register",
    {
      requestId: r.requestId,
      ownerId: "someone-else",
      expiresAt: r.expiresAt,
      name: "Intruder",
      registration: intruder.register(r.statement),
    },
    passkeys,
  );
  assert.equal(outcome.ok, false);
  assert.match(outcome.error!, /Confirm with a passkey you already have/);
  assert.deepEqual(
    outcome.passkeys.map((p) => p.credentialId),
    [phone.credentialId],
  );
  // Nor can it approve writes with a passkey it never got enrolled.
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const statement = statementOf({
    id: "b",
    kind: "queue",
    connectionId: "ops-app:p",
    resourceId: "app",
    address: "https://app.example.com/ops",
    items: [
      {
        index: 0,
        operation: "decide",
        input: { queue: "q", item: "i", action: "merge" },
      },
    ],
    expiresAt,
    assertion: {} as any,
  });
  refused(
    () =>
      passkeys.approve("b", statement, {
        ...intruder.sign(statement),
        expiresAt,
      }),
    /isn't enrolled/,
  );
});
