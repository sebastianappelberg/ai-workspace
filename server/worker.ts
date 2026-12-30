// The trusted worker: the only process with Docker. It claims turns and the
// owner's environment operations from the application, runs them under
// leases, serves the application's short environment calls and the agents'
// session tools, and in the background keeps environments, storage, quotas,
// titles and deliveries current. Work state lives in the application; a
// restarted worker continues from it.
import { setTimeout as delay } from "node:timers/promises";
import { harnessIds, harnessInfo, perHarness } from "../shared/harnesses.ts";
import {
  quotaLoginSchema,
  quotaResetsSchema,
  type QuotaResetsReport,
} from "../shared/quotas.ts";
import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { WebSocketServer } from "ws";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  Runtime,
  hash,
  idleCacheProjects,
  type RuntimeState,
} from "./runtime.ts";
import { workerHealth } from "./worker-health.ts";
import { restrictPeers } from "./worker-peers.ts";
import { saveProjectData } from "./data-snapshots.ts";
import {
  command,
  buildCacheLimit,
  containerPidsLimit,
  credentialGeneration,
  engineMemoryLimit,
  hasCredentialReceipt,
  recoverCredentials,
  stopSubscriptionContainer,
  type WorkerConfig,
} from "./execution.ts";
import {
  createSessionActivity,
  hostResources,
  parseMemoryWatermark,
  runMemoryMaintenance,
  type PressureCandidate,
  type ResourceReport,
} from "./resources.ts";
import { harnessLogins, loginCodeSchemaPattern } from "./logins.ts";
import { DomainError, ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import { engineOf } from "./validation.ts";
import { secureEqual } from "./auth.ts";
import { Terminals } from "./terminal.ts";
import { workerShutdownDeadlineMs } from "./child-process.ts";
import { workerTerminalUpgrade } from "./terminal-socket.ts";
import {
  publish,
  observe,
  updateDescription,
  type FeedbackCache,
} from "./delivery.ts";
import { ciDue, ciWatch, followCi, repoPath } from "./ci.ts";
import { publishMain } from "./main-delivery.ts";
import { sessionSource, type AccessProvider } from "./sources.ts";
import { harnessCatalogs, updateAgentImage } from "./harnesses.ts";
import { generateTitle } from "./titles.ts";
import {
  readClaudeQuota,
  readClaudeResets,
  readCodexQuota,
  readAgyQuota,
  useClaudeReset,
  useCodexReset,
  quotaFailureMessage,
} from "./quotas.ts";
import { createAppClient, createArtifactDownloader } from "./app-client.ts";
import { provisionRepository } from "./repository-provisioning.ts";
import {
  rpcSchema,
  toolSchema,
  type AppCalls,
  type DeliveryTarget,
} from "./protocol.ts";
import { startTurn, type ActiveTurn, type TurnDeps } from "./turn.ts";
import { runningAgents } from "./turn-harness.ts";
import { executionFolders, releaseSessionFiles } from "./retention.ts";
import { releaseIdleDependencies } from "./idle-dependencies.ts";
import { runTool } from "./agent-tools.ts";
import {
  operate,
  runOperation,
  type EnvironmentDeps,
} from "./worker-environment.ts";
import { z } from "zod";
import {
  previewInUse,
  type CiReport,
  type Environment,
  type HarnessLoginState,
  type HarnessModel,
  type Session,
} from "../shared/types.ts";

const url = process.env.WORKSPACE_URL || "http://127.0.0.1:3080",
  token = process.env.WORKER_TOKEN;
if (!token) throw new Error("WORKER_TOKEN is required");
// Tests shorten the deadline; installations always use the default.
const shutdownDeadlineMs =
  Number(process.env.WORKER_SHUTDOWN_DEADLINE_MS) || workerShutdownDeadlineMs;
const config: WorkerConfig = {
  root: resolve(process.env.EXECUTION_DIR || "./data/workbench-runtime"),
  repositoryRoot: resolve(process.env.REPOSITORY_ROOT || "./repositories"),
  image: process.env.AGENT_IMAGE || "workspace-agent:local",
  containerPidsLimit: containerPidsLimit(
    process.env.CONTAINER_PIDS_LIMIT === undefined
      ? undefined
      : Number(process.env.CONTAINER_PIDS_LIMIT),
  ),
  buildCacheLimit: buildCacheLimit(process.env.BUILD_CACHE_LIMIT || undefined),
  codexAuthFile: process.env.CODEX_AUTH_FILE,
  claudeCredentialsFile: process.env.CLAUDE_CREDENTIALS_FILE,
  // Installations from before Antigravity keep its login beside Codex's.
  agyCredentialsFile:
    process.env.AGY_CREDENTIALS_FILE ||
    (process.env.CODEX_AUTH_FILE &&
      resolve(dirname(process.env.CODEX_AUTH_FILE), "agy-credentials.json")),
  deliveryToken: process.env.DELIVERY_TOKEN,
  publishHost: process.env.PUBLISH_HOST || undefined,
  previewPorts: process.env.PREVIEW_PORTS
    ? (process.env.PREVIEW_PORTS.split("-").map(Number) as [number, number])
    : undefined,
  engineImage: process.env.ENGINE_IMAGE || undefined,
  engineMemoryLimit: engineMemoryLimit(
    process.env.ENGINE_MEMORY_LIMIT || undefined,
  ),
  workerToken: token,
};
const configuredMemoryWatermarkBytes = parseMemoryWatermark(
  process.env.MEMORY_LOW_WATERMARK || undefined,
);
// Agents reach the tools endpoint here; a remote engine needs its own address.
const toolsUrl = `${process.env.WORKER_PUBLIC_URL || `http://host.docker.internal:${process.env.WORKER_PORT || 3081}`}/tools`;
const runtime = new Runtime(config),
  terminals = new Terminals(runtime),
  app = createAppClient(
    url,
    token,
    // An application that has ended must not hold up a worker that is leaving.
    (name) => leaving() && unrecorded.has(name),
  ),
  workerId = randomUUID(),
  scope = hash(config.root).slice(0, 16);
// Access to a project's source, per source and per use. The application
// answers it; DELIVERY_TOKEN, when set, answers every source.
const access: AccessProvider = async (target, kind) =>
  config.deliveryToken
    ? { token: config.deliveryToken }
    : app(
        "sourceAccess",
        { sourceId: target.sourceId, access: kind },
        target.projectId,
      );
const sourceOf = (target: Pick<DeliveryTarget, "project" | "session">) =>
  sessionSource(runtime, target.project, target.session.sourceId, access);
// The agent image's PATH, read once: rebuilds keep the same definition.
let agentPath: Promise<string[]> | undefined;
// Subscription sign-ins the owner starts in the workspace (server/logins.ts).
// A report that failed is sent again shortly while it is still the latest;
// status reports also carry the latest, so a lost one never strands a prompt.
const reportLogin = (state: HarnessLoginState, attempt = 0): void =>
  void app("logins", state).catch((e) => {
    console.error(`Sign-in report: ${redact(String(e))}`);
    if (attempt >= 3) return;
    setTimeout(
      () => {
        const current = logins
          .latest()
          .find((s) => s.harness === state.harness);
        if (current?.version === state.version) reportLogin(state, attempt + 1);
      },
      1_000 * 2 ** attempt,
    ).unref();
  });
const logins = harnessLogins(
  { ...config, scope },
  (state) => reportLogin(state),
  {
    signedIn: () => {
      void reportCatalogs();
      nextQuotaRefresh = 0;
    },
  },
);

let stopping = false;
let shutdown: Promise<void> | undefined;
let draining = false;
/** Stopping or draining, with no turn left to report. */
const leaving = () => (stopping || draining) && active.size === 0;
/**
 * Calls that only ask for work or describe the worker. Every other one may
 * record finished work, so it is retried through an application restart even
 * while the worker leaves.
 */
const unrecorded = new Set<keyof AppCalls>([
  "claim",
  "status",
  "titles",
  "environments",
  "imagesInUse",
  "deliveries",
  "retention",
  "session",
  "quotas",
  "quotaResets",
]);
/** Running turns, by execution. */
const active = new Map<string, ActiveTurn>();
/** When a turn last started in each session, for file retention. */
const turnStarted = new Map<string, number>();
/** Running environment operations and in-flight short RPC calls by session. */
const sessionActivity = createSessionActivity();
/** Agents' tool capabilities, valid only while their turn runs. */
const capabilities = new Map<string, { turn: ActiveTurn; expires: number }>();

/** For manual control, which prepares the environment once the turn ended. */
async function interruptSession(id: string) {
  const turns = [...active.values()].filter((x) => x.job.session.id === id);
  await Promise.all(turns.map((x) => x.interrupt({ prepares: true })));
  await Promise.all(turns.map((x) => x.promise));
}
const environmentDeps: EnvironmentDeps = {
  runtime,
  terminals,
  app,
  access,
  interruptSession,
};
const publishPreview = (id: string, state: RuntimeState) =>
  app(
    "preview",
    {
      generation: state.generation,
      preview: state.preview ?? { status: "none" },
      startup: state.startup,
    },
    id,
  );
runtime.onPreviewChanged = publishPreview;
const turnDeps: TurnDeps = {
  config,
  runtime,
  app,
  fetchAttachment: createArtifactDownloader(url, token, () => leaving()),
  toolsUrl,
  scope,
  agentPath: () => (agentPath ??= runtime.pathArgs(config.image)),
  access,
  stopping: () => stopping,
  refreshQuota: () => refreshQuota(),
  publishPreview,
};

const http = new Hono();
http.onError((e, c) =>
  c.json(
    { error: redact(e.message) },
    (e instanceof DomainError ? e.status : 400) as ContentfulStatusCode,
  ),
);
// The application's short environment calls, with the session's records.
http.post("/rpc", async (c) => {
  ensure(
    secureEqual(c.req.header("authorization") || "", `Bearer ${token}`),
    "Worker authorization required",
    401,
  );
  const { operation, input, ...target } = rpcSchema.parse(await c.req.json());
  return c.json(
    (await sessionActivity.trackRpc(target.session.id, () =>
      operate(environmentDeps, operation, target, input ?? {}),
    )) ?? null,
  );
});
// The owner signs in to a subscription from the workspace; the application
// relays the request and the code the owner pastes, never a credential.
http.post("/logins", async (c) => {
  ensure(
    secureEqual(c.req.header("authorization") || "", `Bearer ${token}`),
    "Worker authorization required",
    401,
  );
  const b = z
    .object({
      action: z.enum(["start", "input", "cancel"]),
      harness: z.enum(harnessIds),
      code: z.string().trim().regex(loginCodeSchemaPattern).optional(),
    })
    .parse(await c.req.json());
  ensure(!stopping, "The worker is stopping", 503);
  if (b.action === "start") return c.json(logins.start(b.harness));
  if (b.action === "input") {
    ensure(b.code, "Paste the code from the sign-in page", 400);
    return c.json(logins.input(b.harness, b.code!));
  }
  await logins.cancel(b.harness);
  return c.json({ ok: true });
});
// The owner uses one banked quota reset. Agents' tools never reach this: it
// takes the worker's own token. The answer names only how it ended.
http.post("/quota-resets", async (c) => {
  ensure(
    secureEqual(c.req.header("authorization") || "", `Bearer ${token}`),
    "Worker authorization required",
    401,
  );
  const { provider, ...request } = z
    .object({
      provider: z.enum(["codex", "claude"]),
      requestId: z.string().uuid(),
      ref: quotaResetsSchema.shape.ref,
      login: quotaLoginSchema,
      sendBefore: z.number(),
    })
    .parse(await c.req.json());
  ensure(!stopping, "The worker is stopping", 503);
  const outcome =
    provider === "codex"
      ? await useCodexReset(config, request)
      : await useClaudeReset(config, request, claudeVersion);
  console.log(`Quota reset · ${provider} · ${outcome}`);
  // The application takes only readings begun since as news of what is left,
  // so this time comes before the next one's; one under way may predate it.
  const doneAt = new Date().toISOString();
  void Promise.resolve(quotaRefresh).then(() => refreshQuota());
  return c.json({ outcome, doneAt });
});
// Short-lived capabilities bind agent tools to exactly one active execution; no infrastructure credential is exposed.
http.post("/tools", async (c) => {
  const cap = capabilities.get(
    (c.req.header("authorization") || "").replace(/^Bearer /, ""),
  );
  ensure(cap && cap.expires > Date.now(), "Session capability expired", 401);
  const result = await runTool(
    runtime,
    app,
    cap.turn,
    toolSchema.parse(await c.req.json()),
  );
  return c.json(result.body ?? null, result.status ?? 200);
});
const server = createServer(getRequestListener(http.fetch)),
  sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
restrictPeers(server, process.env.WORKER_PEERS);
server.on(
  "upgrade",
  workerTerminalUpgrade({
    token,
    sockets,
    session: async (id) => (await app("session", {}, id)).session,
    attach: (id, ws) => terminals.attach(id, ws),
    close: (id) => terminals.close(id),
  }),
);
server.listen(
  Number(process.env.WORKER_PORT || 3081),
  process.env.WORKER_HOST || "0.0.0.0",
);

let lastEngineMaintenance = 0,
  lastStorageReport = 0,
  lastFileRetention = 0,
  engineMaintenance: Promise<unknown> | undefined,
  storage: unknown;
// Sampled every minute beside other work; `docker stats` takes a few seconds.
let lastResourceReport = 0,
  resourceSample: Promise<unknown> | undefined,
  resources: ResourceReport | undefined;
function sampleResources() {
  if (resourceSample || Date.now() - lastResourceReport < 60_000) return;
  lastResourceReport = Date.now();
  resourceSample = runtime
    .resourceReport()
    .then((report) => (resources = report))
    .catch((e) => console.error(`Resource report: ${redact(String(e))}`))
    .finally(() => (resourceSample = undefined));
}
type Environments = Awaited<ReturnType<typeof app<"environments">>>;
// Runs beside agent turns: releases sleeping engines' storage (including
// engines that slept before sleep released them) and archived sessions'
// installed dependencies, containers, network and data, keeps the shared
// engine templates and their ready copies current, periodically removes
// orphaned resources, archived and idle projects' caches and unused images and
// refreshes the storage figures shown in diagnostics. Long-idle sessions give
// back installed dependencies too. Setup snapshots are bounded per project and
// removed when long unused or with archived and idle projects.
async function maintainStorage(environments: Environments) {
  await releaseIdleDependencies({
    environments,
    busy: (s, e) => working(s, e) || busySession(s.id),
    current: (id) => app("session", {}, id),
    release: (id, permit) => runtime.releaseDependencies(id, permit),
    stopping: () => stopping,
  });
  for (const id of await runtime.releasableEngines())
    await runtime.releaseEngine(id);
  // Archived sessions keep their source, but not installed dependencies,
  // containers or data other than what was saved as the project's data.
  for (const { session: s, project } of environments)
    if (s.archivedAt || project.archived) {
      await runtime.releaseDependencies(s.id);
      await runtime.releaseArchive(s.id);
    }
  await runtime.maintainEngineTemplates(
    environments
      .filter(
        ({ session: s, project }) =>
          !s.archivedAt && !project.archived && project.allowContainerEngine,
      )
      .map(({ environment: e }) => engineOf(e.definition)?.preload ?? []),
  );
  if (Date.now() - lastFileRetention > 60 * 60_000) {
    lastFileRetention = Date.now();
    await retainSessionFiles(environments);
  }
  if (Date.now() - lastStorageReport > 10 * 60_000) {
    lastStorageReport = Date.now();
    const archivedProjects = environments
      .filter(({ project }) => project.archived)
      .map(({ session: s }) => s.projectId);
    const orphans = [
      ...(await runtime.releaseOrphans()),
      ...(await runtime.releaseCaches(archivedProjects)),
    ];
    const setupCaches = await runtime.maintainSetupCaches(archivedProjects);
    if (setupCaches.length)
      console.log(`Removed unused setup snapshots: ${setupCaches.join(", ")}`);
    if (orphans.length)
      console.log(`Removed unused Docker resources: ${orphans.join(", ")}`);
    await releaseIdleCaches(environments);
    await runtime.pruneImages();
    await prunePulledImages();
    storage = await runtime.storageReport();
  }
}
/** Removes images the workbench pulled that nothing has used for a while. */
async function prunePulledImages() {
  try {
    // Without an answer the pass still runs, but removes nothing.
    const facts = await Promise.all([
      app("imagesInUse", {}),
      app("environments"),
    ]).catch((error) =>
      console.error(`Images in use: ${redact(String(error))}`),
    );
    const [inUse, environments = []] = facts ?? [];
    const removed = await runtime.prunePulledImages(
      inUse,
      environments
        .filter(({ session: s, project }) => s.archivedAt || project.archived)
        .map(({ session: s }) => s.id),
    );
    if (removed.length)
      console.log(`Removed unused pulled images: ${removed.join(", ")}`);
  } catch (error) {
    console.error(`Unused pulled images: ${redact(String(error))}`);
  }
}
/** Removes the shared caches of projects nobody used for `idleCacheRetentionMs`. */
async function releaseIdleCaches(environments: Environments) {
  try {
    const removed = await runtime.releaseIdleCaches(
      idleCacheProjects(environments).keys(),
      async (project) => {
        const sessions = idleCacheProjects(await app("environments")).get(
          project,
        );
        // Checked last, as work may start while the application answers.
        return stopping ||
          sessions?.some(busySession) ||
          [...active.values()].some((x) => x.job.project.id === project)
          ? undefined
          : sessions;
      },
    );
    if (removed.length)
      console.log(`Removed idle projects' caches: ${removed.join(", ")}`);
  } catch (error) {
    console.error(`Idle projects' caches: ${redact(String(error))}`);
  }
}
/**
 * Releases session files no later run reads (server/retention.ts), and an
 * archived session's runtime home and logs. A session where work starts
 * meanwhile keeps everything until the next pass.
 */
async function retainSessionFiles(environments: Environments) {
  let removed = 0;
  for (const { session: s } of environments) {
    if (stopping) return;
    const directory = runtime.directory(s.id);
    if (!existsSync(directory)) continue;
    const since = Date.now();
    const busy = () =>
      stopping ||
      (turnStarted.get(s.id) ?? 0) >= since ||
      [...active.values()].some((x) => x.job.session.id === s.id);
    if (busy()) continue;
    try {
      // An earlier turn's agent that couldn't be stopped; the next turn, or a
      // worker restart, stops it.
      if ((await runningAgents(runtime.run, scope, s.id)).length) continue;
      const facts = await app(
        "retention",
        { executions: executionFolders(directory) },
        s.id,
      );
      // As of `since`, unlike the listing: other maintenance ran after it, and
      // the session may have been restored and used meanwhile.
      const { archived } = facts;
      removed += (
        await releaseSessionFiles({
          directory,
          facts,
          archived,
          busy,
          pendingCredentials: (home) => hasCredentialReceipt(config, home),
        })
      ).length;
      if (archived)
        removed += (await runtime.releaseArchivedFiles(s.id, busy)).length;
    } catch (error) {
      // A session deleted meanwhile has nothing left to release.
      if (!(error instanceof DomainError && error.status === 404))
        console.error(
          `Session file retention for ${s.id}: ${redact(String(error))}`,
        );
    }
  }
  if (removed)
    console.log(`Released ${removed} unused session files and folders.`);
}
let nextQuotaRefresh = 0,
  quotaRefresh: Promise<unknown> | undefined;
const reportResets = (report: QuotaResetsReport) =>
  app("quotaResets", report).catch(() => {});
function refreshQuota() {
  if (quotaRefresh || stopping) return quotaRefresh;
  nextQuotaRefresh = Date.now() + 300_000;
  // On its own, so a slow answer holds up no quota reading.
  if (config.claudeCredentialsFile)
    void readClaudeResets(config, claudeVersion).then(reportResets);
  quotaRefresh = Promise.all(
    [
      [
        "codex",
        async (c: typeof config) => {
          const { quota, resets } = await readCodexQuota(c);
          void reportResets(resets);
          return quota;
        },
      ] as const,
      // Without a Claude login the quota dialog keeps explaining it is unavailable.
      ...(config.claudeCredentialsFile
        ? [["claude", (c: typeof config) => readClaudeQuota(c)] as const]
        : []),
      // Antigravity's quota needs its login; without one there is nothing to ask.
      ...(credentialGeneration(config, "antigravity")
        ? [["antigravity", readAgyQuota] as const]
        : []),
    ].map(([provider, read]) => {
      const started = Date.now();
      return read(config)
        .then((report) => app("quotas", report))
        .catch((error) => {
          const message = quotaFailureMessage(error);
          console.error(
            JSON.stringify({
              kind: "quota_failure",
              provider,
              at: new Date().toISOString(),
              durationMs: Date.now() - started,
              error: message,
            }),
          );
          return app("quotas", {
            provider,
            buckets: [],
            error: message,
          }).catch(() => {});
        });
    }),
  ).finally(() => {
    quotaRefresh = undefined;
  });
  return quotaRefresh;
}
let codexModels: HarnessModel[] = [],
  claudeVersion: string | undefined,
  nextTitles = 0,
  titling: Promise<unknown> | undefined;
// New sessions are renamed as soon as the model names them, beside agent turns.
// One title runs at a time, so its probe home never refreshes a login twice.
function nameSessions() {
  if (titling || stopping || Date.now() < nextTitles) return;
  if (!config.claudeCredentialsFile && !codexModels.length) return;
  nextTitles = Date.now() + 1000;
  titling = (async () => {
    for (const { sessionId, prompt } of await app("titles")) {
      if (stopping) break;
      const { title, usage } = await generateTitle(
        config,
        prompt,
        codexModels,
      ).catch((error) => {
        console.error(`Session title: ${redact(String(error))}`);
        return { title: undefined, usage: undefined };
      });
      await app("title", { title, usage }, sessionId);
    }
  })()
    .catch((error) => console.error(`Session titles: ${redact(String(error))}`))
    .finally(() => (titling = undefined));
}
/** Reports what the harnesses in the agent image offer the signed-in subscriptions. */
function reportCatalogs() {
  return harnessCatalogs(config, undefined, (harness, e) =>
    console.error(`Provider catalog · ${harness}: ${redact(String(e))}`),
  )
    .then((v) => {
      codexModels = v.find((c) => c.harness === "codex")?.models || [];
      const known = claudeVersion;
      claudeVersion = v
        .find((c) => c.harness === "claude")
        ?.version.match(/\d+\.\d+\.\d+/)?.[0];
      // Claude's resets can be read from now on.
      if (!known && claudeVersion) nextQuotaRefresh = 0;
      return app("harnesses", v);
    })
    .catch((e) => console.error(`Provider catalog: ${redact(String(e))}`));
}
// The worker keeps the agent image on the newest harness releases: it checks
// the registry every few hours and replaces the image only after a candidate
// built and still accepts every flag the worker passes (server/harnesses.ts).
// AGENT_IMAGE_UPDATE_HOURS=0 turns this off.
const imageUpdateHours = Number(process.env.AGENT_IMAGE_UPDATE_HOURS ?? 6);
let nextImageUpdate = Date.now() + 2 * 60_000,
  imageUpdate: Promise<unknown> | undefined,
  agentImage:
    | {
        versions?: Record<string, string>;
        checkedAt: string;
        updatedAt?: string;
        error?: string;
      }
    | undefined;
function maintainAgentImage() {
  if (
    imageUpdate ||
    stopping ||
    draining ||
    !(imageUpdateHours > 0) ||
    Date.now() < nextImageUpdate
  )
    return;
  nextImageUpdate = Date.now() + imageUpdateHours * 3600_000;
  imageUpdate = updateAgentImage({
    image: config.image,
    dockerfile: resolve(
      process.env.AGENT_DOCKERFILE || "deploy/agent.Dockerfile",
    ),
  })
    .then(async ({ updated, versions }) => {
      agentImage = {
        versions,
        checkedAt: new Date().toISOString(),
        updatedAt: updated ? new Date().toISOString() : agentImage?.updatedAt,
      };
      if (updated) {
        console.log(
          `Agent image updated to ${harnessIds.map((id) => `${harnessInfo[id].product} ${versions[id]}`).join(" and ")}.`,
        );
        agentPath = undefined;
        await reportCatalogs();
      }
    })
    .catch((e) => {
      agentImage = {
        ...agentImage,
        checkedAt: new Date().toISOString(),
        error: redact(String(e)).slice(-1000),
      };
      console.error(`Agent image update: ${agentImage.error}`);
      // A failed build is retried sooner than the regular check.
      nextImageUpdate = Math.min(nextImageUpdate, Date.now() + 3600_000);
    })
    .finally(() => (imageUpdate = undefined));
}
// Status reports this worker process sent, in order.
let statusSequence = 0;
const status = (value: "ready" | "draining" | "stopping") =>
  app("status", {
    id: workerId,
    status: value,
    ...(value !== "stopping" && {
      storage,
      resources,
      // Whether each subscription has a login of the right format; never its contents.
      subscriptions: perHarness((id) => !!credentialGeneration(config, id)),
      agentImage,
      activeLogins: logins.states().map((s) => s.harness),
      logins: logins.latest(),
      // When this sample was taken, so a delayed report can't undo a newer
      // sign-in state.
      loginSnapshot: { sequence: ++statusSequence, version: logins.version() },
    }),
    ...workerHealth(config.root),
  });
/** Whether the session had work when it was listed. */
const working = (s: Session, e: Environment) =>
  !!s.writer ||
  !!s.activeExecutionId ||
  e.operation?.status === "queued" ||
  e.operation?.status === "running";
const busySession = (id: string) =>
  [...active.values()].some((x) => x.job.session.id === id) ||
  sessionActivity.busy(id) ||
  terminals.active(id);
async function sleepEnvironment(id: string): Promise<boolean> {
  if (busySession(id)) return false;
  try {
    await runtime.sleep(id);
  } catch (error) {
    console.error(`Sleep ${id}: ${redact(String(error))}`);
    return false;
  }
  await app("sleep", {}, id).catch((error) => {
    // Work started meanwhile; it prepares the environment again.
    if (!(error instanceof DomainError && error.status === 409)) throw error;
  });
  return true;
}
const eligiblePressureCandidates = (
  environments: Environments,
): PressureCandidate[] =>
  environments
    .filter(
      ({ environment: e, session: s }) =>
        ["ready", "failed"].includes(e.status) &&
        !working(s, e) &&
        !busySession(s.id),
    )
    .map(({ environment: e, session: s }) => ({
      id: s.id,
      lastUsedAt: e.lastUsedAt,
    }));
/** Environments that idled or were archived go to sleep; returns remaining eligible candidates. */
async function sleepNormalIdle(
  environments: Environments,
): Promise<PressureCandidate[]> {
  const pressureCandidates: PressureCandidate[] = [];
  for (const { environment: e, session: s, project } of environments) {
    if (stopping) return pressureCandidates;
    runtime.resumePreviewCheck(s.id);
    const state = runtime.state(s.id);
    if (
      state?.status === "ready" &&
      state.preview?.attempt === e.preview?.attempt &&
      JSON.stringify(state.preview) !== JSON.stringify(e.preview)
    )
      await publishPreview(s.id, state);
    const idle =
      Date.now() - Date.parse(e.lastUsedAt) > e.definition.idleMinutes * 60_000;
    // Archived sessions accept no work, so they sleep without waiting for
    // the idle period. A failed environment nobody works on sleeps too, so
    // its engine storage is not kept indefinitely. Nor may pre-merge tests a
    // stopped worker left keep running until someone works here again.
    const archived = !!(s.archivedAt || project.archived);
    if (
      ["ready", "failed"].includes(e.status) &&
      !working(s, e) &&
      !busySession(s.id)
    ) {
      if (idle || archived || runtime.testsMayRun(s.id)) {
        await sleepEnvironment(s.id);
      } else {
        pressureCandidates.push({ id: s.id, lastUsedAt: e.lastUsedAt });
      }
    }
  }
  return pressureCandidates;
}
/** Stops previews nobody uses; the application checks use and work again. */
async function stopUnusedPreviews(environments: Environments): Promise<void> {
  for (const { environment: e, session: s } of environments) {
    if (stopping) return;
    if (working(s, e) || busySession(s.id) || previewInUse(e)) continue;
    await runtime
      .stopUnusedPreview(
        s.id,
        async (current) => (await app("previewStop", current, s.id)).stop,
      )
      .catch((error) =>
        console.error(`Stopping the preview: ${redact(String(error))}`),
      );
  }
}
/** Environments, storage, quotas and status, about every 20 seconds. */
async function maintenance() {
  if (Date.now() >= nextQuotaRefresh) refreshQuota();
  sampleResources();
  maintainAgentImage();
  await status("ready");
  await runMemoryMaintenance({
    listEnvironments: () => app("environments"),
    host: hostResources,
    watermarkBytes: configuredMemoryWatermarkBytes,
    stopUnusedPreviews,
    sleepNormalIdle,
    pressureCandidates: eligiblePressureCandidates,
    sessions: () => resources?.sessions,
    canEvict: (c) => !busySession(c.id),
    evict: async (c) => {
      const slept = await sleepEnvironment(c.id);
      if (slept)
        console.log(
          `Slept ${c.id} under memory pressure (${Math.round(c.memoryBytes / 1024 ** 2)} MiB estimated).`,
        );
      return slept;
    },
    maintainStorage: (environments) => {
      if (!engineMaintenance && Date.now() - lastEngineMaintenance > 60_000) {
        lastEngineMaintenance = Date.now();
        engineMaintenance = maintainStorage(environments)
          .catch((e) =>
            console.error(`Storage maintenance: ${redact(String(e))}`),
          )
          .finally(() => (engineMaintenance = undefined));
      }
    },
    stopping: () => stopping,
  });
}
/**
 * Follows GitHub Actions on the commit a main merge pushed, at a modest pace,
 * until every run finished or the watch timed out. A reading that fails is
 * recorded and retried; it never changes the merged delivery's status.
 */
async function followMerge(target: DeliveryTarget) {
  const { delivery: d } = target;
  if (!d.ci || !ciDue(d.ci)) return;
  const source = sourceOf(target);
  let report: CiReport;
  try {
    ensure(source, "The session's repository is no longer configured");
    const secret = await source.access("read");
    ensure(secret, "Connect GitHub to follow CI after the merge");
    report = await followCi(repoPath(source.target.remote), d.ci, secret);
  } catch (error) {
    const at = new Date().toISOString();
    const expired =
      Date.now() - Date.parse(d.ci.startedAt) >= ciWatch.timeoutMs;
    report = {
      ...d.ci,
      checkedAt: at,
      error: redact(String(error)).slice(-1000),
      ...(expired && { status: "timed_out" as const, completedAt: at }),
    };
  }
  await app("deliveryCi", { report }, d.id).catch((error) =>
    console.error(`CI report: ${redact(String(error))}`),
  );
}
/** Publishes reviewed deliveries and follows published pull requests. */
async function deliveries() {
  for (const target of await app("deliveries")) {
    if (stopping) return;
    await deliver(target);
  }
}
// Failure feedback already read per PR head (server/delivery.ts).
const feedbackCache: FeedbackCache = new Map();
async function deliver(target: DeliveryTarget) {
  const { delivery: d } = target;
  if (d.ciWatching && d.status === "merged") return followMerge(target);
  let lease: string | undefined;
  try {
    const source = sourceOf(target);
    ensure(source, "The session's repository is no longer configured");
    const secret = await source.access(
      d.descriptionUpdateRequested || d.status === "ready" ? "write" : "read",
    );
    ensure(secret, "Connect GitHub to deliver or follow a pull request");
    if (d.descriptionUpdateRequested) {
      await updateDescription(target, secret);
      await app("deliveryUpdate", { descriptionUpdateRequested: false }, d.id);
    } else if (d.status === "ready") {
      let claimed: Awaited<ReturnType<typeof app<"deliveryClaim">>>;
      try {
        claimed = await app("deliveryClaim", {}, d.id);
      } catch (error) {
        // The session is briefly busy, the merge waits its turn or the delivery
        // changed; reconsider it on the next pass. A lost response says nothing
        // about the delivery either: what the claim did stands.
        if (!(error instanceof DomainError && error.status === 409))
          console.error(`Delivery claim: ${redact(String(error))}`);
        return;
      }
      const leaseToken = (lease = claimed.leaseToken);
      const renew = setInterval(
        () =>
          void app("deliveryHeartbeat", { leaseToken }, d.id).catch(() => {}),
        30_000,
      );
      try {
        // The claim's project is current: its source may have changed.
        const claimedSource = sourceOf(claimed);
        const result =
          claimed.delivery.mode === "merge_main"
            ? await publishMain(runtime, claimed, claimedSource, (squash) =>
                app("deliverySquash", { leaseToken, squash }, d.id),
              )
            : await publish(runtime, claimed, claimedSource);
        await app("deliveryUpdate", { leaseToken, ...result }, d.id);
        if (
          claimed.delivery.mode === "merge_main" &&
          result.status === "merged"
        ) {
          // The owner opted in to new sessions starting from merged data.
          if (claimed.project.data?.promoteOnMerge)
            await saveProjectData(runtime, d.sessionId, claimed.project)
              .then((saved) => app("projectData", saved, claimed.project.id))
              .catch((error) =>
                console.error(
                  `Could not update project data after merging: ${redact(String(error))}`,
                ),
              );
          // The local launcher updates itself when this was its own origin.
          process.send?.({
            type: "main-published",
            remote: claimed.project.sources.find(
              (r) => r.id === claimed.session.sourceId,
            )?.remote,
          });
        }
      } finally {
        clearInterval(renew);
      }
    } else if (d.prNumber) {
      const result = await observe(target, secret, fetch, feedbackCache);
      if ("feedback" in result && typeof result.feedback === "string")
        await app(
          "deliveryFeedback",
          {
            content: result.feedback,
            at: "at" in result ? result.at : undefined,
            checks: "checks" in result ? result.checks : undefined,
          },
          d.id,
        );
      else await app("deliveryUpdate", result, d.id);
    }
  } catch (error) {
    await app(
      "deliveryUpdate",
      d.descriptionUpdateRequested
        ? {
            descriptionUpdateRequested: false,
            descriptionError: redact(String(error)).slice(-5000),
          }
        : {
            ...(lease && { leaseToken: lease }),
            status: "blocked",
            error: redact(String(error)).slice(-5000),
          },
      d.id,
    ).catch(() => {});
  }
}

/** Repeats `task` every `ms` until the worker stops; failures are logged. */
function every(name: string, ms: number, task: () => Promise<unknown>) {
  return (async () => {
    while (!stopping) {
      if (!draining)
        await task().catch((error) =>
          console.error(`${name}: ${redact(String(error))}`),
        );
      for (let waited = 0; waited < ms && !stopping; waited += 250)
        await delay(250);
    }
  })();
}

function stop() {
  if (shutdown) return shutdown;
  stopping = true;
  let phase = "stopping agent turns";
  // Leave the application running to record paused turns and checkpoints.
  // A stuck subprocess, provider or network call must not hold shutdown forever.
  const deadline = setTimeout(() => {
    console.error(
      `Worker shutdown timed out while ${phase}. Saved session data is retained; final pause reporting may be incomplete.`,
    );
    process.exit(1);
  }, shutdownDeadlineMs);
  shutdown = (async () => {
    // Background image copies can be large; close their clients and let their
    // normal failure cleanup finish before waiting for maintenance to settle.
    runtime.cancelTransfers();
    // A slow status request must not delay stopping the agents.
    const stopped = status("stopping").catch(() => {});
    await Promise.allSettled([...active.values()].map((x) => x.halt()));
    phase = "finishing worker polling";
    await claiming;
    // A claim already in flight may have returned during shutdown. Stop it
    // too before waiting for its normal checkpoint/completion path.
    await Promise.allSettled([...active.values()].map((x) => x.halt()));
    phase = "saving turns";
    await Promise.allSettled([...active.values()].map((x) => x.promise));
    phase = "finishing background work";
    await Promise.allSettled([
      stopped,
      background,
      quotaRefresh,
      titling,
      engineMaintenance,
      logins.stop(),
    ]);
    phase = "closing preview checks and terminals";
    await runtime.stopPreviewChecks();
    await terminals.stop();
    // Upgraded connections aren't closed by closeAllConnections. Once saved
    // work is flushed, terminate them rather than waiting for a peer handshake.
    for (const ws of sockets.clients) ws.terminate();
    server.close();
    server.closeAllConnections();
    clearTimeout(deadline);
    // Operations still running are abandoned: their leases expire and the
    // application reports them as interrupted.
    process.exit(0);
  })().catch((error) => {
    console.error(
      `Worker shutdown failed while ${phase}: ${redact(String(error))}`,
    );
    process.exit(1);
  });
  return shutdown;
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
// The local development launcher restarts the worker after code changes by
// asking it to drain: claim nothing new, then exit once no turn or operation
// is running, so a reload never interrupts an agent. IPC also allows a
// graceful stop on Windows.
process.channel?.unref();
process.on("message", (message) => {
  if (message === "stop") void stop();
  else if (message === "drain") draining = true;
});
// It never outlives the launcher that started it.
process.on("disconnect", () => void stop());
if (process.send && !process.connected) void stop();
// A hosted update (deploy/update.sh) asks the same with SIGUSR2.
process.on("SIGUSR2", () => (draining = true));

let background: Promise<unknown> = Promise.resolve();
// Reconcile orphan agent processes before granting any new session writer. Runtime services remain running.
const claiming = (async () => {
  await runtime.recoverEngineCopies();
  for (const role of ["agent", "subscription-probe"]) {
    const orphans = await command("docker", [
      "ps",
      "-q",
      "--filter",
      `label=workbench.worker=${scope}`,
      "--filter",
      `label=workbench.role=${role}`,
    ]);
    if (orphans.code)
      throw new Error(`Cannot inspect orphan ${role} containers`);
    for (const name of orphans.stdout.trim().split("\n").filter(Boolean))
      await stopSubscriptionContainer(name);
  }
  await recoverCredentials(config, (harness, outcome) => {
    console.log(`Subscription recovery · ${harness} · ${outcome}`);
  });
  // The local launcher waits for this before an update counts as installed.
  if (process.connected)
    process.send!({ type: "service-started" }, undefined, {}, () => {});
  void reportCatalogs();
  // A sign-in a previous worker left running can no longer be completed. It
  // holds no shared login, so it is stopped beside claiming.
  void command("docker", [
    "ps",
    "-q",
    "--filter",
    `label=workbench.worker=${scope}`,
    "--filter",
    "label=workbench.role=login",
  ])
    .then(async (found) => {
      for (const name of found.stdout.trim().split("\n").filter(Boolean))
        await stopSubscriptionContainer(name).catch(() => {});
    })
    .catch(() => {});
  // Maintenance and deliveries run beside claiming: a slow push or Docker
  // call never delays the next turn.
  background = Promise.all([
    every("Maintenance", 20_000, maintenance),
    every("Deliveries", 20_000, deliveries),
  ]);
  let lastDrainReport = 0;
  while (!stopping) {
    if (draining) {
      if (active.size === 0 && sessionActivity.operationsCount === 0) {
        // Resolve claiming before stop waits for it.
        void stop();
        break;
      }
      // Queued sessions show that they wait for this restart, not for capacity.
      if (Date.now() - lastDrainReport > 20_000) {
        lastDrainReport = Date.now();
        await status("draining").catch((e) => console.error(redact(String(e))));
      }
      await delay(500);
      continue;
    }
    try {
      nameSessions();
      const work = await app("claim");
      if (work && stopping) {
        // The claim reached the application before stop. Release a turn's
        // lease without starting preparation or an agent; an operation's
        // lease expires and the application reports it interrupted.
        if (work.kind === "turn")
          await app(
            "complete",
            {
              leaseToken: work.job.execution.leaseToken!,
              status: "paused",
              output: "",
              error: "Interrupted by owner or worker shutdown",
            },
            work.job.execution.id,
          );
        break;
      }
      if (work?.kind === "turn") {
        const turn = startTurn(turnDeps, work.job, capabilities);
        active.set(work.job.execution.id, turn);
        turnStarted.set(work.job.session.id, Date.now());
        void turn.promise.finally(() => active.delete(work.job.execution.id));
      } else if (work?.kind === "repository") {
        void sessionActivity.trackOperation(undefined, () =>
          provisionRepository(app, work.job),
        );
      } else if (work?.kind === "operation") {
        void sessionActivity.trackOperation(work.job.session.id, () =>
          runOperation(environmentDeps, work.job),
        );
      }
    } catch (error) {
      console.error(redact(String(error)));
    }
    await delay(500);
  }
})();
await claiming;
