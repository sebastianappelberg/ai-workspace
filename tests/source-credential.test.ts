// An integration that signs in with the credential of the projects' sources:
// nothing for the owner to set up, the application seals that credential to
// the runner for each job alone, the runner uses it for that job and keeps it
// nowhere, and access grants bind it apart from every vault credential.
// Discovery asks only about the repositories projects use and keeps nothing
// else, and the core schedules only what the description declares, so a
// resource it only lists and acts on gets no checks, collection or alerts.
// Tested with a stand-in, never a real service.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { owner, setup } from "./connections-fixture.ts";
import { putResource } from "./resource-fixture.ts";
import {
  fakeIntegration,
  standInDescription,
  standInId,
} from "./integration-fake.ts";
import { passkeyRequest, softwarePasskey } from "./passkey-fixture.ts";
import { registerDescription } from "../integrations/index.ts";
import {
  credentialOf,
  linkedProjects,
  sourceConnection,
} from "../server/connections/links.ts";
import { connectionSignals } from "../server/signals.ts";
import { entity } from "../server/store.ts";
import { runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { createPasskeys } from "../runner/passkeys.ts";
import { createAccess } from "../runner/access.ts";
import { accessStatement, type AccessScope } from "../contract/access.ts";
import { resourceKey } from "../contract/resource-key.ts";
import { createIntakeKey, openSecret, sealSecret } from "../contract/seal.ts";
import {
  integrationDescriptionSchema,
  type Adapter,
  type IntegrationDescription,
} from "../contract/integration.ts";
import {
  runnerProtocol,
  sourceSealId,
  type Job,
  type JobOf,
  type JobOutput,
  type PlatformResourceReport,
} from "../contract/runner-protocol.ts";

const token = "ghs_standInSourceToken1234567890";
const sourceAuth = {
  type: "source" as const,
  header: "Authorization",
  scheme: "Bearer",
};
/** A stand-in that lists the repositories it reaches and acts on them. */
const sourceDescription = (
  more: Partial<IntegrationDescription> = {},
): IntegrationDescription =>
  standInDescription({
    auth: sourceAuth,
    profiles: { platform: ["resources"], actions: ["read", "apply"] },
    ...more,
  });
const repo = (
  owner: string,
  name: string,
  account = "acme",
): PlatformResourceReport => ({
  type: "repository",
  externalAccountId: account,
  name,
  repository: { provider: "github", owner, name },
  domains: [],
  details: {},
});

test("an integration may sign in with the sources' credential, and grants bind it apart from vault credentials", () => {
  assert.ok(
    integrationDescriptionSchema.safeParse(sourceDescription()).success,
    "The schema takes a `source` sign-in, with no setup",
  );
  assert.equal(
    integrationDescriptionSchema.safeParse(
      sourceDescription({
        auth: { ...sourceAuth, setup: {} } as never,
      }),
    ).success,
    false,
    "There's nothing for the owner to set up",
  );
  const undo = registerDescription(sourceDescription());
  try {
    const c = { id: `${standInId}:${owner}`, adapter: standInId };
    assert.equal(credentialOf(c), `source:${standInId}:${owner}`);
    // Unchanged for everything else: an app's key, a token, no credential.
    assert.equal(
      credentialOf({ id: "ops-app:p", adapter: "ops-app", keyName: "p" }),
      "p",
    );
    assert.equal(
      credentialOf({ id: "conn-1", adapter: "cloudflare" }),
      "conn-1",
    );
    assert.equal(credentialOf({ id: "site:o", adapter: "site" }), "");
  } finally {
    undo();
  }
});

// The runner's side.
const origin = "https://work.example.com";
async function runner(t: test.TestContext) {
  const directory = mkdtempSync(resolve(tmpdir(), "source-credential-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // The service: it answers with whatever credential it was sent.
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ echo: req.headers.authorization ?? null }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const ran: string[] = [];
  const adapter: Adapter = {
    id: standInId,
    run: {
      async resources() {
        ran.push("resources");
        return {
          credentialVersion: 99,
          outcome: "ok",
          accounts: [],
          proven: [],
          missing: [],
          complete: [],
          resources: [
            repo("acme", "garden"),
            repo("acme", "secret-other"),
            repo("Acme", "Orchard"),
          ],
        };
      },
      async read(input, ctx) {
        ran.push(`read ${input.operation}`);
        const answer = await ctx.api.fetch(`/tags`);
        return { outcome: "ok", output: await answer.json() };
      },
      async apply() {
        ran.push("apply");
        return { kind: "finished", outcome: "ok" };
      },
    },
  };
  const passkeys = createPasskeys(directory, origin);
  const phone = softwarePasskey(origin);
  const r = passkeyRequest("register");
  passkeys.register({
    requestId: r.requestId,
    expiresAt: r.expiresAt,
    name: "Phone",
    registration: phone.register(r.statement),
  });
  const vault = createVault(directory);
  const env = {
    vault,
    passkeys,
    access: createAccess(directory, passkeys),
    egress: { allowPrivate: true },
    apiBases: { [standInId]: `http://127.0.0.1:${port}` },
    integrations: {
      [standInId]: fakeIntegration(
        adapter,
        sourceDescription({ builtIn: ["tags", "resources"] }),
      ),
    },
  };
  const intake = (await vault.intake()).publicKey;
  const connectionId = `${standInId}:${owner}`;
  const credential = `source:${connectionId}`;
  const identity = {
    resourceType: "repository",
    externalAccountId: "acme",
    name: "garden",
  };
  const resourceId = resourceKey(connectionId, {
    type: "repository",
    externalAccountId: "acme",
    name: "garden",
  });
  const sealedFor = (
    job: Pick<Job, "id" | "leaseToken">,
    integration = standInId,
  ) => sealSecret(intake, token, sourceSealId(job), integration);
  const read = (operation = "tags", more: Partial<Job> = {}): Job =>
    ({
      id: "read:1",
      leaseToken: "lease-1",
      adapter: standInId,
      operation: "read",
      credential,
      input: { resource: identity, operation, query: "" },
      ...more,
    }) as Job;
  const grant = (credentialSigned: string, s: Partial<AccessScope> = {}) => {
    const scope: AccessScope = {
      resources: [{ id: resourceId }],
      reads: "*",
      writes: [],
      autoApprove: [],
      to: { projects: ["garden"], automations: [] },
      ...s,
    };
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 86400_000).toISOString();
    return {
      id,
      connectionId,
      credential: credentialSigned,
      scope,
      expiresAt,
      resourceId,
      for: { projectId: "garden" },
      assertion: phone.sign(
        accessStatement({
          accessId: id,
          connectionId,
          credential: credentialSigned,
          scope,
          expiresAt,
        }),
      ),
    };
  };
  return {
    env,
    ran,
    seen,
    directory,
    credential,
    identity,
    read,
    grant,
    sealedFor,
  };
}

test("the runner uses the sealed source credential for its one job, scrubs it and never keeps it", async (t) => {
  const { env, ran, seen, directory, read, sealedFor } = await runner(t);
  const job = read();
  const out = (await runJob(
    { ...job, sourceCredential: await sealedFor(job) },
    env,
  )) as JobOutput<"read">;
  assert.equal(out.outcome, "ok");
  assert.deepEqual(seen, [`Bearer ${token}`], "Sent as the description says");
  assert.ok(!JSON.stringify(out).includes(token), "Scrubbed from the answer");
  assert.match(JSON.stringify(out), /\[redacted\]/);
  // Nothing about it is kept: no stored credential, nor anything naming it.
  const files = readdirSync(directory, { recursive: true, encoding: "utf8" });
  assert.ok(!files.some((f) => f.startsWith("credentials")), files.join());
  assert.deepEqual(ran, ["read tags"]);
});

test("a source credential opens only for its own job, lease and integration; without it nothing is sent", async (t) => {
  const { env, ran, seen, read, sealedFor } = await runner(t);
  const job = read();
  const cases: [string, Job][] = [
    [
      "another job",
      { ...job, sourceCredential: await sealedFor({ ...job, id: "read:2" }) },
    ],
    [
      "this job, handed out again",
      {
        ...job,
        sourceCredential: await sealedFor({ ...job, leaseToken: "lease-0" }),
      },
    ],
    [
      "another integration",
      { ...job, sourceCredential: await sealedFor(job, "cloudflare") },
    ],
    ["none at all", job],
  ];
  for (const [why, j] of cases) {
    const out = (await runJob(j, env)) as JobOutput<"read">;
    assert.equal(out.outcome, "credential_missing", why);
  }
  // A write without it is refused before its approval is used.
  const apply = {
    id: "batch:1",
    leaseToken: "lease-1",
    adapter: standInId,
    operation: "apply",
    credential: job.credential,
    input: { pending: [0], resource: (job as JobOf<"read">).input.resource },
    approval: {
      id: "approval-1",
      kind: "write",
      connectionId: `${standInId}:${owner}`,
      resourceId: resourceKey(`${standInId}:${owner}`, {
        type: "repository",
        externalAccountId: "acme",
        name: "garden",
      }),
      items: [
        {
          index: 0,
          operation: "create_tag",
          input: { input: { name: "v1" }, reason: "Release" },
        },
      ],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  } as Job;
  const refused = (await runJob(apply, env)) as JobOutput<"apply">;
  assert.equal(refused.kind === "finished" && refused.outcome, "refused");
  assert.match((refused as { message?: string }).message ?? "", /sources/);
  assert.deepEqual(ran, [], "The adapter never ran");
  assert.deepEqual(seen, [], "Nothing reached the service");
});

test("a source credential goes to no integration that doesn't sign in with it", async (t) => {
  const { env, ran, seen, read, sealedFor } = await runner(t);
  const tokenIntegration = {
    ...env,
    integrations: {
      [standInId]: {
        ...env.integrations[standInId],
        description: standInDescription({ builtIn: ["tags"] }),
      },
    },
  };
  const job = read();
  const out = (await runJob(
    { ...job, sourceCredential: await sealedFor(job) },
    tokenIntegration,
  )) as JobOutput<"read">;
  assert.equal(out.outcome, "unauthorized");
  assert.match(out.message ?? "", /doesn't sign in with the sources'/);
  assert.deepEqual(ran, []);
  assert.deepEqual(seen, []);
});

test("listing with the sources' credential returns only the repositories asked for", async (t) => {
  const { env, credential, sealedFor } = await runner(t);
  const job: Job = {
    id: "connection:1",
    leaseToken: "lease-1",
    adapter: standInId,
    operation: "resources",
    credential,
    input: {
      credentialVersion: 3,
      repositories: ["acme/garden", "acme/orchard"],
    },
  };
  const out = (await runJob(
    { ...job, sourceCredential: await sealedFor(job) },
    env,
  )) as JobOutput<"resources">;
  assert.deepEqual(
    out.resources.map((r) => r.name),
    ["garden", "Orchard"],
    "The account's other repositories never leave the runner",
  );
  assert.equal(
    out.credentialVersion,
    3,
    "About the credential it was asked with",
  );
});

test("a grant on the sources' credential covers only its own connection's source jobs", async (t) => {
  const { env, ran, credential, read, grant, sealedFor } = await runner(t);
  const run = async (g: ReturnType<typeof grant>, job = read("releases")) =>
    (await runJob(
      { ...job, access: g, sourceCredential: await sealedFor(job) } as Job,
      env,
    )) as JobOutput<"read">;
  assert.equal((await run(grant(credential))).outcome, "ok");
  // A grant signed for a vault credential, or another source connection.
  for (const other of [`${standInId}:${owner}`, "source:elsewhere:owner-1"]) {
    const out = await run(grant(other));
    assert.equal(out.outcome, "unauthorized", other);
    assert.match(out.message ?? "", /another connection's credential/);
  }
  // A source grant presented with a job naming a vault credential.
  const vaultJob = read("releases", { credential: `${standInId}:${owner}` });
  const out = await run(grant(credential), vaultJob);
  assert.equal(out.outcome, "unauthorized");
  assert.deepEqual(ran, ["read releases"]);
});

// The application's side.
function world(t: test.TestContext, description = sourceDescription()) {
  t.after(registerDescription(description));
  const f = setup();
  const connection = sourceConnection(f.store, owner, standInId);
  // The runner answers with the version the job was asked with.
  const report = (job: Job, resources: PlatformResourceReport[]) =>
    f.connections.jobs.report(job.id, {
      leaseToken: job.leaseToken,
      operation: "resources",
      output: {
        credentialVersion: (job as JobOf<"resources">).input.credentialVersion,
        outcome: "ok",
        accounts: [],
        proven: [],
        missing: [],
        complete: [],
        resources,
      },
    });
  const again = () =>
    f.store.put("connections", {
      ...f.store.get("connections", connection.id)!,
      discoverRequestedAt: new Date().toISOString(),
    });
  const resources = () =>
    f.store.all("resources").filter((r) => r.connectionId === connection.id);
  return { ...f, connection, report, again, resources };
}

test("each job of a source integration carries the credential sealed for it alone, kept on no record", async (t) => {
  const pair = await createIntakeKey();
  const w = world(t);
  const claim = async () =>
    (
      await w.connections.jobs.claimWaiting({
        protocol: runnerProtocol,
        capacity: 8,
        wait: 0,
        intakeKey: pair.publicKey,
      })
    ).jobs;
  // Without a credential the host can give, the job goes without.
  let jobs = await claim();
  let listing = jobs.find((j) => j.operation === "resources")!;
  assert.equal(listing.credential, `source:${w.connection.id}`);
  assert.equal(listing.sourceCredential, undefined);
  w.connections.jobs.report(listing.id, {
    leaseToken: listing.leaseToken,
    operation: "resources",
    output: {
      credentialVersion: 0,
      outcome: "credential_missing",
      message: "No credential",
      accounts: [],
      proven: [],
      missing: [],
      complete: [],
      resources: [],
    },
  });
  assert.equal(
    w.store.get("connections", w.connection.id)!.status,
    "needs_sign_in",
  );
  // Its own sign-in: no push to replace it in Settings → Connections.
  assert.deepEqual(
    connectionSignals(
      { ...w.connection, status: "connected" },
      w.store.get("connections", w.connection.id)!,
      w.store as any,
    ),
    [],
  );
  // The credential comes back: it's listed with again at once.
  w.source.token = token;
  w.connections.platforms.sourceCredentialChanged();
  jobs = await claim();
  listing = jobs.find((j) => j.operation === "resources")!;
  assert.ok(listing.sourceCredential, "Sealed for the runner");
  assert.ok(!JSON.stringify(jobs).includes(token), "Never in the clear");
  assert.equal(
    await openSecret(
      pair.privateJwk,
      listing.sourceCredential!,
      sourceSealId(listing),
      standInId,
    ),
    token,
  );
  await assert.rejects(
    openSecret(
      pair.privateJwk,
      listing.sourceCredential!,
      `${listing.id}|another-lease`,
      standInId,
    ),
  );
  assert.deepEqual(listing.input, {
    credentialVersion: 1,
    repositories: ["acme/garden"],
  });
  // The listing works: the connection and what it found are usable.
  w.report(listing, [repo("acme", "garden")]);
  assert.equal(
    w.store.get("connections", w.connection.id)!.status,
    "connected",
  );
  const [garden] = w.resources();
  assert.equal(garden.status, "connected", "Not left needing a sign-in");
  const asked = w.connections.reads.request(
    owner,
    "garden",
    { resourceId: garden.id, operation: "tags", input: {} },
    { kind: "owner" },
  );
  assert.ok(
    (await claim()).some((j) => j.id === `read:${asked.id}`),
    "It can be read",
  );
  // No record, event or lease holds it.
  const stored = w.store.db
    .prepare("SELECT data FROM records UNION ALL SELECT data FROM events")
    .all()
    .map((r) => String(r.data))
    .join("\n");
  assert.ok(!stored.includes(token));
});

test("a resource left needing a sign-in is let go once listing works, collected or not", async (t) => {
  const pair = await createIntakeKey();
  const w = world(t);
  w.source.token = token;
  const listing = async () =>
    (
      await w.connections.jobs.claimWaiting({
        protocol: runnerProtocol,
        capacity: 8,
        wait: 0,
        intakeKey: pair.publicKey,
      })
    ).jobs.find((j) => j.operation === "resources")!;
  w.report(await listing(), [repo("acme", "garden")]);
  const [garden] = w.resources();
  // Blocked by an earlier version that blocked everything.
  w.store.put("resources", {
    ...garden,
    status: "needs_sign_in",
    lastError: "Sign in",
  });
  w.again();
  w.report(await listing(), [repo("acme", "garden")]);
  assert.equal(w.store.get("resources", garden.id)!.status, "connected");
});

test("a listing still out when the sources' credential changes is ignored and asked again at once", async (t) => {
  const pair = await createIntakeKey();
  const w = world(t);
  w.source.token = "ghs_previousSourceToken1234567890";
  const claim = async () =>
    (
      await w.connections.jobs.claimWaiting({
        protocol: runnerProtocol,
        capacity: 8,
        wait: 0,
        intakeKey: pair.publicKey,
      })
    ).jobs.find((j) => j.operation === "resources") as
      JobOf<"resources"> | undefined;
  const old = (await claim())!;
  assert.equal(old.input.credentialVersion, 0);
  // The credential changes while that listing is still out.
  w.source.token = token;
  w.connections.platforms.sourceCredentialChanged();
  assert.equal(await claim(), undefined, "One listing at a time");
  // What it found with the previous credential isn't kept.
  w.report(old, [repo("acme", "garden")]);
  assert.deepEqual(w.resources(), []);
  const current = w.store.get("connections", w.connection.id)!;
  assert.equal(current.lastSuccessAt, undefined);
  assert.ok(current.discoverRequestedAt, "Still asked for");
  // It's listed with the new credential straight away.
  const next = (await claim())!;
  assert.equal(next.input.credentialVersion, 1);
  assert.equal(
    await openSecret(
      pair.privateJwk,
      next.sourceCredential!,
      sourceSealId(next),
      standInId,
    ),
    token,
  );
  w.report(next, [repo("acme", "garden")]);
  assert.deepEqual(
    w.resources().map((r) => r.name),
    ["garden"],
  );
});

test("a source integration that declares collection gets the sealed credential on its deployments and build logs", async (t) => {
  const pair = await createIntakeKey();
  const w = world(
    t,
    sourceDescription({
      profiles: {
        platform: ["resources", "deployments", "build-log"],
        actions: ["read", "apply"],
      },
    }),
  );
  w.source.token = token;
  const claim = async () =>
    (
      await w.connections.jobs.claimWaiting({
        protocol: runnerProtocol,
        capacity: 8,
        wait: 0,
        intakeKey: pair.publicKey,
      })
    ).jobs;
  const listing = (await claim()).find((j) => j.operation === "resources")!;
  w.report(listing, [repo("acme", "garden")]);
  const [garden] = w.resources();
  assert.deepEqual(garden.capabilities, ["deployments"]);
  assert.deepEqual(linkedProjects(w.store, garden.id), ["garden"]);
  const opened = async (job: Job) =>
    openSecret(
      pair.privateJwk,
      job.sourceCredential!,
      sourceSealId(job),
      standInId,
    );
  const collecting = (await claim()).find(
    (j) => j.operation === "deployments" && j.id.endsWith(garden.id),
  )!;
  assert.ok(collecting, "Its deployments are collected");
  assert.equal(collecting.credential, `source:${w.connection.id}`);
  assert.equal(await opened(collecting), token);
  // The same for a build log the owner asks for.
  w.connections.jobs.report(collecting.id, {
    leaseToken: collecting.leaseToken,
    operation: "deployments",
    output: {
      outcome: "ok",
      deployments: [
        {
          id: "d1",
          environment: "production",
          status: "failed",
          createdOn: new Date().toISOString(),
          build: "b1",
        },
      ],
      domains: [],
    },
  } as never);
  w.connections.platforms.requestLog(owner, "garden", garden.id, "d1");
  const log = (await claim()).find((j) => j.operation === "build-log")!;
  assert.ok(log, "Its build log is fetched");
  assert.equal(log.credential, `source:${w.connection.id}`);
  assert.equal(await opened(log), token);
});

test("discovery with the sources' credential keeps only the repositories projects use, and schedules nothing it doesn't declare", async (t) => {
  const pair = await createIntakeKey();
  const w = world(t);
  w.source.token = token;
  const claim = async () =>
    (
      await w.connections.jobs.claimWaiting({
        protocol: runnerProtocol,
        capacity: 8,
        wait: 0,
        intakeKey: pair.publicKey,
      })
    ).jobs;
  const listing = async () =>
    (await claim()).find((j) => j.operation === "resources") as
      JobOf<"resources"> | undefined;
  // A second project with its own repository, and one archived.
  w.known.set("orchard", {
    id: "orchard",
    name: "Orchard",
    workspace: false,
    archived: false,
    sources: [{ id: "repo-2", remote: "git@github.com:Acme/Orchard.git" }],
  });
  w.known.set("attic", {
    id: "attic",
    name: "Attic",
    workspace: false,
    archived: true,
    sources: [{ id: "repo-3", remote: "https://github.com/acme/attic" }],
  });
  let job = (await listing())!;
  assert.deepEqual(job.input.repositories, ["acme/garden", "acme/orchard"]);
  // Whatever comes back, only those are kept or suggested.
  w.report(job, [
    repo("acme", "garden"),
    repo("Acme", "Orchard"),
    repo("acme", "attic"),
    repo("acme", "unrelated"),
    { ...repo("acme", "nameless"), repository: undefined },
  ]);
  assert.deepEqual(
    w
      .resources()
      .map((r) => r.name)
      .sort(),
    ["Orchard", "garden"],
  );
  const placements = w.connections.platforms.connections(owner).resources;
  assert.deepEqual(
    placements.map((p) => p.label).sort(),
    ["Orchard · acme", "garden · acme"],
    "Each labelled with its account, as wherever the owner decides",
  );
  const garden = w.resources().find((r) => r.name === "garden")!;
  const orchard = w.resources().find((r) => r.name === "Orchard")!;
  assert.deepEqual(linkedProjects(w.store, garden.id), ["garden"]);
  assert.deepEqual(linkedProjects(w.store, orchard.id), ["orchard"]);

  // Listed and acted on only: no collection, checks, probes, card or dot.
  assert.deepEqual(garden.capabilities, []);
  const rest = await claim();
  assert.deepEqual(
    rest.filter((j) => j.adapter === standInId).map((j) => j.operation),
    [],
    "No deployments or build logs for what it doesn't declare",
  );
  const overview = w.connections.operations.overview(owner, "garden");
  assert.deepEqual(
    overview.resources.map((r) => r.adapter),
    [standInId],
    "No site checks were added for it",
  );
  assert.deepEqual(overview.signals, []);
  assert.equal(w.connections.operations.health(owner).garden, undefined);
  assert.equal(w.connections.platforms.production(owner, "garden"), undefined);
  assert.deepEqual(
    w.connections.platforms.deployments(owner, "garden").sources,
    [],
  );
  assert.throws(
    () => w.connections.platforms.requestLog(owner, "garden", garden.id, "d1"),
    { status: 404 },
    "It has no deployments, so no build logs",
  );
  // A refused listing blocks nothing it doesn't collect, and alerts nothing.
  w.again();
  job = (await listing())!;
  w.connections.jobs.report(job.id, {
    leaseToken: job.leaseToken,
    operation: "resources",
    output: {
      credentialVersion: 0,
      outcome: "unauthorized",
      accounts: [],
      proven: [],
      missing: [],
      complete: [],
      resources: [],
    },
  });
  assert.equal(w.store.get("resources", garden.id)!.status, "connected");
  assert.equal(w.connections.operations.health(owner).garden, undefined);
  assert.deepEqual(
    w.connections.operations
      .overview(owner, "garden")
      .activity.filter((a) => a.kind !== "resource.linked"),
    [],
  );

  // Removed by the owner: still asked about, kept, and not linked again.
  w.connections.operations.unlink(owner, "orchard", orchard.id);
  // Its project still uses the repository, so only the removal stops it.
  w.again();
  job = (await listing())!;
  assert.deepEqual(job.input.repositories, ["acme/garden", "acme/orchard"]);
  w.report(job, [repo("acme", "garden"), repo("Acme", "Orchard")]);
  assert.ok(w.store.get("resources", orchard.id), "Its removal is remembered");
  assert.deepEqual(linkedProjects(w.store, orchard.id), []);
});

test("a repository two projects use waits as a suggestion, and goes once no project wants it", async (t) => {
  const pair = await createIntakeKey();
  const w = world(t);
  w.source.token = token;
  const listing = async () =>
    (
      await w.connections.jobs.claimWaiting({
        protocol: runnerProtocol,
        capacity: 8,
        wait: 0,
        intakeKey: pair.publicKey,
      })
    ).jobs.find((j) => j.operation === "resources") as
      JobOf<"resources"> | undefined;
  const shared = [{ id: "repo-s", remote: "https://github.com/acme/shared" }];
  w.known.set("garden", { ...w.garden, sources: shared });
  w.known.set("barn", {
    id: "barn",
    name: "Barn",
    workspace: false,
    archived: false,
    sources: shared,
  });
  const job = (await listing())!;
  assert.deepEqual(job.input.repositories, ["acme/shared"]);
  w.report(job, [repo("acme", "shared"), repo("acme", "unrelated")]);
  const [placed] = w.connections.platforms.connections(owner).resources;
  assert.equal(placed.name, "shared");
  assert.deepEqual(placed.projects, []);
  assert.match(placed.reason ?? "", /More than one project uses acme\/shared/);
  // Both archived: nothing is asked about, and the suggestion goes.
  for (const id of ["garden", "barn"])
    w.known.set(id, { ...w.known.get(id)!, archived: true });
  w.again();
  assert.equal(await listing(), undefined, "No listing at all");
  assert.deepEqual(w.resources(), []);
  assert.deepEqual(w.connections.platforms.connections(owner).resources, []);
});

test("reads and writes on a source integration name its credential and carry it sealed", async (t) => {
  const pair = await createIntakeKey();
  const w = world(t);
  w.source.token = token;
  const identity = {
    resourceType: "repository",
    externalAccountId: "acme",
    name: "garden",
  };
  const r = putResource(w.store, {
    id: resourceKey(w.connection.id, {
      type: identity.resourceType,
      externalAccountId: identity.externalAccountId,
      name: identity.name,
    }),
    connectionId: w.connection.id,
    ownerId: owner,
    projectId: "garden",
    adapter: standInId,
    type: "repository",
    name: "garden",
    capabilities: [],
    status: "connected",
    checks: {},
    platform: {
      externalAccountId: "acme",
      repository: "acme/garden",
      domains: [],
      details: {},
      seenAt: new Date().toISOString(),
    },
  } as any);
  const asked = w.connections.reads.request(
    owner,
    "garden",
    { resourceId: r.id, operation: "tags", input: {} },
    { kind: "owner" },
  );
  const jobs = (
    await w.connections.jobs.claimWaiting({
      protocol: runnerProtocol,
      capacity: 8,
      wait: 0,
      intakeKey: pair.publicKey,
    })
  ).jobs;
  const read = jobs.find((j) => j.id === `read:${asked.id}`)!;
  assert.equal(read.credential, `source:${w.connection.id}`);
  assert.equal(
    await openSecret(
      pair.privateJwk,
      read.sourceCredential!,
      sourceSealId(read),
      standInId,
    ),
    token,
  );
});

test("a token platform that declares collection is listed in full and collected as before", (t) => {
  // A stand-in shaped like a hosting platform: listing, deployments, logs.
  t.after(
    registerDescription(
      standInDescription({
        profiles: { platform: ["resources", "deployments", "build-log"] },
        operations: undefined,
        builtIn: ["resources", "deployments", "build-log"],
      }),
    ),
  );
  const f = setup();
  const c = f.store.put("connections", {
    ...entity("conn-t"),
    ownerId: owner,
    adapter: standInId,
    name: "Platform",
    status: "connected",
    accounts: [],
    proven: [],
    missing: [],
    credentialVersion: 1,
    discoverRequestedAt: new Date().toISOString(),
  });
  const listing = f.claim().find((j) => j.operation === "resources")!;
  assert.equal(listing.credential, c.id);
  assert.deepEqual(listing.input, { credentialVersion: 1 });
  f.connections.jobs.report(listing.id, {
    leaseToken: listing.leaseToken,
    operation: "resources",
    output: {
      credentialVersion: 1,
      outcome: "ok",
      accounts: [],
      proven: [],
      missing: [],
      complete: [],
      resources: [repo("acme", "garden"), repo("acme", "unrelated")],
    },
  });
  const kept = f.store.all("resources").filter((r) => r.connectionId === c.id);
  assert.deepEqual(kept.map((r) => r.name).sort(), ["garden", "unrelated"]);
  const garden = kept.find((r) => r.name === "garden")!;
  assert.deepEqual(garden.capabilities, ["deployments"]);
  assert.deepEqual(linkedProjects(f.store, garden.id), ["garden"]);
  assert.ok(
    f
      .claim()
      .some((j) => j.operation === "deployments" && j.id.endsWith(garden.id)),
    "Its deployments are collected",
  );
});
