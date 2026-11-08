// The runner's passkey checks: what it accepts, and everything it refuses.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createPasskeys, PasskeyRefused } from "../server/runner-passkeys.ts";
import { runPasskey } from "../server/runner-core.ts";
import { applyStatement } from "../shared/operations.ts";
import { bodyHash } from "../docs/operations/check.mjs";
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
  const blind = createPasskeys(mkdtempSync(resolve(tmpdir(), "passkeys-")));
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

test("a batch approval runs once: a restart resumes it, a replay is refused", (t) => {
  const { passkeys } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  // Each request by its path and the hash of its exact body; "leave" sends
  // nothing, so the browser doesn't list it.
  const request = (index: number, path: string, body: string) => ({
    index,
    path,
    bdh: bodyHash(body),
  });
  const merge = request(
    0,
    "/queues/duplicates/items/pair-1/actions/merge",
    '{"reason":"Same"}',
  );
  const reject = request(
    2,
    "/queues/duplicates/items/pair-3/actions/reject",
    "{}",
  );
  const batch = {
    batchId: "batch-1",
    baseUrl: "https://app.example.com/ops",
    items: [merge, reject],
    expiresAt,
  };
  const statement = applyStatement(batch);
  assert.ok(!statement.includes("pair-2"));
  assert.match(statement, /"format":"workbench-apply\/2"/);
  const approval = { ...phone.sign(statement), expiresAt };
  // Any change to what would run fails the signature: another action, another
  // body for the same action, another address, batch or request.
  for (const changed of [
    {
      ...batch,
      items: [
        request(0, "/queues/duplicates/items/pair-1/actions/reject", "{}"),
        reject,
      ],
    },
    {
      ...batch,
      items: [
        request(
          0,
          "/queues/duplicates/items/pair-1/actions/merge",
          '{"reason":"Changed"}',
        ),
        reject,
      ],
    },
    { ...batch, baseUrl: "https://elsewhere.example.com/ops" },
    { ...batch, batchId: "batch-2" },
    { ...batch, sealKey: "x".repeat(43) },
    {
      ...batch,
      items: [
        ...batch.items,
        request(3, "/operations/accounts.delete", '{"input":{"account":1}}'),
      ],
    },
  ])
    refused(
      () =>
        passkeys.approve(changed.batchId, applyStatement(changed), approval),
      /something else/,
    );
  assert.equal(passkeys.approve("batch-1", statement, approval), "start");
  // A restart picks the same batch up again with no second prompt.
  assert.equal(passkeys.approve("batch-1", statement, approval), "resume");
  // Another statement for the same batch, even one the owner signed, isn't it.
  const other = {
    ...batch,
    expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
  };
  const otherApproval = {
    ...phone.sign(applyStatement(other)),
    expiresAt: other.expiresAt,
  };
  refused(
    () => passkeys.approve("batch-1", applyStatement(other), otherApproval),
    /approved for something else/,
  );
  // Once finished it can only report again; the runner sends nothing more.
  passkeys.finish("batch-1", statement);
  assert.equal(passkeys.approve("batch-1", statement, approval), "finished");
  refused(
    () => passkeys.approve("batch-1", applyStatement(other), otherApproval),
    /already ran/,
  );
  // An approval that waited too long never starts.
  const late = {
    ...batch,
    batchId: "batch-3",
    expiresAt: new Date(Date.now() - 1).toISOString(),
  };
  refused(
    () =>
      passkeys.approve("batch-3", applyStatement(late), {
        ...phone.sign(applyStatement(late)),
        expiresAt: late.expiresAt,
      }),
    /expired/,
  );
  // From another origin, such as a preview, it's refused.
  const fresh = { ...batch, batchId: "batch-4" };
  refused(
    () =>
      passkeys.approve("batch-4", applyStatement(fresh), {
        ...phone.sign(applyStatement(fresh), {
          origin: "https://s-1-p-3000.preview.example.com",
        }),
        expiresAt,
      }),
    /not the workbench/,
  );
});

test("the application can't pick an owner with no passkeys to enroll one of its own", (t) => {
  const { passkeys } = setup(t);
  const phone = softwarePasskey(origin);
  enroll(passkeys, phone);
  // Requests naming another owner reach the same, installation-wide list.
  const intruder = softwarePasskey(origin);
  const r = passkeyRequest("register");
  const outcome = runPasskey(
    {
      kind: "passkey",
      requestId: r.requestId,
      leaseToken: "lease",
      ownerId: "someone-else",
      action: "register",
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
  // Nor can it approve a batch with a passkey it never got enrolled.
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const statement = applyStatement({
    batchId: "b",
    baseUrl: "https://app.example.com/ops",
    items: [
      {
        index: 0,
        path: "/queues/q/items/i/actions/merge",
        bdh: bodyHash("{}"),
      },
    ],
    expiresAt,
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
