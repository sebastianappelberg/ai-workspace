// The runner's approvals, for every adapter: a write runs only with an unused,
// unexpired passkey approval covering exactly what runs (rule 3), and at most
// once (rule 6), before the adapter is asked to do anything.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { createPasskeys } from "../runner/passkeys.ts";
import { statementOf } from "../runner/approvals.ts";
import type { Adapter } from "../contract/integration.ts";
import { fakeIntegration } from "./integration-fake.ts";
import type {
  Job,
  JobApproval,
  JobOutput,
} from "../contract/runner-protocol.ts";
import { passkeyRequest, softwarePasskey } from "./passkey-fixture.ts";

const origin = "https://work.example.com";
function setup(t: test.TestContext) {
  const directory = mkdtempSync(resolve(tmpdir(), "approvals-"));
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
  // An adapter that isn't an app: it records what it was asked to run.
  const ran: { index: number; input: unknown }[] = [];
  const fake: Adapter = {
    id: "fake",
    run: {
      async apply(input, ctx) {
        for (const index of input.pending) {
          const item = ctx.approval!.items.find((x) => x.index === index)!;
          ran.push({ index, input: item.input });
          await ctx.report({ kind: "item", index, status: "done" });
        }
        return { kind: "finished", outcome: "ok" };
      },
    },
  };
  const reports: JobOutput[] = [];
  const env = {
    vault: createVault(directory),
    passkeys,
    egress: {},
    integrations: { fake: fakeIntegration(fake) },
    report: async (o: JobOutput) => void reports.push(o),
  };
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const unsigned: Omit<JobApproval, "assertion"> = {
    id: "approval-1",
    kind: "write",
    connectionId: "conn",
    resourceId: "res",
    // Every write names where it goes: here an app's address.
    address: "https://app.example.com",
    items: [
      { index: 0, operation: "send", input: { to: "a@example.com" } },
      { index: 1, operation: "send", input: { to: "b@example.com" } },
    ],
    expiresAt,
  };
  const sign = (a: Omit<JobApproval, "assertion">): JobApproval => ({
    ...a,
    assertion: phone.sign(statementOf({ ...a, assertion: {} as never })),
  });
  const job = (approval?: JobApproval, pending = [0, 1]): Job => ({
    id: "job",
    leaseToken: "lease",
    adapter: "fake",
    operation: "apply",
    input: { pending },
    ...(approval && { approval }),
  });
  return { env, ran, reports, unsigned, sign, job };
}

test("a write runs only under a passkey approval of exactly what runs, for any adapter", async (t) => {
  const { env, ran, unsigned, sign, job } = setup(t);
  const refused = async (j: Job, message: RegExp) => {
    const out = (await runJob(j, env)) as JobOutput<"apply">;
    assert.equal(out.kind, "finished");
    assert.equal(out.kind === "finished" && out.outcome, "refused");
    assert.match((out as { message?: string }).message ?? "", message);
  };
  await refused(job(), /Nothing approved this/);
  const approval = sign(unsigned);
  // An input changed after signing, or an item the owner didn't sign.
  await refused(
    job({
      ...approval,
      items: [
        { ...approval.items[0], input: { to: "evil@example.com" } },
        approval.items[1],
      ],
    }),
    /something else/,
  );
  await refused(job(approval, [0, 1, 2]), /not approved/);
  assert.equal(ran.length, 0, "Nothing ran");
  // An approval isn't something a read can carry.
  await assert.rejects(
    runJob(
      { ...job(approval), operation: "probe", input: { url: "x" } } as Job,
      env,
    ),
    /doesn't run under an approval/,
  );
  // Signed as it runs: each item once, then it can only report again.
  assert.deepEqual(await runJob(job(approval), env), {
    kind: "finished",
    outcome: "ok",
  });
  assert.deepEqual(
    ran.map((r) => r.index),
    [0, 1],
  );
  assert.deepEqual(await runJob(job(approval, []), env), {
    kind: "finished",
    outcome: "ok",
  });
  await refused(job(approval, [1]), /already ran/);
  assert.equal(ran.length, 2, "Nothing ran twice");
});

test("an approval interrupted before it finished resumes with no second prompt", async (t) => {
  const { env, ran, unsigned, sign, job } = setup(t);
  const approval = sign(unsigned);
  const fake = env.integrations.fake.adapter.run.apply!;
  // The first run loses its lease after one item.
  env.integrations.fake.adapter.run.apply = async (_input, ctx) => {
    const item = ctx.approval!.items[0];
    ran.push({ index: item.index, input: item.input });
    throw new Error("The lease is no longer valid");
  };
  await assert.rejects(runJob(job(approval), env), /lease/);
  env.integrations.fake.adapter.run.apply = fake;
  // The application hands out what's still pending, under the same signature.
  assert.deepEqual(await runJob(job(approval, [1]), env), {
    kind: "finished",
    outcome: "ok",
  });
  assert.deepEqual(
    ran.map((r) => r.index),
    [0, 1],
  );
});
