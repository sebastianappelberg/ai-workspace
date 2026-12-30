import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createServer, type IncomingMessage } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Store, entity } from "../../server/store.ts";
import { migrate } from "../../server/migrations.ts";
import { nextRun } from "../../server/domain/helpers.ts";
import { Domain } from "../../server/domain.ts";
import { startLeaseRecovery } from "../../server/recovery.ts";
import { createApp } from "../../server/app.ts";
import type { Gateway } from "../../server/gateway.ts";
import type { OperationOutcome } from "../../server/operations.ts";
import { previewDoors, previewGateway } from "../../server/preview.ts";
import { createPreviews } from "../../server/preview-use.ts";
import { previewOwnerToken, validOwnerOrigin } from "../../server/auth.ts";
import type { PreviewState } from "../../shared/types.ts";
import { WebSocketServer } from "ws";
import type { SQLInputValue } from "node:sqlite";
import { createGitHubConnection } from "../../server/github.ts";
import { provisionRepository } from "../../server/repository-provisioning.ts";
import { appCalls } from "../../server/protocol.ts";
import type { AppCall } from "../../server/app-client.ts";
import { ensureSetupCode } from "../../server/setup.ts";
import { serveBuiltUi } from "../../server/static-ui.ts";
// Each Playwright worker runs its own server on its own ports and data.
const port = Number(process.env.BROWSER_PORT || 4173),
  previewAppPort = Number(process.env.BROWSER_PREVIEW_APP_PORT || port + 2),
  // Sessions' own addresses share one door port; the newest session's wins.
  doorPort = port + 3;
const root = mkdtempSync(resolve(tmpdir(), "workbench-browser-"));
const database = resolve(root, "workbench.sqlite");
const store = new Store(database);
migrate(store, database);
const domain = new Domain(store);
const settings = store.require("settings", "settings");
store.put("settings", {
  ...settings,
  providers: {
    codex: { harness: "codex", model: "fixture-codex", effort: "high" },
    claude: { harness: "claude", model: "fixture-claude", effort: "high" },
    antigravity: {
      harness: "antigravity",
      model: "fixture-antigravity",
      effort: "high",
    },
  },
  review: { harness: "claude", model: "fixture-review", effort: "high" },
  automation: { harness: "codex", model: "fixture-codex", effort: "high" },
});
store.put("harnesses", {
  id: "codex",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  harness: "codex",
  version: "fixture",
  checkedAt: new Date().toISOString(),
  models: [
    { id: "fixture-codex", name: "Codex Standard", efforts: ["high", "xhigh"] },
    {
      id: "fixture-codex-fast",
      name: "Codex Fast",
      efforts: ["low", "medium"],
    },
  ],
});
store.put("harnesses", {
  id: "claude",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  harness: "claude",
  version: "fixture",
  checkedAt: new Date().toISOString(),
  models: [
    { id: "fixture-claude", name: "Opus 4.6", efforts: ["high", "max"] },
    { id: "fixture-claude-fast", name: "Haiku 4.5", efforts: ["low"] },
  ],
});
store.put("harnesses", {
  id: "antigravity",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  harness: "antigravity",
  version: "fixture",
  checkedAt: new Date().toISOString(),
  models: [
    {
      id: "fixture-antigravity",
      name: "Gemini 4 Neon",
      efforts: ["low", "high"],
    },
    {
      id: "fixture-antigravity-orchestrator",
      name: "Orchestrator (Neon)",
      efforts: [],
    },
  ],
});
// Created first, as on an installation that already had it, so journeys that
// pick the most recent project get one with a repository and preview.
domain.workspace("local-owner");
const project = domain.createProject("local-owner", "Garden"),
  other = domain.createProject("local-owner", "Notebook");
