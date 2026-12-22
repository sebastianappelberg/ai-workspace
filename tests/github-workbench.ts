// The whole path of a GitHub read or write in one process, for tests: the
// application, the runner's part and a stand-in for GitHub.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { integrationsFor, runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { createPasskeys } from "../runner/passkeys.ts";
import { createAccess } from "../runner/access.ts";
import { runnerProtocol, type Job } from "../contract/runner-protocol.ts";
import type { GitHubConnection } from "../server/github.ts";
import { accessStatement, type AccessScope } from "../contract/access.ts";
import { passkeyRequest, softwarePasskey } from "./passkey-fixture.ts";
import { config } from "./fixtures.ts";
import { setup } from "./workspace-fixture.ts";
import {
  close,
  githubApi,
  githubState,
  githubToken,
  listen,
  logStore,
} from "./github-fixture.ts";

/**
 * The application with the owner's Connect GitHub signed in, and the runner
 * played in-process with the registered integrations, against the stand-in.
 */
export async function workbench(t: TestContext) {
  const state = githubState();
  const server = githubApi(state);
  const port = await listen(server);
  t.after(() => close(server));
  const store = logStore(state);
  state.logStore = `http://127.0.0.1:${await listen(store.server)}`;
  t.after(() => close(store.server));
  const directory = mkdtempSync(resolve(tmpdir(), "github-runner-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Connect GitHub, signed in: what the sources' credential comes from.
  const connected = {
    status: () => ({ status: "connected", login: "acme" }),
    token: async () => githubToken,
    repositories: async () => [],
    warm: () => {},
    refreshRepositories: () => {},
  } as unknown as GitHubConnection;
  const runnerToken = "runner-github-secret";
  const w = setup(t, connected, { runnerToken });
  const vault = createVault(directory);
  const passkeys = createPasskeys(directory, config.origin);
  const access = createAccess(directory, passkeys);
  const runner = async (path: string, body: unknown) => {
    const r = await w.app.request(`http://localhost:3080/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runnerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const value = await r.json();
    assert.equal(r.status, 200, JSON.stringify(value));
    return value;
  };
  const claim = async (): Promise<Job[]> =>
    (
      await runner("/claim", {
        protocol: runnerProtocol,
        capacity: 8,
        intakeKey: (await vault.intake()).publicKey,
      })
    ).jobs;
  const report = (job: Job, output: unknown) =>
    runner(`/jobs/${encodeURIComponent(job.id)}/report`, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output,
    });
  const run = async (job: Job) => {
    const output = await runJob(job, {
      vault,
      passkeys,
      access,
      egress: { allowPrivate: true },
      integrations: integrationsFor(),
      apiBases: { "github-repos": `http://127.0.0.1:${port}` },
      report: (o) => report(job, o),
      retryMs: 1,
    });
    if (output !== undefined) await report(job, output);
  };
  /** Runs what's claimed until nothing is left, answering what ran. */
  const pump = async () => {
    const ran: Job[] = [];
    for (let i = 0; i < 10; i++) {
      const jobs = await claim();
      if (!jobs.length) break;
      for (const job of jobs) {
        ran.push(job);
        await run(job);
      }
    }
    return ran;
  };
  const phone = softwarePasskey(config.origin);
  const first = passkeyRequest("register");
  passkeys.register({
    ...first,
    name: "Phone",
    registration: phone.register(first.statement),
  });
  /** The owner signs access on GitHub in Settings, and the runner checks it. */
  const grantAccess = async (scope: AccessScope) => {
    const overview = (await w.request("/api/access")).body;
    const connection = overview.connections.find(
      (c: { adapter: string }) => c.adapter === "github-repos",
    );
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 90 * 86400_000).toISOString();
    const made = await w.request(
      `/api/connections/${connection.id}/access`,
      "POST",
      {
        id,
        scope,
        expiresAt,
        assertion: phone.sign(
          accessStatement({
            accessId: id,
            connectionId: connection.id,
            credential: connection.credential,
            scope,
            expiresAt,
          }),
        ),
      },
    );
    assert.equal(made.status, 202, JSON.stringify(made.body));
    await pump();
    const g = (await w.request(`/api/access/${id}`)).body;
    assert.equal(g.status, "active", g.error);
    return id;
  };
  const project = async (name: string, repository: string) => {
    const r = await w.request("/api/projects", "POST", {
      name,
      sources: [
        {
          id: repository.split("/")[1],
          name: repository,
          profile: "git_source",
          remote: `https://github.com/${repository}.git`,
        },
      ],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body as { id: string };
  };
  return {
    ...w,
    state,
    logRequests: store.requests,
    claim,
    report,
    run,
    pump,
    grantAccess,
    project,
  };
}
