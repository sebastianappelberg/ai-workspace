// The runner's jobs, as the application hands them out: a waiting claim
// answers as soon as there's work, and each report is checked against its
// operation before it reaches the record the job is about.
import test from "node:test";
import assert from "node:assert/strict";
import { runnerProtocol } from "../contract/runner-protocol.ts";
import { owner, setup } from "./connections-fixture.ts";
const claim = { protocol: runnerProtocol, capacity: 4 };
/** The project's repository, listed with the sources' credential, goes first. */
function listed(t: ReturnType<typeof setup>) {
  const [listing] = t.connections.jobs.claim(claim);
  assert.equal(listing?.operation, "resources");
}

test("a waiting claim answers as soon as something asks for work", async () => {
  const t = setup();
  listed(t);
  const { jobs, operations } = t.connections;
  const started = Date.now();
  const waiting = jobs.claimWaiting({ ...claim, wait: 15_000 });
  await new Promise((done) => setTimeout(done, 50));
  operations.addProbe(owner, "garden", { url: "https://garden.example/" });
  const { jobs: found } = await waiting;
  assert.equal(found.length, 1);
  assert.equal(found[0].adapter, "site");
  assert.equal(found[0].operation, "probe");
  assert.deepEqual(found[0].input, { url: "https://garden.example/" });
  assert.ok(Date.now() - started < 2_000, "It didn't wait out its time");
  // Nothing to do: it waits, and answers nothing once its time is up.
  const empty = Date.now();
  assert.deepEqual(await jobs.claimWaiting({ ...claim, wait: 300 }), {
    jobs: [],
  });
  assert.ok(Date.now() - empty >= 250);
  // A runner that went away takes nothing.
  const gone = new AbortController();
  const abandoned = jobs.claimWaiting({ ...claim, wait: 15_000 }, gone.signal);
  gone.abort();
  assert.deepEqual(await abandoned, { jobs: [] });
});

test("a report is checked against its operation before it's applied", async () => {
  const t = setup();
  listed(t);
  const { jobs, operations } = t.connections;
  const probe = operations.addProbe(owner, "garden", {
    url: "https://garden.example/",
  });
  const [job] = jobs.claim(claim);
  assert.equal(job.id, `resource:${probe.id}`);
  const report =
    (operation: string, output: unknown, leaseToken = job.leaseToken) =>
    () =>
      jobs.report(job.id, { leaseToken, operation, output });
  // An operation this kind of job doesn't have.
  assert.throws(report("connect", { ok: true }), /doesn't report connect/);
  // An output its operation's schema refuses.
  assert.throws(report("probe", { ok: "yes" }), /doesn't match its schema/);
  // Another lease's.
  assert.throws(report("probe", { ok: true }, "stale"), /lease/);
  assert.throws(() => jobs.renew("nothing:1", job.leaseToken), /Job not found/);
  assert.deepEqual(report("probe", { ok: true, status: 200 })(), { ok: true });
  assert.equal(
    t.store.get("resources", probe.id)?.leaseToken,
    undefined,
    "Its lease is released",
  );
});
