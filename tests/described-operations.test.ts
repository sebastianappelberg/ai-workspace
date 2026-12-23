// An integration that lists its own reads and writes in its description:
// they're its resources' catalogue wherever an app's would be, so reading,
// proposing, applying with a passkey, access grants, running on their own and
// reporting back all take the same path, with the resource's identity in
// place of an app's address. Tested with a stand-in, registered for the test.
import test from "node:test";
import assert from "node:assert/strict";
import { owner, setup } from "./connections-fixture.ts";
import { putResource } from "./resource-fixture.ts";
import { standInDescription, standInId } from "./integration-fake.ts";
import { registerDescription } from "../integrations/index.ts";
import { entity } from "../server/store.ts";
import { resourceKey } from "../contract/resource-key.ts";
import {
  accessResourcesMax,
  accessResourcesNone,
  accessResourcesProblem,
  accessResourcesTooMany,
  linkedResources,
  distinctLabels,
  scopeSentences,
  scopeWords,
  type AccessScope,
} from "../contract/access.ts";
import type { Job, JobOf } from "../contract/runner-protocol.ts";
import type { HostOrigin } from "../contract/records.ts";
import { catalogueStamp, destinationOf } from "../contract/operations.ts";

const assertion = {
  credentialId: "cred",
  clientDataJSON: "data",
  authenticatorData: "auth",
  signature: "sig",
};
const soon = () => new Date(Date.now() + 5 * 60_000).toISOString();
const later = (days: number) =>
  new Date(Date.now() + days * 24 * 3600_000).toISOString();
const proposer: HostOrigin = { kind: "automation", automationId: "nightly" };

function world(t: test.TestContext) {
  t.after(registerDescription(standInDescription()));
  const f = setup();
  const connection = f.store.put("connections", {
    ...entity("conn-s"),
    ownerId: owner,
    adapter: standInId,
    name: "Stand-in",
    status: "connected",
    accounts: [{ id: "acme", name: "Acme" }],
    proven: [],
    missing: [],
    credentialVersion: 1,
  });
  const identity = {
    resourceType: "repository",
    externalAccountId: "acme",
    name: "garden",
  };
  const repo = putResource(f.store, {
    id: resourceKey(connection.id, {
      type: identity.resourceType,
      externalAccountId: identity.externalAccountId,
      name: identity.name,
    }),
    connectionId: connection.id,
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
      domains: [],
      details: {},
      seenAt: new Date().toISOString(),
    },
  } as any);
  f.automations.set("nightly", {
    id: "nightly",
    name: "Nightly",
    projectId: "garden",
    enabled: true,
    grant: "build",
  });
  // Jobs claimed and not yet taken, as a runner holds them.
  const held: Job[] = [];
  const take = (id: string) => {
    held.push(...f.claim());
    const found = held.filter((j) => j.id === id);
    for (const j of found) held.splice(held.indexOf(j), 1);
    return found[0];
  };
  const { batches, access, jobs } = f.connections;
  const propose = (
    items: { operation: string; input: Record<string, unknown> }[],
    auto?: { projectId: string },
    resourceId?: string,
  ) =>
    batches.proposeOperations(
      owner,
      "garden",
      {
        ...(resourceId && { resourceId }),
        requestId: crypto.randomUUID(),
        items: items.map((i) => ({ ...i, reason: "Release" })),
      },
      proposer,
      auto,
    );
  const grant = (s: Partial<AccessScope> = {}) => {
    const g = access.grant(owner, connection.id, {
      id: crypto.randomUUID(),
      scope: {
        resources: [{ id: repo.id }],
        reads: "*",
        writes: ["create_tag"],
        autoApprove: ["create_tag"],
        to: { projects: ["garden"], automations: [] },
        ...s,
      },
      expiresAt: later(90),
      assertion,
    });
    const job = take(`access:${g.id}`)!;
    jobs.report(job.id, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output: { ok: true },
    });
    return access.get(owner, g.id);
  };
  return { ...f, connection, repo, identity, take, propose, grant };
}