domain.createSession("local-owner", {
  projectId: project.id,
  prompt: "Explore a better garden planner",
  requestId: "garden",
});
domain.createSession("local-owner", {
  projectId: other.id,
  prompt: "Think through a writing tool",
  requestId: "notebook",
});
const initialFiles = [
  ["README.md", { content: "# Garden\n", version: "initial" }],
  ["tmp/build-cache.txt", { content: "Generated output", version: "fixture" }],
] as const;
const files = new Map<string, { content: string; version: string }>(
  initialFiles,
);
let previewVersion = 0;
// Like the runtime, saved files become a commit labelled by what changed.
const unsaved = new Set<string>();
let commits = 0;
const dataResets: string[] = [];
/** How a session's next preview start ends, and the starts asked for. */
const previewStarts = new Map<string, { error?: string; asked: number }>();
function reportPreview(sessionId: string, preview: PreviewState) {
  const e = store.get("environments", sessionId);
  // A reset between journeys may remove the session meanwhile.
  if (!e) return;
  store.put("environments", { ...e, preview });
  store.event(
    "environment.preview.updated",
    { id: sessionId },
    e.projectId,
    sessionId,
  );
}
const resetRequests = new Set<string>();
const gateway: Gateway = {
  async call(op, session, e, input: any) {
    if (op === "repository-inspect") {
      const q = input.query;
      const provenance = {
        sessionId: session.id,
        immutable: false,
        headSha: e.revision,
        observedAt: new Date().toISOString(),
      };
      if (q.action === "read") {
        const file = files.get(q.path);
        if (!file) throw new Error("File not found");
        return {
          path: q.path,
          content: file.content,
          fileVersion: file.version,
          eof: true,
          provenance,
        };
      }
      if (q.action === "tree")
        return {
          entries: [...files].map(([path]) => ({
            path,
            type: "file",
            untracked: unsaved.has(path),
          })),
          complete: true,
          provenance,
        };
      if (q.action === "search")
        return {
          matches: [...files].flatMap(([path, file]) =>
            file.content.includes(q.query)
              ? [
                  {
                    path,
                    line: 1,
                    text: file.content,
                    fileVersion: file.version,
                  },
                ]
              : [],
          ),
          complete: true,
          provenance,
        };
      return {
        content: [...unsaved]
          .map((path) => `New file: ${path}\n${files.get(path)?.content}`)
          .join("\n"),
        complete: true,
        provenance,
      };
    }
    if (op === "prepare" || op === "prepare-manual")
      return {
        status: "ready",
        services: [
          {
            port: e.definition.ports[0] ?? 5173,
            target: `http://127.0.0.1:${previewAppPort}`,
            url: `http://s-${session.id}.localhost:${doorPort}`,
          },
        ],
        definition: e.definition,
      };
    if (op === "sleep") return { status: "sleeping" };
    // Like the worker, it reports the start and later how it went.
    if (op === "start-preview") {
      const start = previewStarts.get(session.id) ?? { asked: 0 };
      start.asked++;
      reportPreview(session.id, { status: "starting", attempt: "fixture" });
      setTimeout(
        () =>
          reportPreview(session.id, {
            status: start.error ? "failed" : "ready",
            attempt: "fixture",
            error: start.error,
          }),
        1500,
      );
      return { waiting: false };
    }
    if (op === "save-data")
      return {
        snapshot: `s${Date.now().toString(36)}`,
        volumes: ["home"],
        savedAt: new Date().toISOString(),
        savedFrom: session.id,
      };
    if (op === "configure") return { status: "sleeping", services: [] };
    // An owner's save proves the definition; a test command naming "fail" fails.
    if (op === "prove") {
      const definition = input.definition;
      const failing = /\bfail\b/.test(definition.test);
      return {
        status: "ready",
        services: [],
        definition,
        revision: "a".repeat(40),
        proof: failing
          ? {
              definition,
              passed: false,
              step: "test",
              exitCode: 1,
              error: `The test command failed with exit code 1: ${definition.test}\nFAIL garden.test`,
            }
          : { definition, passed: true },
      };
    }
    if (op === "reset-data") {
      dataResets.push(session.id);
      return { status: "sleeping", services: [] };
    }
    if (op === "checkpoint") {
      if (!unsaved.size)
        return {
          label: input.label,
          revision: commits
            ? String(commits).padStart(40, "0")
            : "a".repeat(40),
        };
      const label =
        unsaved.size === 1
          ? `Update ${[...unsaved][0]}`
          : `Update ${unsaved.size} files`;
      unsaved.clear();
      return { label, revision: String(++commits).padStart(40, "0") };
    }
    if (op === "files")
      return [...files.keys()].filter(
        (path) => input?.includeIgnored || !path.startsWith("tmp/"),
      );
    if (op === "refresh") {
      if (e.status !== "ready")
        throw new Error(
          "Prepare the environment before refreshing its preview",
        );
      return {
        status: "ready",
        definition: e.definition,
        services: e.services,
        previewRevision: String(++previewVersion),
      };
    }
    if (op === "read") {
      const f = files.get(input.path);
      if (!f) throw new Error("File not found");
      return { path: input.path, ...f };
    }
    if (op === "write") {
      const old = files.get(input.path);
      if ((old?.version ?? "missing") !== input.version)
        throw new Error("Stale write");
      const f = { content: input.content, version: String(Date.now()) };
      files.set(input.path, f);
      unsaved.add(input.path);
      return { path: input.path, ...f };
    }
    if (op === "diff") return { content: "+ A garden change" };
    return { ok: true };
  },
  // Plays the worker's part in a subscription sign-in: it reports the page
  // to open, then the outcome once the owner pastes a code.
  async login({ action, harness }) {
    const at = () => new Date().toISOString();
    const report = (state: object) =>
      setTimeout(
        () =>
          void app.request("/api/worker/logins", {
            method: "POST",
            headers: {
              authorization: "Bearer browser-worker",
              "content-type": "application/json",
            },
            body: JSON.stringify({ harness, at: at(), ...state }),
          }),
        50,
      );
    if (action === "start") {
      report(
        harness === "claude"
          ? {
              status: "awaiting_user",
              url: "https://claude.com/cai/oauth/authorize?fixture=1",
              needsCode: true,
            }
          : harness === "antigravity"
            ? {
                status: "awaiting_user",
                url: "https://accounts.google.com/o/oauth2/auth?fixture=1",
                needsCode: true,
              }
            : {
                status: "awaiting_user",
                url: "https://auth.openai.com/codex/device",
                userCode: "WXYZ-12345",
              },
      );
      return { harness, status: "starting", at: at() };
    }
    if (action === "input") {
      report({ status: "succeeded", message: "Signed in." });
      return { harness, status: "verifying", at: at() };
    }
    report({ status: "cancelled" });
    return { ok: true };
  },
  // Plays the provider: the first answer to a request is lost, its repeat is
  // confirmed. No real reset is ever used.
  async useReset({ requestId }) {
    if (resetRequests.has(requestId)) return { outcome: "used" };
    resetRequests.add(requestId);
    return { outcome: "unclear" };
  },
};
const config = {
  origin: `http://${process.env.BROWSER_HOST || "127.0.0.1"}:${port}`,
  previewOrigin: `http://preview.localhost:${port}`,
  devAuth: true,
  dataDir: root,
  workerToken: "browser-worker",
  runnerToken: "browser-runner",
  hostUpdates: "updater" as const,
  hostRevision: "c0ffee0".padEnd(40, "0"),
  hostVersionFile: resolve(root, "version"),
};
let githubOutput: ((chunk: string) => void) | undefined,
  authorizeGithub: (() => void) | undefined,
  verifyGithub: ((response: Response) => void) | undefined;
