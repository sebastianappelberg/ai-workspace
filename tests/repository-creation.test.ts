import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { appCalls } from "../server/protocol.ts";
import { provisionRepository } from "../server/repository-provisioning.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { AppCall } from "../server/app-client.ts";
import type { GitHubConnection } from "../server/github.ts";
import type {
  GitHubConnectionState,
  Project,
  RepositoryCreation,
} from "../shared/types.ts";

function setup() {
  const store = new Store();
  const domain = new Domain(store);
  const config = {
    origin: "http://localhost:3080",
    devAuth: true,
    dataDir: "/tmp/test-repository",
    workerToken: "repository-worker",
  };
  let connection: GitHubConnectionState = {
    status: "connected",
    login: "fixture-owner",
  };
  let refreshed = 0;
  const github = {
    status: () => connection,
    token: async () => "fixture-private-credential",
    refreshRepositories: () => refreshed++,
  } as unknown as GitHubConnection;
  const app = createApp(
    store,
    config,
    {
      call: async () => {
        throw new Error("No runtime needed");
      },
    },
    github,
  );
  const owner = async (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
  ) => {
    const r = await app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: (await r.json()) as any };
  };
  const client: AppCall = (async (
    name: keyof typeof appCalls,
    input: unknown = {},
    id?: string,
  ) => {
    const r = await app.request(
      config.origin +
        "/api/worker" +
        appCalls[name].path.replace(":id", id ?? ""),
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.workerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
      },
    );
    const value = (await r.json()) as any;
    if (!r.ok) throw new Error(value.error);
    return value;
  }) as AppCall;
  const remotes = new Map<
    string,
    { id: number; full_name: string; private: boolean; default_branch: string }
  >();
  const requests: { path: string; method: string; body?: any }[] = [];
  let createFailure = 0,
    loseCreate = false,
    loseRename = false,
    nextId = 10;
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method || "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path, method, body });
    if (path === "/user/repos" && method === "POST") {
      if (createFailure)
        return Response.json({ message: "Denied" }, { status: createFailure });
      const full_name = `fixture-owner/${body.name}`;
      assert.equal(body.auto_init, true);
      if (remotes.has(full_name)) return Response.json({}, { status: 422 });
      const remote = {
        id: nextId++,
        full_name,
        private: body.private,
        default_branch: "master",
      };
      remotes.set(full_name, remote);
      if (loseCreate)
        throw new Error("Connection lost after GitHub accepted creation");
      return Response.json(remote, { status: 201 });
    }
    const match = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path);
    const remote = match && remotes.get(match[1]);
    if (!remote) return Response.json({}, { status: 404 });
    if (!match![2]) return Response.json(remote);
    if (method === "POST" && match![2] === "/branches/master/rename") {
      remote.default_branch = body.new_name;
      if (loseRename) throw new Error("Rename response lost");
      return Response.json({ name: remote.default_branch });
    }
    if (match![2] === "/git/ref/heads/main" && remote.default_branch === "main")
      return Response.json({ object: { sha: "a".repeat(40) } });
    throw new Error(`Unexpected GitHub call ${method} ${path}`);
  };
  async function create(extra: object = {}) {
    const result = await owner("/api/projects", {
      name: "Orchard",
      requestId: "create-orchard",
      newRepository: { name: "orchard" },
      ...extra,
    });
    assert.equal(result.status, 202, JSON.stringify(result.body));
    return result.body as Project;
  }
  async function claim() {
    const work = await client("claim");
    assert.equal(work?.kind, "repository");
    return (work as { job: RepositoryCreation }).job;
  }
  async function run() {
    await provisionRepository(client, await claim(), fetcher);
  }
  const project = (id: string) => store.require("projects", id);
  return {
    store,
    domain,
    owner,
    client,
    create,
    claim,
    run,
    project,
    fetcher,
    requests,
    remotes,
    connection: (value: GitHubConnectionState) => {
      connection = value;
    },
    fault: (value: {
      createFailure?: number;
      loseCreate?: boolean;
      loseRename?: boolean;
    }) => {
      createFailure = value.createFailure ?? 0;
      loseCreate = value.loseCreate ?? false;
      loseRename = value.loseRename ?? false;
    },
    refreshed: () => refreshed,
  };
}