test("an integration's listed operations are its resources' catalogue, for the owner, agents and access", (t) => {
  const w = world(t);
  const { operations, access } = w.connections;
  const [listed] = operations.catalogues(owner, "garden");
  assert.equal(listed.resourceId, w.repo.id);
  assert.equal(listed.state, "live");
  assert.equal(listed.described, true);
  assert.equal(listed.okAt, undefined, "Never read, so never stale");
  assert.deepEqual(
    listed.operations.map((o) => o.id),
    ["tags", "releases", "create_tag", "delete_tag"],
  );
  assert.deepEqual(
    operations.overview(owner, "garden").catalogues.map((c) => c.resourceId),
    [w.repo.id],
  );
  // A paused resource can't be acted on, as an app's catalogue says.
  w.store.put("resources", { ...w.repo, status: "paused" });
  assert.equal(operations.catalogues(owner, "garden")[0].state, "paused");
  w.store.put("resources", w.repo);

  // Access offers what it lists, and says which writes always ask.
  const offered = access
    .overview(owner)
    .connections.find((c) => c.id === w.connection.id)!;
  assert.deepEqual(
    offered.reads.map((r) => r.id),
    ["tags", "releases"],
  );
  assert.deepEqual(offered.writes, [
    { id: "create_tag", title: "Create tag" },
    {
      id: "delete_tag",
      title: "Delete tag",
      alwaysAsks: "Destructive: always asks you",
    },
  ]);
  // A grant can't let a destructive one run on its own.
  assert.throws(
    () =>
      w.grant({
        writes: ["delete_tag"],
        autoApprove: ["delete_tag"],
      }),
    /"delete_tag" can't run without asking: Destructive/,
  );
});

test("a listed read runs on the runner for the resource's identity, checked against the description", (t) => {
  const w = world(t);
  const { reads, jobs } = w.connections;
  const ask = (operation: string, input: Record<string, unknown> = {}) =>
    reads.request(owner, "garden", { operation, input }, { kind: "owner" });
  assert.throws(() => ask("tags", { limit: "many" }), { status: 422 });
  assert.throws(() => ask("create_tag"), /is a write: propose it instead/);
  assert.throws(() => ask("secrets"), { status: 404 });
  // Not built in: only under access, asked for by name.
  assert.throws(() => ask("releases"), /Nothing grants access to read/);

  const r = ask("tags", { limit: 3 });
  const job = w.take(`read:${r.id}`) as JobOf<"read">;
  assert.ok(job, "Queued for the runner");
  assert.equal(job.adapter, standInId);
  assert.equal(job.access, undefined, "Built in");
  assert.deepEqual(job.input, {
    resource: w.identity,
    operation: "tags",
    query: "limit=3",
    input: { limit: 3 },
  });
  jobs.report(job.id, {
    leaseToken: job.leaseToken,
    operation: "read",
    output: { outcome: "ok", output: { tags: ["v1.0"] } },
  });
  assert.deepEqual(reads.get(owner, r.id).output, { tags: ["v1.0"] });

  // Under a grant, it carries the grant to the runner.
  const g = w.grant();
  const under = ask("releases");
  const guarded = w.take(`read:${under.id}`)!;
  assert.equal(guarded.access?.id, g.id);
  assert.equal(guarded.access?.resourceId, w.repo.id);
});

test("a listed write is proposed, applied with a passkey, sent for the signed resource and reported back", (t) => {
  const w = world(t);
  const { batches, jobs } = w.connections;
  assert.throws(
    () => w.propose([{ operation: "tags", input: {} }]),
    /is a read: run it instead/,
  );
  assert.throws(() => w.propose([{ operation: "create_tag", input: {} }]), {
    status: 422,
  });
  const b = w.propose([{ operation: "create_tag", input: { name: "v1.0" } }]);
  assert.equal(b.status, "proposed");
  assert.equal(b.baseUrl, undefined, "A platform resource has no address");
  assert.equal(b.resourceId, w.repo.id);
  assert.equal(b.items[0].destructive, false);

  batches.apply(owner, b.id, {
    expiresAt: soon(),
    assertion,
    inputs: [{ input: { name: "v1.0" }, reason: "Release" }],
  });
  const job = w.take(`batch:${b.id}`) as JobOf<"apply">;
  assert.ok(job);
  // The resource it's for, by what names it: the runner checks this makes
  // the resource id the passkey signed.
  assert.deepEqual(job.input.resource, w.identity);
  assert.equal(job.approval?.resourceId, w.repo.id);
  assert.equal(job.approval?.connectionId, w.connection.id);
  assert.equal(job.approval?.address, undefined);
  assert.deepEqual(job.approval?.items, [
    {
      index: 0,
      operation: "create_tag",
      input: { input: { name: "v1.0" }, reason: "Release" },
    },
  ]);
  for (const output of [
    { kind: "item", index: 0, status: "done" },
    { kind: "finished", outcome: "ok" },
  ] as const)
    jobs.report(job.id, {
      leaseToken: job.leaseToken,
      operation: "apply",
      output,
    });
  assert.equal(w.store.require("approvals", b.id).status, "done");
  assert.equal(w.reported.length, 1, "Reported back to the proposing work");
  assert.deepEqual(w.reported[0].origin, proposer);
});