const createdRepositories = new Map<
  string,
  { id: number; full_name: string; private: boolean; default_branch: string }
>();
const repositoryFetcher: typeof fetch = async (url, init) => {
  const path = new URL(String(url)).pathname;
  if (path === "/user/repos" && init?.method === "POST") {
    const input = JSON.parse(String(init.body));
    if (input.name === "denied-repository")
      return Response.json({}, { status: 403 });
    const remote = {
      id: 1000 + createdRepositories.size,
      full_name: `fixture-owner/${input.name}`,
      private: input.private,
      default_branch: "master",
    };
    createdRepositories.set(remote.full_name, remote);
    if (input.name === "lost-response")
      throw new Error("Connection lost after creation");
    return Response.json(remote, { status: 201 });
  }
  const match = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path);
  const remote = match && createdRepositories.get(match[1]);
  if (!remote) return Response.json({}, { status: 404 });
  if (!match![2]) return Response.json(remote);
  if (match![2] === "/branches/master/rename" && init?.method === "POST") {
    remote.default_branch = "main";
    return Response.json({ name: "main" });
  }
  if (match![2] === "/git/ref/heads/main")
    return Response.json({ object: { sha: "a".repeat(40) } });
  throw new Error(`Unexpected fixture GitHub call: ${path}`);
};
const github = createGitHubConnection(
  store,
  root,
  async (args, _env, signal, output) => {
    if (args[1] === "login") {
      githubOutput = output;
      await new Promise<void>((done, fail) => {
        authorizeGithub = done;
        signal.addEventListener("abort", () => fail(new Error("Cancelled")), {
          once: true,
        });
      });
      return "";
    }
    return "browser-fixture-private-credential";
  },
  async (url, init) =>
    String(url).includes("/user/repos")
      ? Response.json([
          ...[...createdRepositories.values()].map((r) => ({
            ...r,
            html_url: `https://github.com/${r.full_name}`,
          })),
          {
            full_name: "fixture-owner/orchard",
            html_url: "https://github.com/fixture-owner/orchard",
            private: true,
            description: "Fruit tracker",
          },
          {
            full_name: "fixture-owner/website",
            html_url: "https://github.com/fixture-owner/website",
            private: false,
          },
          {
            full_name: "fixture/app",
            html_url: "https://github.com/fixture/app",
            private: false,
          },
        ])
      : new Promise<Response>((done, fail) => {
          verifyGithub = done;
          init!.signal!.addEventListener(
            "abort",
            () => fail(new Error("Cancelled")),
            { once: true },
          );
        }),
);
const previews = createPreviews(store, gateway);
const doors = previewDoors(store, config, "127.0.0.1", previews);
const doorTimer = setInterval(() => doors.reconcile(), 200);
// Plays the worker's part for the owner's environment operations, through the
// same fixture calls: claim each, run it, and report how it went.
let operating = false;
const operationTimer = setInterval(async () => {
  if (operating) return;
  operating = true;
  try {
    for (;;) {
      const repository = domain.repositoryCreations.claim();
      if (repository) {
        await provisionRepository(repositoryApp, repository, repositoryFetcher);
        continue;
      }
      const job = store.transaction(() => domain.operations.claim());
      if (!job) return;
      const { operation: op, session } = job;
      const run = (name: string, input: unknown = op.input) =>
        gateway.call(
          name,
          session,
          store.require("environments", session.id),
          input,
        );
      let outcome: OperationOutcome;
      try {
        if (op.kind === "prove") {
          const { proof, ...environment } = (await run("prove")) as {
            proof: unknown;
            [key: string]: unknown;
          };
          outcome = {
            status: "succeeded",
            environment: environment as OperationOutcome["environment"],
            result: proof,
          };
        } else if (op.kind === "save-data")
          outcome = { status: "succeeded", result: await run("save-data") };
        else {
          if (op.kind === "reset-data") await run("reset-data");
          outcome = {
            status: "succeeded",
            environment: (await run(
              op.kind === "refresh" ? "refresh" : "prepare",
            )) as OperationOutcome["environment"],
          };
        }
      } catch (error) {
        outcome = { status: "failed", error: String((error as Error).message) };
      }
      domain.operations.complete(op.id, op.leaseToken!, outcome);
    }
  } finally {
    operating = false;
  }
}, 50);
const app = createApp(
  store,
  config,
  gateway,
  github,
  doors.listening,
  fetch,
  undefined,
  previews,
);
// Recovery on the application's Domain, which fires due schedules.
const stopLeaseRecovery = startLeaseRecovery(app.domain, 1000);
const repositoryApp: AppCall = (async (
  name: keyof typeof appCalls,
  input: unknown = {},
  id?: string,
) => {
  const response = await app.request(
    `${config.origin}/api/worker${appCalls[name].path.replace(":id", id ?? "")}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.workerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    },
  );
  const result = (await response.json()) as any;
  if (!response.ok) throw new Error(result.error);
  return result;
}) as AppCall;
/** Leaves a session's preview stopped, and says how its next start ends. */
app.post("/api/test/stop-preview", async (c) => {
  const { sessionId, error } = await c.req.json();
  previewStarts.set(sessionId, { error, asked: 0 });
  reportPreview(sessionId, { status: "stopped", attempt: "fixture" });
  return c.json({ ok: true });
});
app.get("/api/test/preview-starts/:id", (c) =>
  c.json(previewStarts.get(c.req.param("id"))?.asked ?? 0),
);
// Simulate a worker completion for one disposable session without draining
// unrelated sessions used by other browser journeys.
/** Sends the provider limit notices still collecting sessions, as their minute ends. */
app.post("/api/test/limit-notices", (c) => {
  for (const n of store.all("limitNotices"))
    if (n.dueAt)
      store.put("limitNotices", { ...n, dueAt: new Date(0).toISOString() });
  app.limitNotices.run();
  return c.json({ ok: true });
});
app.post("/api/test/review-step", async (c) => {
  const {
    sessionId,
    review,
    status,
    output,
    error,
    reply,
    question,
    conflictPaths,
    reusedReviewId,
    reviewCarried,
    tests,
    revision,
    checkpoints,
    artifacts,
    upstream,
    baseRevision,
    retryAt,
    resetAt,
  } = await c.req.json();
  const session = domain.session(sessionId, "local-owner");
  const execution = store
    .list("executions", { sessionId, status: "queued" })
    .at(0);
  if (!execution) return c.json({ error: "No queued execution" }, 409);
  store.put("executions", {
    ...execution,
    status: "running",
    runOrder: nextRun(store, sessionId),
    leaseToken: "fixture-review-lease",
    leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
  });
  store.put("sessions", {
    ...session,
    writer: "agent",
    activeExecutionId: execution.id,
  });
  if (reply)
    domain.heartbeat(execution.id, "fixture-review-lease", "Testing", reply);
  for (const checkpoint of checkpoints ?? [])
    domain.checkpoint(session, { ...checkpoint, executionId: execution.id });
  if (upstream)
    store.put("environments", {
      ...store.require("environments", sessionId),
      upstream,
    });
  // The base the step's session works on, such as the main a review judges.
  if (baseRevision)
    store.put("environments", {
      ...store.require("environments", sessionId),
      baseRevision,
    });
  for (const artifact of artifacts ?? [])
    domain.artifact(session, { ...artifact, executionId: execution.id });
  domain.complete(execution.id, "fixture-review-lease", {
    status: status || "succeeded",
    output: output ?? (review ? JSON.stringify(review) : "Fixture completed"),
    error,
    question,
    retryAt,
    resetAt,
    conflictPaths,
    reusedReviewId,
    reviewCarried,
    tests,
    ...(execution.kind === "integration"
      ? { mainRevision: "c".repeat(40) }
      : {}),
    actualModel:
      execution.harness === "claude"
        ? execution.model === "fixture-claude-fast"
          ? "claude-haiku-4-5-20251001"
          : "claude-opus-4-6"
        : undefined,
    revision: revision || (execution.kind === "repair" ? "b" : "a").repeat(40),
    review,
  });
  return c.json({
    kind: execution.kind,
    editable: execution.editable,
    parentExecutionId: execution.parentExecutionId,
  });
});
// Leases one session's queued turn so a test can report worker heartbeats for it.
app.post("/api/test/lease", async (c) => {
  const { sessionId } = await c.req.json();
  const session = domain.session(sessionId, "local-owner");
  const execution = store
    .list("executions", { sessionId, status: "queued" })
    .at(0);
  if (!execution) return c.json({ error: "No queued execution" }, 409);
  const leased = store.put("executions", {
    ...execution,
    status: "running",
    runOrder: nextRun(store, sessionId),
    leaseToken: "fixture-activity-lease",
    leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
  });
  store.put("sessions", {
    ...session,
    status: "working",
    writer: "agent",
    activeExecutionId: execution.id,
  });
  store.event(
    "execution.started",
    { id: execution.id },
    session.projectId,
    session.id,
  );
  return c.json(leased);
});
// The worker stops heartbeating a session's running step.
// legacy leaves the delivery as recovery left it before deliveries were reconciled.
app.post("/api/test/expire-lease", async (c) => {
  const { sessionId, legacy, deferRecovery } = await c.req.json();
  const session = domain.session(sessionId, "local-owner");
  const execution = store
    .list("executions", { sessionId, status: "running" })
    .at(0);
  if (!execution) return c.json({ error: "No running execution" }, 409);
  if (legacy) {
    store.put("executions", {
      ...execution,
      status: "paused",
      error: "Worker lease expired; resume to reconcile saved results",
      leaseToken: undefined,
    });
    store.put("sessions", {
      ...session,
      status: "idle",
      writer: null,
      activeExecutionId: undefined,
    });
    store.event(
      "execution.paused",
      { id: execution.id },
      session.projectId,
      sessionId,
    );
  } else {
    store.put("executions", {
      ...execution,
      leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
    });
    if (!deferRecovery) store.transaction(() => domain.recover());
  }
  return c.json({ id: execution.id, kind: execution.kind });
});
// Like the worker following GitHub Actions on the commit a main merge pushed.
app.post("/api/test/main-ci", async (c) => {
  const { sessionId, ...report } = await c.req.json();
  const view = domain.view(sessionId, "local-owner");
  if (!view.delivery?.ci) return c.json({ error: "Not following CI" }, 409);
  return app.request(
    `${config.origin}/api/worker/deliveries/${view.delivery.id}/ci`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ report: { ...view.delivery.ci, ...report } }),
    },
  );
});
// One attempt of the worker's delivery loop, which a waiting merge refuses.
app.post("/api/test/land", async (c) => {
  const { sessionId } = await c.req.json();
  const [d] = store.list("deliveries", { sessionId, newest: true, limit: 1 });
  try {
    domain.claimDelivery(d.id);
  } catch {
    /* It waits, or queued its integration or tests first. */
  }
  return c.json({ ok: true });
});
app.post("/api/test/main-push", async (c) => {
  const { sessionId } = await c.req.json();
  const view = domain.view(sessionId, "local-owner");
  if (view.delivery?.mode !== "merge_main")
    return c.json({ error: "No main merge" }, 409);
  const path = `/api/worker/deliveries/${view.delivery.id}`;
  const headers = {
    authorization: `Bearer ${config.workerToken}`,
    "content-type": "application/json",
  };
  const claim = await app.request(config.origin + path + "/claim", {
    method: "POST",
    headers,
  });
  if (!claim.ok) return claim;
  const { leaseToken } = await claim.json();
  // Like the worker: record the single merge commit, then report it pushed.
  const squash = {
    revision: "e".repeat(40),
    mainRevision: view.delivery.mainRevision,
    reviewedRevision: view.delivery.reviewedRevision,
    date: new Date().toISOString(),
    message: view.session.title,
  };
  const recorded = await app.request(config.origin + path + "/squash", {
    method: "POST",
    headers,
    body: JSON.stringify({ leaseToken, squash }),
  });
  if (!recorded.ok) return recorded;
  return app.request(config.origin + path, {
    method: "POST",
    headers,
    body: JSON.stringify({
      leaseToken,
      status: "merged",
      revision: squash.revision,
      commitUrl: `https://github.com/fixture/app/compare/${squash.mainRevision}...${squash.revision}`,
    }),
  });
});
app.get("/api/test/data-resets", (c) => c.json(dataResets));
// Reports a worker status as the worker would; null forgets the worker again.
app.post("/api/test/worker-status", async (c) => {
  const { status } = await c.req.json();
  if (status === null) {
    store.remove("meta", "worker:status");
    return c.json({ ok: true });
  }
  return app.request(config.origin + "/api/worker/status", {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.workerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: "fixture-worker", status }),
  });
});
// Announces a session change the way the application does, for journeys whose
// records come from a routed fixture rather than the store.
// Completed system notes, enough to push older messages out of a view's window.
app.post("/api/test/messages", async (c) => {
  const { sessionId, count } = await c.req.json();
  const s = store.require("sessions", sessionId);
  store.transaction(() => {
    for (let i = 0; i < count; i++)
      store.put("messages", {
        ...entity(),
        projectId: s.projectId,
        sessionId: s.id,
        role: "system",
        content: `Note ${i + 1}`,
        attachments: [],
        state: "complete",
        intent: "discuss",
      });
    store.event("session.updated", { id: s.id }, s.projectId, s.id);
  });
  return c.json({ ok: true });
});
app.post("/api/test/session-event", async (c) => {
  const { sessionId, type } = await c.req.json();
  const s = store.require("sessions", sessionId);
  store.event(type, { id: s.id }, s.projectId, s.id);
  return c.json({ ok: true });
});
// What deploy/update.sh and an owner on the server do to these files.
app.post("/api/test/host-updater", async (c) => {
  const { paused, pickUp, version } = await c.req.json();
  if (version) writeFileSync(config.hostVersionFile, version);
  const pause = resolve(root, "updates-paused"),
    request = resolve(root, "update-requested");
  if (paused) writeFileSync(pause, "");
  if (pickUp) rmSync(request, { force: true });
  store.event("host.updated", {});
  return c.json({ requested: existsSync(request) });
});
// What the launcher reports over IPC when it updates its own checkout.
app.post("/api/test/host-update", async (c) => {
  const sessionId = app.hostNotice(await c.req.json());
  return c.json({ ok: true, sessionId });
});
app.post("/api/test/github", async (c) => {
  const { step } = await c.req.json();
  if (step === "code") githubOutput?.("First copy your code: ABCD-1234\n");
  if (step === "authorized") authorizeGithub?.();
  if (step === "verified")
    verifyGithub?.(Response.json({ login: "fixture-owner" }));
  // A credential granted before Connect GitHub asked for `workflow`.
  if (step === "verified-without-workflow")
    verifyGithub?.(
      Response.json(
        { login: "fixture-owner" },
        { headers: { "x-oauth-scopes": "gist, read:org, repo" } },
      ),
    );
  return c.json({ ok: true });
});
app.get("/api/test/setup-code", (c) =>
  c.json({ code: readFileSync(setupCodeFile, "utf8").trim() }),
);
// Journeys share their worker's server, but each starts from the seeded data
// whichever journeys ran before it: fixtures.ts resets before every test.
app.post("/api/test/reset", async (c) => {
  await github.stop();
  // An operation run in flight would complete against restored records.
  while (operating) await new Promise((done) => setTimeout(done, 10));
  for (const restore of seeded) restore();
  ensureSetupCode(setupDir);
  rmSync(resolve(root, "updates-paused"), { force: true });
  rmSync(resolve(root, "update-requested"), { force: true });
  files.clear();
  for (const [path, file] of initialFiles) files.set(path, { ...file });
  previewVersion = 0;
  unsaved.clear();
  commits = 0;
  dataResets.length = 0;
  previewStarts.clear();
  githubOutput = authorizeGithub = verifyGithub = undefined;
  createdRepositories.clear();
  notes = 0;
  return c.json({ ok: true });
});
serveBuiltUi(app);
// A second installation, at setup.localhost, that has no owner yet. GitHub's
// side of the manifest flow and sign-in is played by its fetcher.
const setupDir = resolve(root, "setup");
const setupStore = new Store(resolve(setupDir, "workbench.sqlite"));
migrate(setupStore, resolve(setupDir, "workbench.sqlite"));
const setupConfig = {
  origin: `http://setup.localhost:${port}`,
  devAuth: false,
  setup: true,
  dataDir: setupDir,
  workerToken: "browser-setup-worker",
};
const setupCodeFile = ensureSetupCode(setupDir);
const setupApp = createApp(
  setupStore,
  setupConfig,
  gateway,
  undefined,
  undefined,
  async (url) => {
    const href = String(url);
    if (href.endsWith("/app-manifests/fixture-manifest-code/conversions"))
      return Response.json({
        id: 7,
        slug: "workspace-setup-localhost",
        html_url: "https://github.com/apps/workspace-setup-localhost",
        client_id: "Iv23browser",
        client_secret: "browser-app-secret",
      });
    if (href === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "browser-user-token" });
    if (href === "https://api.github.com/user")
      return Response.json({ login: "Setup-Owner" });
    return Response.json({}, { status: 404 });
  },
);
serveBuiltUi(setupApp);
const preview = previewGateway(store, config, previews),
  listener = getRequestListener(app.fetch),
  setupListener = getRequestListener(setupApp.fetch);