test("project creation provisions a private README repository with main without a session", async () => {
  const f = setup();
  try {
    const p = await f.create({
      instructions: "Keep it simple",
      documents: [{ id: "notes", name: "Notes", content: "Fruit", version: 1 }],
    });
    assert.equal(p.repositoryCreation?.private, true);
    assert.equal(p.instructions, "Keep it simple");
    assert.equal(p.documents[0].content, "Fruit");
    assert.equal(f.store.list("sessions").length, 0);
    assert.throws(
      () =>
        f.domain.createSession("local-owner", {
          projectId: p.id,
          prompt: "Start",
          requestId: "session",
        }),
      /Finish repository setup/,
    );
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.status, "succeeded");
    assert.deepEqual(f.project(p.id).sources, [
      {
        id: "10",
        name: "fixture-owner/orchard",
        profile: "git_source",
        remote: "https://github.com/fixture-owner/orchard",
      },
    ]);
    assert.equal(
      f.remotes.get("fixture-owner/orchard")!.default_branch,
      "main",
    );
    assert.equal(f.refreshed(), 1);
    const state = await f.owner("/api/state");
    assert.ok(
      !JSON.stringify(state.body).includes("fixture-private-credential"),
    );
    assert.ok(!JSON.stringify(state.body).includes("leaseToken"));
    assert.ok(!JSON.stringify(f.store.events(0)).includes("leaseToken"));
    assert.ok(
      f.domain.createSession("local-owner", {
        projectId: p.id,
        prompt: "Start",
        requestId: "session",
      }),
    );
  } finally {
    f.store.close();
  }
});

test("project input is validated atomically and disconnected accounts create no project", async () => {
  const f = setup();
  try {
    for (const extra of [
      { newRepository: { name: "bad/name" } },
      { newRepository: { name: ".." } },
      { definition: { version: 42 } },
      {
        documents: [
          { id: "same", name: "One", content: "", version: 1 },
          { id: "same", name: "Two", content: "", version: 1 },
        ],
      },
      {
        sources: [
          {
            id: "old",
            name: "owner/repo",
            profile: "git_source",
            remote: "https://github.com/owner/repo",
          },
        ],
      },
    ]) {
      const r = await f.owner("/api/projects", {
        name: "Bad",
        requestId: "bad",
        newRepository: { name: "good" },
        ...extra,
      });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(f.store.list("projects").length, 0);
      assert.equal(f.store.list("repositoryCreations").length, 0);
    }
    f.connection({ status: "disconnected" });
    assert.equal(
      (
        await f.owner("/api/projects", {
          name: "Missing",
          requestId: "missing",
          newRepository: { name: "missing" },
        })
      ).status,
      409,
    );
    assert.equal(f.store.list("projects").length, 0);
    // Existing-repository and repository-free project creation still work.
    assert.equal(
      (await f.owner("/api/projects", { name: "No repo" })).status,
      201,
    );
    const existing = await f.owner("/api/projects", {
      name: "Existing",
      sources: [
        {
          id: "repo",
          name: "a/b",
          profile: "git_source",
          remote: "https://github.com/a/b",
        },
      ],
    });
    assert.equal(existing.body.sources[0].name, "a/b");
  } finally {
    f.store.close();
  }
});

test("duplicate submissions reuse their project and reject changed settings", async () => {
  const f = setup();
  try {
    const p = await f.create();
    assert.equal((await f.create()).id, p.id);
    assert.equal(f.store.list("projects").length, 1);
    assert.equal(f.store.list("repositoryCreations").length, 1);
    assert.equal(
      (
        await f.owner("/api/projects", {
          name: "Different",
          requestId: "create-orchard",
          newRepository: { name: "orchard" },
        })
      ).status,
      409,
    );
    f.connection({ status: "disconnected" });
    assert.equal((await f.create()).id, p.id);
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.status, "failed");
    assert.equal(
      f.requests.length,
      0,
      "changed connection cannot use another credential",
    );
  } finally {
    f.store.close();
  }
});

test("public creation reports GitHub permission failures and retries with corrected details", async () => {
  const f = setup();
  try {
    const p = await f.create({
      newRepository: { name: "orchard", private: false },
    });
    f.fault({ createFailure: 403 });
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.step, "pending");
    assert.match(
      f.project(p.id).repositoryCreation!.error!,
      /HTTP 403.*permissions/,
    );
    assert.equal(
      f.requests.find((r) => r.path === "/user/repos")!.body.private,
      false,
    );
    f.fault({});
    const retry = {
      repository: { name: "new-name", description: "Fresh", private: false },
    };
    assert.equal(
      (await f.owner(`/api/projects/${p.id}/repository-creation/retry`, retry))
        .status,
      202,
    );
    assert.equal(
      (await f.owner(`/api/projects/${p.id}/repository-creation/retry`, retry))
        .status,
      202,
    );
    await f.run();
    assert.equal(f.project(p.id).sources[0].name, "fixture-owner/new-name");
    assert.equal(f.project(p.id).repositoryCreation?.status, "succeeded");
    assert.equal(f.store.list("projects").length, 1);
  } finally {
    f.store.close();
  }
});