test("a listed write runs on its own only when access lets it and its description says it isn't destructive", (t) => {
  const w = world(t);
  const g = w.grant();
  const mine = { projectId: "garden" };
  const ran = w.propose(
    [{ operation: "create_tag", input: { name: "v1.1" } }],
    mine,
  );
  assert.equal(ran.status, "approved");
  const job = w.take(`batch:${ran.id}`) as JobOf<"apply">;
  assert.equal(job.approval?.assertion, undefined, "No passkey");
  assert.equal(job.access?.id, g.id);
  assert.deepEqual(job.input.resource, w.identity);
  // Destructive: it waits for the owner's passkey.
  assert.equal(
    w.propose([{ operation: "delete_tag", input: { name: "v1.0" } }], mine)
      .status,
    "proposed",
  );
});

test("with several resources offering an operation, nothing is sent to a guess, and each is labelled by its account's id wherever the owner decides", (t) => {
  const w = world(t);
  const { operations, reads, access, approvals, platforms } = w.connections;
  // The same repository name, in another account of the same connection
  // that shows the same display name: only the accounts' ids differ.
  const repo = w.store.put("resources", {
    ...w.repo,
    platform: { ...w.repo.platform!, externalAccountName: "Acme" },
  });
  const other = putResource(w.store, {
    ...repo,
    projectId: "garden",
    id: resourceKey(w.connection.id, {
      type: "repository",
      externalAccountId: "acme-2",
      name: "garden",
    }),
    platform: { ...repo.platform!, externalAccountId: "acme-2" },
  });
  const labels = {
    [repo.id]: "garden · Acme (acme)",
    [other.id]: "garden · Acme (acme-2)",
  };
  const labelled = (list: { id: string; name: string }[]) =>
    Object.fromEntries(
      list.filter((x) => x.id in labels).map((x) => [x.id, x.name]),
    );
  // The Actions forms' headings.
  assert.deepEqual(
    labelled(
      operations
        .catalogues(owner, "garden")
        .map((c) => ({ id: c.resourceId, name: c.name })),
    ),
    labels,
  );
  // The Access editor's resources, which its grant summaries name them by.
  assert.deepEqual(
    labelled(
      access.overview(owner).connections.find((c) => c.id === w.connection.id)!
        .resources,
    ),
    labels,
  );
  // Linking a platform resource to a project.
  assert.deepEqual(
    labelled(
      platforms
        .connections(owner)
        .resources.map((r) => ({ id: r.resourceId, name: r.label })),
    ),
    labels,
  );
  // Unnamed, neither a read, a proposal nor one a grant would let run is
  // sent anywhere: the answer says which to name.
  const ambiguous = {
    status: 409,
    message: new RegExp(`Several connections.*${other.id}.*resourceId`),
  };
  assert.throws(
    () =>
      reads.request(
        owner,
        "garden",
        { operation: "tags", input: {} },
        { kind: "owner" },
      ),
    ambiguous,
  );
  w.grant();
  assert.throws(
    () =>
      w.propose([{ operation: "create_tag", input: { name: "v2.0" } }], {
        projectId: "garden",
      }),
    ambiguous,
  );
  assert.equal(
    w.store.list("approvals").filter((a) => a.kind === "write").length,
    0,
  );
  // Named, it goes there, and says where.
  const r = reads.request(
    owner,
    "garden",
    { resourceId: other.id, operation: "tags", input: {} },
    { kind: "owner" },
  );
  const read = w.take(`read:${r.id}`) as JobOf<"read">;
  assert.equal(read.input.resource?.externalAccountId, "acme-2");
  assert.equal(r.resourceName, labels[other.id]);
  const b = w.propose(
    [{ operation: "create_tag", input: { name: "v2.0" } }],
    undefined,
    other.id,
  );
  assert.equal(b.resourceId, other.id);
  // The batch card and its passkey confirmation, and the inbox.
  assert.equal(b.resourceName, labels[other.id]);
  assert.equal(
    approvals.get(owner, b.id)?.title,
    `Create tag on ${labels[other.id]}`,
  );
  // Work asking for access to one of them: the inbox names it as signed.
  const asked = access.request(
    owner,
    "garden",
    {
      connectionId: w.connection.id,
      resourceIds: [other.id],
      reads: ["tags"],
      reason: "Release notes",
    },
    { projectId: "garden" },
  );
  assert.ok(
    approvals
      .get(owner, asked.id)
      ?.items.some((i) => i.label === `Resources: ${labels[other.id]}`),
  );
});