const server = createServer((req, res) => {
  if (req.headers.host === `setup.localhost:${port}`)
    return void setupListener(req, res);
  if (!preview.http(req, res)) void listener(req, res);
});
server.on("upgrade", (req, socket, head) => {
  if (!preview.upgrade(req, socket, head)) socket.destroy();
});
let notes = 0;
// Model an app that authenticates the proxy's owner and checks browser origins.
function nestedConfig(req: IncomingMessage) {
  const session = store
    .list("sessions")
    .find(
      (session) =>
        req.headers["x-workbench-owner"] ===
        previewOwnerToken(config.workerToken, session.id),
    );
  if (!session) return;
  return {
    ...config,
    origin: `http://s-${session.id}.localhost:${doorPort}`,
    previewOwner: previewOwnerToken(config.workerToken, session.id),
  };
}
const application = createServer((req, res) => {
  // Whether the workbench vouched for the owner.
  if (req.url === "/whoami") {
    res.end(req.headers["x-workbench-owner"] ? "owner" : "visitor");
    return;
  }
  if (req.url === "/note") {
    const nested = nestedConfig(req);
    if (
      !nested ||
      !validOwnerOrigin(new Headers(req.headers as HeadersInit), nested)
    ) {
      res.writeHead(403);
      res.end("Invalid owner or origin");
      return;
    }
    notes++;
    res.end(String(notes));
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(`<h1>Interactive preview</h1><p id="revision">Preview revision ${previewVersion}</p><button id="add">Add note</button><p id="notes">0</p><p id="socket">Connecting</p><script>
    document.querySelector('#add').onclick = async () => document.querySelector('#notes').textContent = await (await fetch('/note', {method:'POST'})).text();
    const ws = new WebSocket('ws://'+location.host+'/socket');
    ws.onopen=()=>ws.send('warm');ws.onmessage=e=>document.querySelector('#socket').textContent=e.data;
  </script>`);
});
const ws = new WebSocketServer({
  server: application,
  verifyClient: ({ req }: { req: IncomingMessage }) => {
    const nested = nestedConfig(req);
    return (
      !req.headers["x-workbench-owner"] ||
      !!(
        nested &&
        validOwnerOrigin(new Headers(req.headers as HeadersInit), nested)
      )
    );
  },
});
ws.on("connection", (socket) =>
  socket.on("message", () => socket.send("Preview WebSocket connected")),
);
/** Captures a store's rows so a reset can put them back. */
function restorable(s: Store) {
  const tables = (
    s.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[]
  ).map(({ name }) => ({
    name,
    rows: s.db.prepare(`SELECT * FROM ${name}`).all(),
  }));
  return () =>
    s.transaction(() => {
      for (const { name, rows } of tables) {
        s.db.exec(`DELETE FROM ${name}`);
        // Events keep their cursors; later ones still follow every cursor
        // a page has seen.
        for (const row of rows) {
          const columns = Object.keys(row);
          s.db
            .prepare(
              `INSERT INTO ${name}(${columns}) VALUES(${columns.map(() => "?")})`,
            )
            .run(...(Object.values(row) as SQLInputValue[]));
        }
      }
    });
}
const seeded = [restorable(store), restorable(setupStore)];
application.listen(previewAppPort, "127.0.0.1");
server.listen(port, "127.0.0.1");
const stop = async () => {
  stopLeaseRecovery();
  await github.stop();
  for (const socket of ws.clients) socket.terminate();
  ws.close();
  application.closeAllConnections();
  application.close();
  preview.close();
  clearInterval(doorTimer);
  clearInterval(operationTimer);
  doors.close();
  server.closeAllConnections();
  server.close();
  store.close();
  setupStore.close();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