test("a same-name existing repository is never silently adopted", async () => {
  const f = setup();
  try {
    f.remotes.set("fixture-owner/orchard", {
      id: 2,
      full_name: "fixture-owner/orchard",
      private: true,
      default_branch: "main",
    });
    const p = await f.create();
    await f.run();
    assert.match(f.project(p.id).repositoryCreation!.error!, /already exists/);
    assert.equal(f.requests.filter((r) => r.method === "POST").length, 0);
    assert.equal(
      (
        await f.owner(`/api/projects/${p.id}/repository-creation/retry`, {
          useExisting: true,
        })
      ).status,
      409,
    );
    const cancelled = await f.owner(
      `/api/projects/${p.id}/repository-creation/cancel`,
      {},
    );
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.repositoryCreation, undefined);
    assert.equal(
      (
        await f.owner(
          `/api/projects/${p.id}`,
          {
            sources: [
              {
                id: "old",
                name: "fixture-owner/orchard",
                profile: "git_source",
                remote: "https://github.com/fixture-owner/orchard",
              },
            ],
          },
          "PATCH",
        )
      ).status,
      200,
    );
    assert.equal(f.remotes.size, 1);
  } finally {
    f.store.close();
  }
});

test("lost creation responses need explicit attachment and never repeat creation", async () => {
  const f = setup();
  try {
    const p = await f.create();
    f.fault({ loseCreate: true });
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.step, "creating");
    assert.equal(f.project(p.id).repositoryCreation?.repository, undefined);
    await f.owner(`/api/projects/${p.id}/repository-creation/retry`, {});
    await f.run();
    assert.match(f.project(p.id).repositoryCreation!.error!, /uncertain/);
    await f.owner(`/api/projects/${p.id}/repository-creation/retry`, {
      useExisting: true,
    });
    f.fault({});
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.status, "succeeded");
    assert.equal(f.requests.filter((r) => r.path === "/user/repos").length, 1);
  } finally {
    f.store.close();
  }
});

test("saved repository identity survives a lost rename response and refuses a replacement remote", async () => {
  const f = setup();
  try {
    const p = await f.create();
    f.fault({ loseRename: true });
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.step, "initializing");
    const remote = f.remotes.get("fixture-owner/orchard")!;
    remote.id = 99;
    await f.owner(`/api/projects/${p.id}/repository-creation/retry`, {});
    await f.run();
    assert.match(
      f.project(p.id).repositoryCreation!.error!,
      /identity differs/,
    );
    remote.id = 10;
    f.fault({});
    await f.owner(`/api/projects/${p.id}/repository-creation/retry`, {});
    await f.run();
    assert.equal(f.project(p.id).repositoryCreation?.status, "succeeded");
    assert.equal(f.requests.filter((r) => r.path === "/user/repos").length, 1);
    assert.equal(
      f.requests.filter((r) => r.path.endsWith("/rename")).length,
      1,
    );
  } finally {
    f.store.close();
  }
});

test("expired repository leases preserve progress and fence the previous worker", async () => {
  const f = setup();
  try {
    const p = await f.create();
    const old = await f.claim();
    const diagnostic = await f.owner(`/api/projects/${p.id}/diagnostics`);
    assert.equal(diagnostic.body.project.repositoryCreation.status, "running");
    assert.ok(!JSON.stringify(diagnostic.body).includes(old.leaseToken!));
    const state = await f.owner("/api/state");
    assert.ok(!JSON.stringify(state.body).includes(old.leaseToken!));
    await f.client(
      "repositoryProgress",
      { leaseToken: old.leaseToken!, step: "creating" },
      old.id,
    );
    f.store.put("repositoryCreations", {
      ...f.store.require("repositoryCreations", old.id),
      leaseExpiresAt: "2000-01-01T00:00:00.000Z",
    });
    const restarted = new Domain(f.store);
    restarted.recover();
    assert.equal(f.project(p.id).repositoryCreation?.status, "failed");
    assert.equal(f.project(p.id).repositoryCreation?.step, "creating");
    await f.owner(`/api/projects/${p.id}/repository-creation/retry`, {
      useExisting: true,
    });
    const current = await f.claim();
    assert.notEqual(current.leaseToken, old.leaseToken);
    for (const name of [
      "repositoryHeartbeat",
      "repositoryCredentials",
      "repositoryComplete",
    ] as const)
      await assert.rejects(
        f.client(
          name,
          { leaseToken: old.leaseToken!, status: "failed" },
          old.id,
        ),
        /lease is no longer valid/,
      );
    await assert.rejects(
      f.client(
        "repositoryProgress",
        { leaseToken: old.leaseToken!, step: "pending" },
        old.id,
      ),
      /lease is no longer valid/,
    );
    assert.equal(f.project(p.id).repositoryCreation?.status, "running");
    const stranger = f.domain.createProject("another-owner", "Hidden");
    assert.equal(
      (await f.owner(`/api/projects/${stranger.id}/repository-creation`))
        .status,
      404,
    );
    assert.equal(
      (
        await f.owner(
          `/api/projects/${stranger.id}/repository-creation/retry`,
          {},
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await f.owner(
          `/api/projects/${stranger.id}/repository-creation/cancel`,
          {},
        )
      ).status,
      404,
    );
  } finally {
    f.store.close();
  }
});