test("a resource's label tells accounts apart by id, and a swapped described resource reloads the Actions", () => {
  const platform = (
    externalAccountId: string,
    externalAccountName?: string,
  ) => ({
    externalAccountId,
    ...(externalAccountName !== undefined && { externalAccountName }),
    domains: [],
    details: {},
    seenAt: "",
  });
  const one = [{ type: "repository", name: "Repository" }];
  const two = [
    { type: "pages-project", name: "Pages project" },
    { type: "worker", name: "Worker" },
  ];
  const label = (
    p?: ReturnType<typeof platform>,
    types: { type: string; name: string }[] = one,
    type = types[0].type,
  ) =>
    destinationOf(
      { name: "garden", type, ...(p && { platform: p }) } as never,
      types,
    );
  assert.equal(label(), "garden", "An app is its name");
  assert.equal(label(platform("acme")), "garden · acme");
  assert.equal(label(platform("acme", "  ")), "garden · acme");
  assert.equal(label(platform("acme", "acme")), "garden · acme");
  assert.notEqual(label(platform("1", "Acme")), label(platform("2", "Acme")));
  // With more than one type in its description, the type's name is in it.
  assert.equal(
    label(platform("acme-2", "Acme"), two, "worker"),
    "garden (Worker) · Acme (acme-2)",
  );
  assert.equal(
    label(platform("acme-2", "Acme"), two, "pages-project"),
    "garden (Pages project) · Acme (acme-2)",
  );
  // Described catalogues have no read time: the resource alone changes.
  assert.notEqual(
    catalogueStamp([{ resourceId: "res-a" }]),
    catalogueStamp([{ resourceId: "res-b" }]),
  );
});

test("two resources of one name and account, of different types, are labelled by type wherever the owner decides", (t) => {
  const w = world(t);
  const { operations, reads, access, approvals, platforms } = w.connections;
  // A service with two resource types, told apart only by its description.
  const id = "stand-in-pages";
  t.after(
    registerDescription(
      standInDescription({
        id,
        name: "Pages stand-in",
        resources: [
          { type: "pages-project", name: "Pages project" },
          { type: "worker", name: "Worker" },
        ],
      }),
    ),
  );
  const connection = w.store.put("connections", {
    ...entity("conn-p"),
    ownerId: owner,
    adapter: id,
    name: "Pages stand-in",
    status: "connected",
    accounts: [{ id: "acme-2", name: "Acme" }],
    proven: [],
    missing: [],
    credentialVersion: 1,
  });
  const make = (type: string) =>
    putResource(w.store, {
      id: resourceKey(connection.id, {
        type,
        externalAccountId: "acme-2",
        name: "garden",
      }),
      connectionId: connection.id,
      ownerId: owner,
      projectId: "garden",
      adapter: id,
      type,
      name: "garden",
      capabilities: [],
      status: "connected",
      checks: {},
      platform: {
        externalAccountId: "acme-2",
        externalAccountName: "Acme",
        domains: [],
        details: {},
        seenAt: new Date().toISOString(),
      },
    } as any);
  const pages = make("pages-project");
  const worker = make("worker");
  const labels = {
    [pages.id]: "garden (Pages project) · Acme (acme-2)",
    [worker.id]: "garden (Worker) · Acme (acme-2)",
  };
  const labelled = (list: { id: string; name: string }[]) =>
    Object.fromEntries(
      list.filter((x) => x.id in labels).map((x) => [x.id, x.name]),
    );
  assert.deepEqual(
    labelled(
      operations
        .catalogues(owner, "garden")
        .map((c) => ({ id: c.resourceId, name: c.name })),
    ),
    labels,
  );
  assert.deepEqual(
    labelled(
      access.overview(owner).connections.find((c) => c.id === connection.id)!
        .resources,
    ),
    labels,
  );
  assert.deepEqual(
    labelled(
      platforms
        .connections(owner)
        .resources.map((r) => ({ id: r.resourceId, name: r.label })),
    ),
    labels,
  );
  // The single-type stand-in's repository keeps its label without a type.
  assert.equal(
    operations
      .catalogues(owner, "garden")
      .find((c) => c.resourceId === w.repo.id)?.name,
    "garden · acme",
  );
  const r = reads.request(
    owner,
    "garden",
    { resourceId: worker.id, operation: "tags", input: {} },
    { kind: "owner" },
  );
  assert.equal(r.resourceName, labels[worker.id]);
  const b = w.connections.batches.proposeOperations(
    owner,
    "garden",
    {
      resourceId: worker.id,
      requestId: crypto.randomUUID(),
      items: [
        { operation: "create_tag", input: { name: "v3.0" }, reason: "Release" },
      ],
    },
    proposer,
  );
  assert.equal(b.resourceName, labels[worker.id]);
  assert.equal(
    approvals.get(owner, b.id)?.title,
    `Create tag on ${labels[worker.id]}`,
  );
});

test("a scope reads as sentences: who, what and where, and which writes ask", () => {
  const sentences = (scope: Partial<AccessScope>, most?: number) =>
    scopeSentences(
      {
        resources: [{ id: "a" }],
        reads: "*",
        writes: [],
        autoApprove: [],
        to: { projects: "*", automations: [] },
        ...scope,
      },
      {
        connection: "GitHub",
        resource: (id) => `repo ${id}`,
        project: (id) => `project ${id}`,
        automation: (id) => `run ${id}`,
        operation: (id) => `do ${id}`,
      },
      most,
    );
  assert.deepEqual(sentences({}), [
    "Work in all projects can read everything on “repo a”.",
  ]);
  assert.deepEqual(
    sentences({
      resources: "*",
      reads: [],
      writes: ["x", "y"],
      autoApprove: ["y"],
      to: { projects: ["p", "q"], automations: ["n"] },
    }),
    [
      "Work in “project p” and “project q”, and the automation “run n” can make changes on all of GitHub, including anything added later.",
      "Asks you each time: “do x”.",
      "Runs without asking: “do y”.",
    ],
  );
  // Every one is named, so two scopes never read the same.
  const over = (...ids: string[]) => ({ resources: ids.map((id) => ({ id })) });
  assert.deepEqual(sentences(over("a", "b", "c", "d", "e")), [
    "Work in all projects can read everything on “repo a”, “repo b”, “repo c”, “repo d” and “repo e”.",
  ]);
  assert.notDeepEqual(
    sentences(over("a", "b", "c", "d", "e")),
    sentences(over("a", "b", "c", "d", "f")),
  );
  // One whose name reads as several is told apart by its quotes.
  assert.equal(
    sentences({ writes: ["stop and do start"] })[1],
    "Asks you each time: “do stop and do start”.",
  );
  assert.equal(
    sentences({ writes: ["stop", "start"] })[1],
    "Asks you each time: “do stop” and “do start”.",
  );
  // Shortened, the rest are counted.
  assert.deepEqual(sentences(over("a", "b", "c", "d", "e"), 3), [
    "Work in all projects can read everything on “repo a”, “repo b”, “repo c” and 2 more.",
  ]);
});

test("no two scopes read the same, whatever the things they cover are called", () => {
  // Names that pass for the sentence's own words, or for several names.
  const names = distinctLabels(
    ["everything", "all projects", "a", "a” and “b", 'a" and "b'].map(
      (name, i) => ({ id: `id${i}`, name }),
    ),
  );
  const name = (id: string) => names.get(id)!;
  const some = [...names.keys()].flatMap((a, i, all) => [
    [a],
    ...all.slice(i + 1).map((b) => [a, b]),
  ]);
  const seen = new Map<string, string>();
  for (const reads of ["*" as const, ...some])
    for (const resources of ["*" as const, ...some])
      for (const projects of ["*" as const, [], ...some])
        for (const automations of [[], ...some]) {
          const scope: AccessScope = {
            resources:
              resources === "*" ? "*" : resources.map((id) => ({ id })),
            reads,
            writes: [],
            autoApprove: [],
            to: { projects, automations },
          };
          const words = scopeSentences(scope, {
            connection: "GitHub",
            resource: name,
            project: name,
            automation: name,
            operation: name,
          }).join("\n");
          const key = JSON.stringify(scope);
          assert.equal(seen.get(words) ?? key, key, words);
          seen.set(words, key);
        }
});

test("things that read the same are told apart by their ids", () => {
  const labels = (...items: [string, string][]) => [
    ...distinctLabels(items.map(([id, name]) => ({ id, name }))).values(),
  ];
  assert.deepEqual(
    labels(["test", "Restart"], ["live", "restart "], ["stop", "Stop"]),
    ["Restart (test)", "restart  (live)", "Stop"],
  );
  // One's name may be another's id.
  assert.deepEqual(labels(["a", "b"], ["b", "Bees"]), ["b (a)", "Bees"]);
  // Or read as another's name with its id.
  assert.deepEqual(
    labels(
      ["live", "Restart"],
      ["test", "Restart"],
      ["restart_live", "Restart (live)"],
    ),
    ["Restart (live)", "Restart (test)", "Restart (live) (restart_live)"],
  );
  // What's gone is named by its id, which nothing still there may pass for.
  const gone = (name: string) => [
    ...distinctLabels([{ id: "now", name }], {
      ids: ["old", "now", "old"],
      note: "no longer offered",
    }).values(),
  ];
  assert.deepEqual(gone("Old"), ["Old (now)", "old (no longer offered)"]);
  assert.deepEqual(gone("old (no longer offered)"), [
    "old (no longer offered) (now)",
    "old (no longer offered) (old)",
  ]);
});

test("the access editor knows which reads need no access", (t) => {
  const w = world(t);
  const { reads } = w.connections.access
    .overview(owner)
    .connections.find((c) => c.id === w.repo.connectionId)!;
  assert.equal(reads.find((o) => o.id === "tags")?.builtIn, true);
  assert.equal(reads.find((o) => o.id === "workflow_runs")?.builtIn, undefined);
});

test("a grant over every resource says it covers those found later", () => {
  const words = (resources: AccessScope["resources"]) =>
    scopeWords(
      {
        resources,
        reads: "*",
        writes: [],
        autoApprove: [],
        to: { projects: [], automations: [] },
      },
      (id) => id,
    )[0];
  assert.equal(words("*"), "Resources: all, including any found later");
  assert.equal(words([{ id: "res-a" }]), "Resources: res-a");
});

test("a new grant starts from the resources of the projects it's for, within what a grant may name", (t) => {
  const w = world(t);
  const { access } = w.connections;
  // Far more resources on the connection than a grant names one by one,
  // and a project that uses a few of them.
  const at = new Date().toISOString();
  for (let i = 0; i < accessResourcesMax; i++)
    w.store.put("resources", {
      ...w.repo,
      ...entity(`res-unlinked-${i}`),
      name: `unlinked-${i}`,
    });
  const more = ["orchard", "meadow"].map((name) =>
    putResource(w.store, {
      ...w.repo,
      projectId: "garden",
      id: `res-${name}`,
      name,
      platform: { ...w.repo.platform!, seenAt: at },
    }),
  );
  const offered = access
    .overview(owner)
    .connections.find((c) => c.id === w.connection.id)!.resources;
  assert.ok(offered.length > accessResourcesMax);
  // None until a project is chosen; then only that project's.
  assert.deepEqual(linkedResources(offered, []), []);
  const chosen = linkedResources(offered, ["garden"]);
  assert.deepEqual(
    chosen.map((r) => r.id).sort(),
    [w.repo.id, ...more.map((r) => r.id)].sort(),
  );
  // The default is accepted; naming every one of them never could be.
  assert.equal(w.grant({ resources: chosen }).status, "active");
  assert.throws(
    () => w.grant({ resources: offered.map((r) => ({ id: r.id })) }),
    /too_big/,
  );
});

test("a grant names at least one resource, or explicitly all of them, never none", (t) => {
  const w = world(t);
  const none = (e: Error) => e.message.includes(accessResourcesNone);
  // Reads only, and with writes: an empty list is refused either way.
  assert.throws(
    () => w.grant({ resources: [], writes: [], autoApprove: [] }),
    none,
  );
  assert.throws(() => w.grant({ resources: [] }), none);
  // One chosen resource, or all of them including any found later, is fine.
  assert.equal(w.grant({ resources: [{ id: w.repo.id }] }).status, "active");
  assert.equal(
    w.grant({ resources: "*", writes: [], autoApprove: [] }).status,
    "active",
  );
  // The editor holds to the same rule, in the same words.
  assert.equal(accessResourcesProblem([]), accessResourcesNone);
  assert.equal(accessResourcesProblem("*"), undefined);
  assert.equal(accessResourcesProblem([{ id: "res-a" }]), undefined);
  assert.equal(
    accessResourcesProblem(
      Array.from({ length: accessResourcesMax + 1 }, (_, i) => ({
        id: `r${i}`,
      })),
    ),
    accessResourcesTooMany,
  );
});
