import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { resolve } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { z } from "zod";
import { Runtime, hash, projectTmpfs } from "./runtime.ts";
import { workerHealth } from "./worker-health.ts";
import { saveProjectData } from "./data-snapshots.ts";
import {
  command,
  runWithCredentials,
  recoverCredentials,
  stopSubscriptionContainer,
  harnessArgs,
  type WorkerConfig,
} from "./execution.ts";
import {
  contextFor,
  contextParts,
  promptFor,
  turnCommitMessage,
  shouldRunFullTests,
  withoutRuntime,
} from "./turn-context.ts";
import {
  activityEvents,
  claudeConversation,
  codexConversation,
  codexRolloutUsage,
  parseProvider,
  progressEvent,
  reviewVerdict,
  preInferenceAuthFailure,
  UsageMeter,
  type ActivityEntry,
  type ProviderResult,
} from "./providers.ts";
import {
  loadProviderPhase,
  saveProviderPhase,
  loadNativeContinuation,
  saveNativeContinuation,
} from "./provider-phase.ts";
import { DomainError, ensure, redact } from "./domain.ts";
import {
  failureLine,
  fixPrompt,
  flaggable,
  flagsUnsaved,
  knownFailure,
  maxFixRounds,
  pendingAttempt,
  proofRefusal,
  proveDefinition,
  proveUnchanged,
  validationRecord,
  type Attempt,
  type CheckFailure,
  type Proof,
} from "./environment-proof.ts";
import { definitionSchema, engineOf } from "./validation.ts";
import { secureEqual } from "./auth.ts";
import { Terminals } from "./terminal.ts";
import { workerTerminalUpgrade } from "./terminal-socket.ts";
import {
  publish,
  observe,
  updateDescription,
  type DeliveryTarget,
} from "./delivery.ts";
import { harnessCatalogs } from "./harnesses.ts";
import { generateTitle } from "./titles.ts";
import {
  readClaudeQuota,
  readCodexQuota,
  quotaFailureMessage,
} from "./quotas.ts";
import {
  integrateMain,
  publishMain,
  reusableMainReview,
} from "./main-delivery.ts";
import { addUsage, usageLine } from "../shared/usage.ts";
import type {
  ExecutionContext,
  Job,
  TokenUsage,
  Session,
  Environment,
  Project,
  HarnessModel,
  DefinitionValidation,
} from "../shared/types.ts";
const url = process.env.WORKSPACE_URL || "http://127.0.0.1:3080",
  token = process.env.WORKER_TOKEN;
if (!token) throw new Error("WORKER_TOKEN is required");
const config: WorkerConfig = {
  root: resolve(process.env.EXECUTION_DIR || "./data/workbench-runtime"),
  repositoryRoot: resolve(process.env.REPOSITORY_ROOT || "./repositories"),
  image: process.env.AGENT_IMAGE || "workspace-agent:local",
  codexAuthFile: process.env.CODEX_AUTH_FILE,
  claudeCredentialsFile: process.env.CLAUDE_CREDENTIALS_FILE,
  deliveryToken: process.env.DELIVERY_TOKEN,
  publishHost: process.env.PUBLISH_HOST || undefined,
  previewPorts: process.env.PREVIEW_PORTS
    ? (process.env.PREVIEW_PORTS.split("-").map(Number) as [number, number])
    : undefined,
  engineImage: process.env.ENGINE_IMAGE || undefined,
  workerToken: token,
};
// Agents reach the tools endpoint here; a remote engine needs its own address.
const toolsUrl = `${process.env.WORKER_PUBLIC_URL || `http://host.docker.internal:${process.env.WORKER_PORT || 3081}`}/tools`;
const runtime = new Runtime(config),
  terminals = new Terminals(runtime),
  workerId = randomUUID(),
  scope = hash(config.root).slice(0, 16);
// The agent image's PATH, read once: rebuilds keep the same definition.
let agentPath: Promise<string[]> | undefined;
async function api(path: string, body: unknown = {}) {
  let r: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      r = await fetch(`${url}/api/worker${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      break;
    } catch (error) {
      // A refused connection never reached the application, so it is safe to
      // retry while the application restarts during local development.
      if (
        attempt >= 30 ||
        (error as { cause?: { code?: string } }).cause?.code !== "ECONNREFUSED"
      )
        throw error;
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  const v = await r.json();
  if (!r.ok)
    throw new DomainError(
      v.error || `Worker API returned ${r.status}`,
      r.status,
    );
  return v;
}
let stopping = false;
let polling: Promise<void> = Promise.resolve();
let shutdown: Promise<void> | undefined;
const active = new Map<
  string,
  {
    job: Job;
    promise: Promise<void>;
    interrupt: () => Promise<void>;
    /** Adds an entry to the running execution's activity. */
    record?: (entry: ActivityEntry) => void;
  }
>();
const capabilities = new Map<string, { job: Job; expires: number }>();
// Commit subjects agents give for their own changes, by execution.
const commitMessages = new Map<string, string>();
// Running summaries of the session's changes, recorded once per turn after its checkpoint.
const summaries = new Map<string, string>();
// Definitions each execution's agent tried to save, in order.
const attempts = new Map<string, Attempt[]>();
async function current(
  id: string,
): Promise<{ session: Session; environment: Environment; project: Project }> {
  return api(`/session/${id}`);
}
async function interruptSession(id: string) {
  await Promise.all(
    [...active.values()]
      .filter((x) => x.job.session.id === id)
      .map((x) => x.interrupt()),
  );
  await Promise.all(
    [...active.values()]
      .filter((x) => x.job.session.id === id)
      .map((x) => x.promise),
  );
}
async function operate(operation: string, id: string, input: any) {
  const { session: s, environment: e, project: p } = await current(id);
  if (["write", "command", "restore"].includes(operation))
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Manual writer required",
      409,
    );
  switch (operation) {
    case "configure":
      ensure(
        !s.activeExecutionId &&
          s.writer !== "delivery" &&
          s.writer !== "handoff",
        "Stop active work before configuration",
        409,
      );
      await terminals.close(id);
      return runtime.configure(id, input.definition);
    case "prepare":
      ensure(
        !s.activeExecutionId && s.writer !== "agent" && s.writer !== "delivery",
        "Stop active work before preparing the environment",
        409,
      );
      return runtime.prepare(
        s,
        e,
        p,
        config.deliveryToken || (await api("/github/token")).token,
      );
    // The owner's save: the same proof an agent's save gets, of the
    // definition already configured in the session.
    case "prove": {
      ensure(
        !s.activeExecutionId && s.writer !== "agent" && s.writer !== "delivery",
        "Stop active work before validating the environment",
        409,
      );
      // The application names the definition it saved; a session configured
      // differently since then supersedes the proof.
      const definition = definitionSchema.parse(input.definition);
      // No shell runs beside the proof, and the code it proves stays as it
      // was asked for: a checkout that changed meanwhile proves nothing.
      await terminals.close(id);
      const { state, proof } = await proveUnchanged(
        () => runtime.workTree(id),
        async () =>
          proveDefinition(
            runtime,
            { session: s, environment: e, project: p },
            definition,
            {
              apply: false,
              token: config.deliveryToken || (await api("/github/token")).token,
            },
          ),
      );
      return {
        ...pickEnvironment(state),
        error: state.status === "failed" ? proof.error : undefined,
        proof: {
          definition,
          superseded: proof.superseded,
          passed: proof.passed,
          step: proof.step,
          exitCode: proof.exitCode,
          error: proof.error,
        },
      };
    }
    case "prepare-manual": {
      ensure(
        !s.activeExecutionId &&
          (s.writer === "handoff" || s.writer === "owner") &&
          !s.readOnly,
        "Manual handoff required",
        409,
      );
      const { state, error } = await runtime.prepareManual(
        { session: s, environment: e, project: p },
        config.deliveryToken || (await api("/github/token")).token,
      );
      return { ...pickEnvironment(state), error };
    }
    case "files":
      return runtime.files(
        id,
        z.boolean().optional().parse(input.includeIgnored) ?? false,
      );
    case "refresh":
      ensure(
        !s.activeExecutionId && (!s.writer || s.writer === "owner"),
        "Stop active work before rebuilding preview",
        409,
      );
      return runtime.refreshPreview(id, input.force === true);
    case "read":
      return runtime.read(id, z.string().parse(input.path));
    case "write":
      return runtime.write(
        id,
        z.string().parse(input.path),
        z.string().max(1_000_000).parse(input.content),
        z.string().parse(input.version),
      );
    case "diff":
      return runtime.diff(id);
    case "logs":
      return runtime.logs(id);
    case "checkpoint":
      ensure(!s.activeExecutionId, "Agent still holds writer", 409);
      return runtime.checkpoint(id, z.string().max(200).parse(input.label));
    case "restore":
      return runtime.restore(id, z.string().parse(input.revision));
    case "command":
      return runtime.exec(id, z.string().max(20_000).parse(input.script));
    case "interrupt":
      await interruptSession(id);
      return { ok: true };
    case "terminal-close":
      await terminals.close(id);
      return { ok: true };
    case "sleep":
      ensure(!s.writer && !s.activeExecutionId, "Environment is busy", 409);
      return runtime.sleep(id);
    case "reset-data":
      ensure(!s.writer && !s.activeExecutionId, "Environment is busy", 409);
      await runtime.sleep(id);
      return runtime.resetData(id);
    case "save-data":
      return saveProjectData(runtime, id, p);
    default:
      throw new DomainError("Unsupported environment operation");
  }
}
const app = new Hono();
app.onError((e, c) =>
  c.json(
    { error: redact(e.message) },
    (e instanceof DomainError ? e.status : 400) as any,
  ),
);
app.post("/rpc", async (c) => {
  ensure(
    secureEqual(c.req.header("authorization") || "", `Bearer ${token}`),
    "Worker authorization required",
    401,
  );
  const b = z
    .object({
      operation: z.string(),
      session: z.object({ id: z.string() }),
      input: z.unknown().optional(),
    })
    .parse(await c.req.json());
  return c.json(await operate(b.operation, b.session.id, b.input || {}));
});
// Short-lived capabilities bind agent tools to exactly one active execution; no infrastructure credential is exposed.
app.post("/tools", async (c) => {
  const cap = capabilities.get(
    (c.req.header("authorization") || "").replace(/^Bearer /, ""),
  );
  ensure(cap && cap.expires > Date.now(), "Session capability expired", 401);
  const { execution: e, session: s } = cap.job;
  await api(`/executions/${e.id}/context`, { leaseToken: e.leaseToken });
  const b = z
    .object({
      operation: z.enum([
        "diagnostics",
        "logs",
        "diff",
        "artifact",
        "environment",
        "validate",
        "command",
        "wait_preview",
        "commit_message",
        "summary",
        "resolve_conflicts",
        "workspace",
      ]),
      action: z.string().max(100).optional(),
      input: z.unknown().optional(),
      command: z.string().max(20_000).optional(),
      message: z.string().trim().min(1).max(120).optional(),
      content: z.string().trim().min(1).max(20_000).optional(),
      paths: z.array(z.string().min(1).max(1000)).max(1000).optional(),
      definition: definitionSchema.optional(),
      // Saves a definition whose test command still fails, for a later turn to fix.
      flag: z.object({ reason: z.string().trim().min(1).max(1000) }).optional(),
      artifact: z
        .object({
          kind: z.enum(["plan", "document", "test", "log", "screenshot"]),
          name: z.string().max(200),
          content: z.string().max(6_000_000),
          mime: z.string().max(100),
        })
        .optional(),
    })
    .parse(await c.req.json());
  if (b.operation === "resolve_conflicts") {
    const state = await current(s.id);
    ensure(
      e.kind === "integration" &&
        cap.job.delivery?.mode === "merge_main" &&
        e.editable &&
        !state.session.readOnly &&
        state.session.writer === "agent" &&
        state.session.activeExecutionId === e.id,
      "Only the active main integration can resolve conflicts",
      409,
    );
    ensure(b.paths, "Conflict paths are required");
    return c.json(await runtime.resolveMergeConflicts(s.id, b.paths));
  }
  // Workspace sessions read and act on the owner's other projects; the
  // application checks the lease, the action and the turn's permissions.
  if (b.operation === "workspace") {
    ensure(b.action, "Action is required");
    return c.json(
      await api(`/executions/${e.id}/workspace`, {
        leaseToken: e.leaseToken,
        action: b.action,
        input: b.input,
      }),
    );
  }
  if (b.operation === "commit_message") {
    ensure(e.editable, "Only a writable turn changes code", 409);
    ensure(b.message, "Message is required");
    commitMessages.set(e.id, b.message.replace(/\s+/g, " "));
    return c.json({ ok: true });
  }
  if (b.operation === "summary") {
    ensure(e.editable, "Only a writable turn changes code", 409);
    ensure(b.content, "Content is required");
    summaries.set(e.id, b.content);
    return c.json({ ok: true });
  }
  if (
    b.operation === "environment" ||
    b.operation === "command" ||
    b.operation === "validate"
  ) {
    const state = await current(s.id);
    ensure(
      e.editable && !state.session.readOnly && state.session.writer === "agent",
      "This execution does not hold a writable session capability",
      409,
    );
    // The Workspace has no application; its environment changes only
    // through the owner, never from its own agent.
    ensure(
      b.operation !== "environment" || !state.project.scope,
      "Workspace sessions have no environment to change; act on other sessions with the workspace operation",
      409,
    );
    if (b.operation === "validate") {
      const run = await runtime.validate(s.id);
      active.get(e.id)?.record?.({
        kind:
          run.status === "failed" || run.status === "timed_out"
            ? "error"
            : "output",
        title: `Test command ${run.status.replace("_", " ")}${run.cached ? " (reused passing result)" : ""}`,
        detail:
          `$ ${runtime.state(s.id)?.definition.test ?? ""}\n${run.output}`.slice(
            -50_000,
          ),
      });
      return c.json(run);
    }
    if (b.operation === "command") {
      ensure(b.command, "Command is required");
      const result = await runtime.exec(s.id, b.command);
      // Command output is part of the turn's work, not a result to keep.
      active.get(e.id)?.record?.({
        kind: result.code === 0 ? "output" : "error",
        title: `Command exited with code ${result.code}: ${firstLineOf(b.command)}`,
        detail: `$ ${b.command}\n${result.output}`.slice(-50_000),
      });
      return c.json(result);
    }
    ensure(
      !b.flag || b.definition,
      "Flag a definition: pass it with flag",
      400,
    );
    const turn = attempts.get(e.id) ?? [];
    attempts.set(e.id, turn);
    if (b.definition) {
      const refusal = proofRefusal(turn, !!b.flag);
      ensure(!refusal, refusal!, 409);
    }
    const definition =
      b.definition ??
      runtime.infer(
        s.id,
        runtime.state(s.id)?.definition ?? state.environment.definition,
      );
    // A retry without a definition prepares again; saving one also proves its test.
    const { state: result, proof } = b.definition
      ? await proveDefinition(runtime, state, definition, {
          phase: (title, detail) =>
            active.get(e.id)?.record?.({ kind: "event", title, detail }),
        })
      : await runtime.configure(s.id, definition).then(async () => {
          const prepared = await runtime.prepareChecked(
            state,
            undefined,
            undefined,
            // An explicit retry gets the full wait even after an earlier timeout.
            { fullPreviewWait: true },
          );
          return {
            state: prepared.state,
            proof: {
              passed: !prepared.error,
              error: prepared.error,
            } as Proof,
          };
        });
    const error = result.status === "failed" ? proof.error : undefined;
    await api(`/executions/${e.id}/evidence`, {
      leaseToken: e.leaseToken,
      environment: { ...pickEnvironment(result), error },
    });
    if (!b.definition) {
      if (proof.error)
        return c.json({ ...pickEnvironment(result), error }, 422);
      return c.json({ ...pickEnvironment(result), savedToProject: false });
    }
    const attempt: Attempt = { definition: result.definition, proof };
    turn.push(attempt);
    if (proof.validation && proof.validation.status !== "skipped")
      await api(`/executions/${e.id}/evidence`, {
        leaseToken: e.leaseToken,
        artifact: {
          kind: "test",
          name: `Environment validation: ${result.definition.test}`.slice(
            0,
            200,
          ),
          mime: "text/plain",
          content: `Exit code: ${proof.validation.code}${proof.validation.cached ? " (reused passing result)" : ""}\n${proof.validation.output}`,
        },
      });
    const flagged = !proof.passed && !!b.flag && flaggable(proof);
    if (!proof.passed && !flagged)
      return c.json(
        {
          ...pickEnvironment(result),
          error: proof.error,
          step: proof.step,
          exitCode: proof.exitCode,
          savedToProject: false,
          next:
            b.flag && !flaggable(proof)
              ? "Only a definition whose setup and start succeed can be flagged. The project keeps its definition; fix setup or start, or explain what is needed."
              : "Not saved. The definition stays applied to this session. Fix the cause and call environment again; if only the test command fails and you cannot fix it, call environment with the definition and flag:{reason}.",
        },
        422,
      );
    // Only a definition that prepared and passed its test, or that the agent
    // flagged after trying to fix it, becomes the project default.
    attempt.saved = await saveProjectDefinition(
      e,
      result,
      validationRecord(proof, "agent", result.revision, b.flag?.reason),
    );
    return c.json({
      ...pickEnvironment(result),
      savedToProject: true,
      validation: attempt.saved,
    });
  }
  if (b.operation === "diagnostics")
    return c.json(
      await api(`/executions/${e.id}/context`, { leaseToken: e.leaseToken }),
    );
  if (b.operation === "wait_preview")
    return c.json(pickEnvironment(await runtime.waitForPreview(s.id)));
  if (b.operation === "logs") return c.json(await runtime.logs(s.id));
  if (b.operation === "diff") return c.json(await runtime.diff(s.id));
  ensure(b.artifact, "Artifact content is required");
  return c.json(
    await api(`/executions/${e.id}/evidence`, {
      leaseToken: e.leaseToken,
      artifact: b.artifact,
    }),
  );
});
const server = createServer(getRequestListener(app.fetch)),
  sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on(
  "upgrade",
  workerTerminalUpgrade({
    token,
    sockets,
    session: async (id) => (await current(id)).session,
    attach: (id, ws) => terminals.attach(id, ws),
    close: (id) => terminals.close(id),
  }),
);
server.listen(
  Number(process.env.WORKER_PORT || 3081),
  process.env.WORKER_HOST || "0.0.0.0",
);
/** Saves a session's proven or flagged definition as its project's default. */
async function saveProjectDefinition(
  e: Job["execution"],
  state: { definition: unknown; revision?: string },
  validation: DefinitionValidation,
) {
  await api(`/executions/${e.id}/project-definition`, {
    leaseToken: e.leaseToken,
    definition: state.definition,
    revision: state.revision,
    validation,
  });
  await api(`/executions/${e.id}/evidence`, {
    leaseToken: e.leaseToken,
    artifact: {
      kind: "log",
      name: "Project environment",
      content: JSON.stringify(
        { definition: state.definition, validation },
        null,
        2,
      ),
      mime: "application/json",
    },
  });
  return validation;
}
function executionName(job: Job) {
  return `workbench-exec-${job.execution.id}`;
}
async function execute(job: Job) {
  const e = job.execution,
    id = job.session.id,
    runDir = resolve(runtime.directory(id), "executions", e.id);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const turnStarted = Date.now();
  const queuedMs =
    e.attempt === 1
      ? Math.max(0, turnStarted - Date.parse(e.createdAt))
      : undefined;
  const saved = resolve(runDir, "result.json");
  let stopped = false;
  const cap = randomBytes(32).toString("hex");
  const interrupt = async () => {
    stopped = true;
    await command("docker", ["stop", "--time", "10", executionName(job)]);
  };
  const activeEntry = active.get(e.id);
  if (activeEntry) activeEntry.interrupt = interrupt;
  let latestReply = "",
    nativeId: string | undefined,
    latestProgress = "Preparing environment",
    dirty = false,
    reporting: Promise<void> | undefined;
  let parsed: ReturnType<typeof parseProvider> | undefined;
  // Measured only when this attempt runs the harness, so a recovered result is not counted twice.
  let usage: TokenUsage | undefined, context: ExecutionContext | undefined;
  const activity: ActivityEntry[] = [];
  const record = (entry: ActivityEntry) =>
    activity.push({
      kind: entry.kind,
      // The agent's tool capability is valid only for this run; keep it out of the record.
      title: entry.title.replaceAll(cap, "[redacted]").slice(0, 500),
      detail: entry.detail?.replaceAll(cap, "[redacted]").slice(0, 50_000),
    });
  if (activeEntry) activeEntry.record = record;
  const send = async () => {
    const batch = activity.splice(0, 50);
    try {
      const r = await api(`/executions/${e.id}/heartbeat`, {
        leaseToken: e.leaseToken,
        ...(dirty ? { progress: latestProgress, reply: latestReply } : {}),
        ...(batch.length ? { activity: batch } : {}),
      });
      dirty = false;
      if (r.interrupt) await interrupt();
    } catch (error) {
      if (error instanceof DomainError && error.status === 409)
        await interrupt();
      else activity.unshift(...batch);
    }
  };
  const heartbeat = () =>
    (reporting ??= send().finally(() => {
      reporting = undefined;
    }));
  // Sends recorded activity that has not been delivered yet before the run completes.
  const flush = async () => {
    for (let failures = 0; activity.length && failures < 5; ) {
      const before = activity.length;
      await reporting;
      await heartbeat();
      if (activity.length >= before) {
        failures++;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  };
  const timer = setInterval(() => void heartbeat(), 3000);
  const evidence = (body: unknown) =>
    api(`/executions/${e.id}/evidence`, {
      leaseToken: e.leaseToken,
      ...(body as object),
    });
  try {
    if (existsSync(saved)) {
      const result = JSON.parse(readFileSync(saved, "utf8"));
      if (
        (e.kind !== "review" && e.kind !== "integration") ||
        result.revision === (await runtime.revision(id))
      ) {
        await api(`/executions/${e.id}/complete`, {
          ...result,
          leaseToken: e.leaseToken,
        });
        return;
      }
    }
    ensure(
      e.model.trim(),
      "Choose an explicit model in Settings before running this provider",
    );
    if (runtime.state(id)?.status !== "ready")
      await evidence({
        environment: {
          ...pickEnvironment(runtime.state(id)),
          status: "preparing",
          services: [],
        },
      });
    // Preparation runs before the harness starts, so its steps are the turn's first activity.
    let prepared = false;
    const progress = (
      title: string,
      kind: ActivityEntry["kind"] = "event",
      detail?: string,
    ) => {
      record({ kind, title, detail });
      latestProgress = title;
      dirty = true;
      void heartbeat();
    };
    const preparationStarted = Date.now();
    const phase = (title: string, detail?: string) => {
      prepared = true;
      progress(title, "event", detail);
    };
    const token = config.deliveryToken || (await api("/github/token")).token;
    // Turns that only read code need the checkout, not a running application.
    const light = withoutRuntime(job);
    let { state, error: environmentError } = light
      ? {
          state: await runtime.checkout(
            job.session,
            job.environment,
            job.project,
            token,
            phase,
          ),
          // An earlier failure stays visible for the agent to explain.
          error:
            job.environment.status === "failed"
              ? job.environment.error
              : undefined,
        }
      : await runtime.prepareChecked(job, token, phase, {
          deferPreview: true,
        });
    if (environmentError && !light)
      progress("Environment preparation failed", "error", environmentError);
    else if (prepared) progress("Workspace ready; starting the agent");
    await evidence({
      environment: { ...pickEnvironment(state), error: environmentError },
    });
    const latestPreview = runtime.state(id);
    if (latestPreview?.preview?.attempt && latestPreview.status === "ready")
      await publishPreview(id, latestPreview);
    if (state.startup)
      record({
        kind: "event",
        title: `Workspace prepared in ${Date.now() - preparationStarted} ms`,
        detail: JSON.stringify({
          queuedMs,
          reused: !prepared,
          ...(prepared ? state.startup : {}),
        }),
      });
    ensure(!stopped, "Agent was interrupted during environment preparation");
    if (e.kind === "integration") {
      ensure(job.delivery?.mode === "merge_main", "No requested main delivery");
      await evidence({
        checkpoint: await runtime.checkpoint(id, "Before main integration"),
      });
      const integration = await integrateMain(
        runtime,
        {
          delivery: job.delivery,
          session: job.session,
          project: job.project,
          environment: job.environment,
        },
        config.deliveryToken || (await api("/github/token")).token,
      );
      job.delivery = {
        ...job.delivery,
        mainRevision: integration.mainRevision,
        conflictPaths: integration.conflicts,
      };
      await evidence({
        integration: {
          mainRevision: integration.mainRevision,
          conflictPaths: integration.conflicts,
        },
      });
      ensure(!stopped, "Main integration was interrupted");
      if (!integration.conflicts.length && !e.integrationReply) {
        const checkpoint = await runtime.checkpoint(
          id,
          "Integrate main",
          "Integrate main before delivery",
        );
        await evidence({
          checkpoint,
          environment: pickEnvironment(runtime.state(id)),
        });
        const reusedReviewId = await reusableMainReview(
          runtime,
          id,
          job.artifacts,
          checkpoint.revision,
          integration.mainRevision,
        );
        await api(`/executions/${e.id}/complete`, {
          leaseToken: e.leaseToken,
          status: "succeeded",
          output: reusedReviewId
            ? "Integrated main. The code matches the passing independent review; reusing it and proceeding to push."
            : "Integrated the latest main. Proceeding to independent review before pushing.",
          revision: checkpoint.revision,
          mainRevision: integration.mainRevision,
          conflictPaths: [],
          reusedReviewId,
        });
        return;
      }
    }
    const checkpoint = await runtime.checkpoint(
      id,
      (await runtime.revision(id)) === runtime.state(id)?.baseRevision
        ? "Session start"
        : `Before ${e.kind}`,
    );
    await evidence({ checkpoint });
    const continuation =
      e.kind === "review"
        ? undefined
        : loadNativeContinuation(
            resolve(runtime.directory(id), "executions"),
            e.harness,
            e.id,
            e.attempt > 1,
          );
    const ctx = resolve(runDir, "context");
    mkdirSync(ctx, { recursive: true, mode: 0o755 });
    const diagnostics = await api(`/executions/${e.id}/context`, {
      leaseToken: e.leaseToken,
    });
    const supplied = contextFor(
      job,
      diagnostics.diagnostics,
      {
        ...runtime.state(id),
        ...(e.kind === "review" && job.delivery?.mode === "merge_main"
          ? { baseRevision: job.delivery.mainRevision }
          : {}),
        error: environmentError,
      },
      continuation?.history,
      diagnostics.workspace,
    );
    const contextJson = JSON.stringify(supplied, null, 2);
    writeFileSync(resolve(ctx, "context.json"), contextJson, { mode: 0o644 });
    const attachmentDir = resolve(ctx, "attachments");
    mkdirSync(attachmentDir, { recursive: true, mode: 0o755 });
    for (const a of job.artifacts.filter(
      (a) => a.kind === "attachment" || a.kind === "screenshot",
    ))
      writeFileSync(
        resolve(attachmentDir, a.id),
        Buffer.from(a.content, "base64"),
        { mode: 0o644 },
      );
    const home = resolve(
      runtime.directory(id),
      "agent-homes",
      e.kind === "review" ? e.id : e.harness,
    );
    mkdirSync(home, { recursive: true, mode: 0o755 });
    parsed = loadProviderPhase(runDir, e.harness, e.kind, checkpoint.revision);
    let code = 0,
      stderr = "";
    // Runs the harness once: the turn itself, or a fix round that continues
    // the same native conversation with a follow-up.
    const runHarness = async (
      prompt: string,
      native: string | undefined,
      logName: string,
    ) => {
      // The conversation's log before the run separates it from earlier turns,
      // and for Codex is the baseline of the run's usage.
      const logBefore = native
        ? harnessLog(home, e.harness, native)
        : Buffer.alloc(0);
      const providerRun = await runWithCredentials(
        config,
        e.harness,
        home,
        async (credentialAttempt) => {
          if (credentialAttempt) {
            latestReply = "";
            nativeId = undefined;
            stderr = "";
            record({
              kind: "event",
              title: "Retrying authentication with the updated shared login",
            });
          }
          const before = await api(`/executions/${e.id}/context`, {
            leaseToken: e.leaseToken,
          });
          if (before.session.readOnly || before.session.writer !== "agent")
            ensure(!e.editable, "Session no longer authorizes writes", 409);
          capabilities.set(cap, { job, expires: Date.now() + 2 * 3600_000 });
          const snapshot =
            e.kind === "review"
              ? await runtime.reviewSnapshot(id, runDir, checkpoint.revision)
              : {
                  repo: runtime.repo(id),
                  git: resolve(runtime.directory(id), "git"),
                };
          const args = [
            "run",
            "--rm",
            "--name",
            executionName(job),
            "--label",
            `workbench.worker=${scope}`,
            "--label",
            "workbench.role=agent",
            "--label",
            `workbench.session=${id}`,
            "--init",
            "--user",
            `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--pids-limit=256",
            "--memory=2048m",
            "--read-only",
            "--tmpfs",
            projectTmpfs,
            "--network",
            runtime.name(id, "network"),
            ...(process.env.WORKER_PUBLIC_URL
              ? []
              : ["--add-host", "host.docker.internal:host-gateway"]),
            "-e",
            "HOME=/home/agent",
            "-e",
            "CODEX_HOME=/home/agent/.codex",
            "-e",
            "CLAUDE_CONFIG_DIR=/home/agent/.claude",
            ...(await runtime.cacheArgs(
              job.project.id,
              state.definition.caches,
            )),
            ...(await (agentPath ??= runtime.pathArgs(config.image))),
            ...Object.entries(state.definition.variables).flatMap(
              ([key, value]) => ["-e", `${key}=${value}`],
            ),
            "-e",
            `WORKBENCH_CAPABILITY=${cap}`,
            "-e",
            `WORKBENCH_TOOLS_URL=${toolsUrl}`,
            "--mount",
            `type=bind,src=${snapshot.repo},dst=/repo${e.editable ? "" : ",readonly"}`,
            "--mount",
            `type=bind,src=${snapshot.git},dst=/repo/.git,readonly`,
            "--mount",
            `type=bind,src=${home},dst=/home/agent`,
            "--mount",
            `type=bind,src=${ctx},dst=/context,readonly`,
            "-w",
            "/repo",
            config.image,
            ...harnessArgs({ ...e, sessionId: native }, prompt),
          ];
          const harnessStarted = Date.now();
          let firstActivity = false;
          let log = "",
            lineBuffer = "";
          const meter = new UsageMeter(e.harness);
          record({
            kind: "event",
            title: `Started ${e.harness} ${e.model} · attempt ${e.attempt}${native ? " · continuing native session" : ""}`,
            detail: JSON.stringify({
              queuedMs,
              launchMs: harnessStarted - turnStarted,
            }),
          });
          code = await new Promise<number>((done, reject) => {
            const child = spawn("docker", args, {
              stdio: ["ignore", "pipe", "pipe"],
            });
            child.on("error", reject);
            child.stdout.on("data", (b) => {
              log = (log + b).slice(-2_000_000);
              lineBuffer += b.toString();
              const lines = lineBuffer.split("\n");
              lineBuffer = lines.pop() || "";
              for (const line of lines) {
                meter.line(line);
                for (const entry of activityEvents(e.harness, line)) {
                  if (
                    !firstActivity &&
                    ["thinking", "tool", "message"].includes(entry.kind)
                  ) {
                    firstActivity = true;
                    record({
                      kind: "event",
                      title: `First agent activity after ${Date.now() - harnessStarted} ms`,
                      detail: JSON.stringify({
                        launchMs: harnessStarted - turnStarted,
                        firstActivityMs: Date.now() - harnessStarted,
                      }),
                    });
                  }
                  record(entry);
                }
                const p = progressEvent(e.harness, line);
                if (p.nativeId && p.nativeId !== nativeId) {
                  nativeId = p.nativeId;
                  try {
                    saveNativeContinuation(runDir, e.harness, e.kind, nativeId);
                  } catch (error) {
                    reject(error);
                    return;
                  }
                }
                if (p.reply !== undefined) {
                  latestReply = (
                    e.harness !== "claude"
                      ? p.reply
                      : latestReply
                        ? latestReply + p.reply
                        : p.reply.trimStart()
                  ).slice(-200_000);
                  dirty = true;
                }
                if (p.progress) {
                  latestProgress = p.progress;
                  dirty = true;
                }
              }
            });
            child.stderr.on("data", (b) => {
              stderr = (stderr + b).slice(-50_000);
              const text = b.toString();
              if (text.trim())
                record({
                  kind: "event",
                  title: `stderr · ${text.trim().split("\n", 1)[0].slice(0, 280)}`,
                  detail: text,
                });
            });
            child.on("close", (code) => {
              meter.line(lineBuffer);
              for (const entry of activityEvents(e.harness, lineBuffer))
                record(entry);
              record({
                kind: "event",
                title: `Harness exited with code ${code}`,
              });
              done(code ?? 1);
            });
          });
          return { code, log, meter };
        },
        {
          container: executionName(job),
          stop: () => stopSubscriptionContainer(executionName(job)),
          report: (outcome) =>
            record({
              kind: ["writeback_failed", "termination_unconfirmed"].includes(
                outcome,
              )
                ? "error"
                : "event",
              title: `Subscription credentials · ${outcome.replaceAll("_", " ")}`,
              detail: JSON.stringify({ outcome, at: new Date().toISOString() }),
            }),
          retry: (run) => preInferenceAuthFailure(e.harness, run.log),
          interrupted: () => stopped || stopping,
        },
      );
      const result = parseProvider(e.harness, providerRun.log);
      result.nativeId ||= nativeId;
      result.output ||= latestReply;
      let runUsage = providerRun.meter.usage();
      const logAfter = harnessLog(home, e.harness, result.nativeId);
      // A different conversation than the one resumed has no earlier part here.
      const start =
        !native || result.nativeId === native ? logBefore?.length : 0;
      // Codex reports the thread's running total; its rollout separates this run.
      if (e.harness === "codex")
        runUsage =
          (logAfter &&
            start !== undefined &&
            codexRolloutUsage(
              logAfter.subarray(0, start).toString("utf8"),
              logAfter.subarray(start).toString("utf8"),
            )) ||
          (native ? undefined : runUsage);
      if (logAfter && context)
        try {
          context.conversation = (
            e.harness === "codex" ? codexConversation : claudeConversation
          )(logAfter.toString("utf8"), start ?? 0);
        } catch (error) {
          console.error(`Conversation log: ${redact(String(error))}`);
        }
      if (runUsage)
        record({
          kind: "event",
          title: `Used ${usageLine(runUsage)}`,
          detail: JSON.stringify({ usage: runUsage, context }, null, 2),
        });
      writeFileSync(
        resolve(runDir, logName),
        redact(providerRun.log + "\n" + stderr),
        { mode: 0o600 },
      );
      return { code: providerRun.code, parsed: result, usage: runUsage };
    };
    if (!parsed) {
      writeFileSync(
        resolve(runDir, "context-state.json"),
        JSON.stringify({
          messageIds: job.messages.map((m) => m.id),
          artifactIds: job.artifacts.map((a) => a.id),
        }),
        { mode: 0o600 },
      );
      const native = continuation?.nativeId;
      const prompt =
        promptFor(job) +
        (native && e.attempt > 1
          ? " Continue the interrupted work from where it stopped. Inspect the current checkout and checkpoints before repeating changes."
          : "");
      context = {
        bytes: Buffer.byteLength(contextJson),
        promptBytes: Buffer.byteLength(prompt),
        resumed: !!native,
        messages: supplied.messages.length,
        artifacts: supplied.artifacts.length,
        ...contextParts(supplied),
      };
      ({ code, parsed, usage } = await runHarness(
        prompt,
        native,
        "provider.log",
      ));
      saveProviderPhase(
        runDir,
        e.harness,
        e.kind,
        checkpoint.revision,
        parsed,
        code,
        stopped,
        native,
      );
    }
    let revision = checkpoint.revision;
    let conflictPaths: string[] | undefined,
      question = false,
      failures: CheckFailure[] = [];
    // Rounds already run survive a worker restart, so recovery stays bounded.
    const roundsFile = resolve(runDir, "fix-rounds.json");
    let rounds = existsSync(roundsFile)
      ? Number(JSON.parse(readFileSync(roundsFile, "utf8")).rounds) || 0
      : 0;
    const turnAttempts = () => attempts.get(e.id) ?? [];
    // What this turn's agent saved replaces what the job started with.
    const tuning = () => {
      const saved = turnAttempts().findLast((a) => a.saved);
      return saved
        ? {
            tuned: {
              ...job.project.tuned,
              validation: saved.saved,
            } as Project["tuned"],
            definition: saved.definition,
          }
        : { tuned: job.project.tuned, definition: job.project.definition };
    };
    // Validation runs while the agent can still act on it: a failure resumes
    // its own conversation to fix it, at most maxFixRounds times.
    for (;;) {
      if (e.editable) {
        const after = await runtime.checkpoint(
          id,
          rounds ? "After validation fix" : "After changes",
          commitMessages.get(e.id) ?? turnCommitMessage(job),
        );
        revision = after.revision;
        await evidence({ checkpoint: after });
        const summary = summaries.get(e.id);
        if (summary)
          await evidence({
            artifact: {
              kind: "summary",
              name: "Session summary",
              mime: "text/markdown",
              content: summary,
              revision,
            },
          });
      }
      if (e.editable && !stopped) {
        state = runtime.state(id) ?? state;
        const inferred = runtime.infer(id, state.definition);
        if (JSON.stringify(inferred) !== JSON.stringify(state.definition)) {
          await runtime.configure(id, inferred);
          ({ state, error: environmentError } =
            await runtime.prepareChecked(job));
          await evidence({
            environment: { ...pickEnvironment(state), error: environmentError },
          });
        }
      }
      // The agent may have repaired or reconfigured the environment through its tool.
      state = runtime.state(id) ?? state;
      // A fix round may have repaired what left the environment failed, such
      // as a broken rebuild: prepare it again before checking.
      if (
        e.editable &&
        !light &&
        rounds > 0 &&
        state.status === "failed" &&
        !stopped
      ) {
        ({ state, error: environmentError } =
          await runtime.prepareChecked(job));
        await evidence({
          environment: { ...pickEnvironment(state), error: environmentError },
        });
      }
      const changed = revision !== checkpoint.revision;
      // A failed rebuild is a check failure the agent gets to fix.
      let refreshError: string | undefined;
      if (
        e.editable &&
        changed &&
        state.definition.refresh &&
        !(await runtime.mergeHead(id)) &&
        state.status === "ready" &&
        !stopped
      ) {
        try {
          state = await runtime.refreshPreview(id);
        } catch (error) {
          refreshError = redact((error as Error).message).slice(-20_000);
          state = runtime.state(id) ?? state;
        }
        await evidence({
          environment: { ...pickEnvironment(state), error: refreshError },
        });
      }
      conflictPaths =
        e.kind === "integration" ? await runtime.mergeConflicts(id) : undefined;
      question =
        e.kind !== "review" &&
        (/\?\s*$/.test(parsed.output) || !!conflictPaths?.length);
      failures = [];
      if (e.editable && !light && !stopped) {
        const pending = pendingAttempt(turnAttempts());
        if (pending)
          failures.push({
            step: "definition",
            detail: `The environment definition you last applied was not saved to the project:\n${pending.proof.error ?? ""}`,
          });
        else if (refreshError)
          failures.push({
            step: "preview",
            detail: `Rebuilding the preview after your changes failed (${state.definition.refresh}):\n${refreshError}`,
          });
        else if (state.status === "failed")
          failures.push({
            step: "environment",
            detail:
              environmentError ||
              state.preview?.error ||
              "Environment preparation failed; read operation logs.",
          });
        // A turn that changed code or the environment leaves its preview working.
        if (
          !failures.length &&
          state.status === "ready" &&
          state.services.length &&
          (changed || turnAttempts().length)
        )
          try {
            state = await runtime.waitForPreview(id);
          } catch (error) {
            state = runtime.state(id) ?? state;
            failures.push({
              step: "preview",
              detail: `${(error as Error).message}\nRead operation logs (preview.log) for the start command's output.`,
            });
          }
        if (
          state.status !== "failed" &&
          shouldRunFullTests(job, changed, state.definition) &&
          !(job.delivery?.mode === "merge_main" && question)
        ) {
          const test = await runtime.validate(id);
          await evidence({
            artifact: {
              kind: "test",
              name: state.definition.test,
              mime: "text/plain",
              content: `Exit code: ${test.code}${test.cached ? " (reused passing result)" : ""}${test.status === "timed_out" ? " (timed out)" : ""}\n${test.output}`,
              revision,
            },
          });
          if (test.status === "failed" || test.status === "timed_out") {
            const { tuned, definition } = tuning();
            if (knownFailure(tuned, state.definition, definition))
              record({
                kind: "event",
                title:
                  "The test command still fails as flagged in the project's definition; not counted against this turn",
              });
            else
              failures.push({
                step: "test",
                detail: `$ ${state.definition.test}\nExit code: ${test.code}${test.status === "timed_out" ? " (timed out)" : ""}\n${test.output}`,
              });
          }
        }
      }
      if (
        !failures.length ||
        stopped ||
        stopping ||
        code !== 0 ||
        parsed.failed ||
        parsed.limited ||
        rounds >= maxFixRounds ||
        // After a fix round, a question means the agent could not fix it.
        (rounds > 0 && question)
      )
        break;
      rounds++;
      writeFileSync(roundsFile, JSON.stringify({ rounds }), { mode: 0o600 });
      progress(
        `Validation failed (${failureLine(failures)}); fixing, round ${rounds} of ${maxFixRounds}`,
        "error",
        failures
          .map((f) => f.detail)
          .join("\n\n")
          .slice(-20_000),
      );
      latestReply = "";
      stderr = "";
      const earlier: ProviderResult = parsed;
      const fix = await runHarness(
        fixPrompt(failures, rounds),
        earlier.nativeId,
        `provider-fix-${rounds}.log`,
      );
      code = fix.code;
      parsed = {
        ...fix.parsed,
        nativeId: fix.parsed.nativeId || earlier.nativeId,
        actualModel: fix.parsed.actualModel || earlier.actualModel,
        output: [earlier.output, fix.parsed.output]
          .filter((x) => x?.trim())
          .join("\n\n---\n\n"),
      };
      usage = addUsage(usage, fix.usage);
      saveProviderPhase(
        runDir,
        e.harness,
        e.kind,
        checkpoint.revision,
        parsed,
        code,
        stopped,
        earlier.nativeId,
      );
    }
    // A failing definition the agent neither fixed nor flagged is flagged for
    // a later turn, unless the project has a passing definition to keep.
    const unsaved = pendingAttempt(turnAttempts());
    if (
      unsaved &&
      !stopped &&
      flagsUnsaved({ ...job.project, ...tuning() }, unsaved)
    )
      unsaved.saved = await saveProjectDefinition(
        e,
        { definition: unsaved.definition, revision },
        validationRecord(
          unsaved.proof,
          "agent",
          revision,
          "The agent ended its turn without fixing or flagging this definition.",
        ),
      );
    const validationFailed = failures.length > 0;
    const review =
      e.kind === "review" ? reviewVerdict(parsed.output) : undefined;
    const reusedReviewId =
      e.kind === "integration" &&
      !question &&
      !parsed.failed &&
      !validationFailed
        ? await reusableMainReview(
            runtime,
            id,
            job.artifacts,
            revision,
            job.delivery?.mainRevision,
          )
        : undefined;
    const result = {
      status: stopped
        ? "paused"
        : parsed.limited
          ? "paused"
          : code === 0 && !parsed.failed && !validationFailed
            ? "succeeded"
            : "failed",
      output: redact(parsed.output).slice(-200_000),
      sessionId: parsed.nativeId,
      actualModel: parsed.actualModel,
      ...(usage ? { usage } : {}),
      ...(context ? { context } : {}),
      error: stopped
        ? "Interrupted by owner or worker shutdown"
        : parsed.limited
          ? "Provider limit reached; resume after the limit resets"
          : validationFailed
            ? `Validation still fails${rounds ? ` after ${rounds} fix round${rounds > 1 ? "s" : ""}` : ""}: ${failureLine(failures)}.${unsaved?.saved ? " The definition was saved flagged for a later turn to fix." : ""} The agent's reply says what it needs; inspect the test artifact and logs.`
            : code !== 0 || parsed.failed
              ? redact(
                  stderr || parsed.error || "Provider execution failed",
                ).slice(-5000)
              : undefined,
      retryAt: parsed.limited
        ? new Date(Date.now() + 60 * 60_000).toISOString()
        : undefined,
      revision,
      review,
      // A turn whose agent could not fix validation asks the owner; other
      // failures stay blocked.
      question: code === 0 && !parsed.failed && (question || validationFailed),
      ...(e.kind === "integration"
        ? { mainRevision: job.delivery?.mainRevision, conflictPaths }
        : {}),
      ...(reusedReviewId ? { reusedReviewId } : {}),
    };
    if (result.status === "succeeded") {
      writeFileSync(saved, JSON.stringify(result), { mode: 0o600 });
    }
    // The application takes retryAt from the limited provider's reported reset.
    if (parsed.limited && !stopped) await refreshQuota();
    await flush();
    await api(`/executions/${e.id}/complete`, {
      ...result,
      leaseToken: e.leaseToken,
    });
  } catch (error) {
    if (runtime.state(id)?.status === "failed")
      await evidence({
        environment: {
          ...pickEnvironment(runtime.state(id)),
          error: redact(String(error)).slice(-5000),
        },
      }).catch(() => {});
    await command("docker", ["stop", "--time", "10", executionName(job)]).catch(
      () => {},
    );
    record({ kind: "error", title: firstLineOf(redact(String(error))) });
    await flush().catch(() => {});
    // Unresolved conflicts keep the delivery continuable from a later Build reply.
    const conflictPaths =
      e.kind === "integration"
        ? await runtime.mergeConflicts(id).catch(() => undefined)
        : undefined;
    await api(`/executions/${e.id}/complete`, {
      leaseToken: e.leaseToken,
      status: stopped || stopping ? "paused" : "failed",
      output: redact(parsed?.output || latestReply).slice(-200_000),
      sessionId: parsed?.nativeId || nativeId,
      actualModel: parsed?.actualModel,
      ...(usage ? { usage } : {}),
      ...(context ? { context } : {}),
      error: redact(String(error)).slice(-5000),
      ...(conflictPaths?.length
        ? { conflictPaths: conflictPaths.slice(0, 1000) }
        : {}),
    }).catch((failure) =>
      console.error(
        `Could not record execution ${e.id} failure: ${redact(String(failure))}`,
      ),
    );
  } finally {
    clearInterval(timer);
    capabilities.delete(cap);
    commitMessages.delete(e.id);
    summaries.delete(e.id);
    attempts.delete(e.id);
    active.delete(e.id);
  }
}
/**
 * A native conversation's log in an agent home: Codex's rollout of a thread,
 * which also records its token counts, or Claude's session transcript.
 */
function harnessLog(
  home: string,
  harness: "codex" | "claude",
  id: string | undefined,
) {
  const root =
    harness === "codex"
      ? resolve(home, ".codex", "sessions")
      : resolve(home, ".claude", "projects");
  if (!id || !existsSync(root)) return;
  try {
    const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find(
      (f) =>
        harness === "codex"
          ? f.endsWith(`-${id}.jsonl`)
          : f === `${id}.jsonl` || f.endsWith(`/${id}.jsonl`),
    );
    return file ? readFileSync(resolve(root, file)) : undefined;
  } catch (error) {
    console.error(`Conversation log: ${redact(String(error))}`);
  }
}
const firstLineOf = (text: string) =>
  text.trim().split("\n", 1)[0].slice(0, 300);
function pickEnvironment(state: any) {
  if (!state) return {};
  return {
    status: state.status,
    definition: state.definition,
    baseRevision: state.baseRevision,
    revision: state.revision,
    services: state.services,
    generation: state.generation,
    previewRevision: state.previewRevision,
    preview: state.preview,
    startup: state.startup,
  };
}
const publishPreview = (id: string, state: any) =>
  api(`/environments/${id}/preview`, {
    generation: state.generation,
    preview: state.preview,
    startup: state.startup,
  });
runtime.onPreviewChanged = publishPreview;
let lastMaintenance = 0;
let lastEngineMaintenance = 0,
  lastStorageReport = 0,
  engineMaintenance: Promise<unknown> | undefined,
  storage: unknown;
// Sampled every minute beside other work; `docker stats` takes a few seconds.
let lastResourceReport = 0,
  resourceSample: Promise<unknown> | undefined,
  resources: unknown;
function sampleResources() {
  if (resourceSample || Date.now() - lastResourceReport < 60_000) return;
  lastResourceReport = Date.now();
  resourceSample = runtime
    .resourceReport()
    .then((report) => (resources = report))
    .catch((e) => console.error(`Resource report: ${redact(String(e))}`))
    .finally(() => (resourceSample = undefined));
}
// Runs beside agent turns: releases sleeping engines' storage (including
// engines that slept before sleep released them) and archived sessions'
// installed dependencies, containers, network and data, keeps the shared
// engine templates and their ready copies current, periodically removes
// orphaned resources, archived projects' caches and unused images and
// refreshes the storage figures shown in diagnostics.
async function maintainStorage(
  environments: {
    environment: Environment;
    session: Session;
    project: { archived: boolean; allowContainerEngine: boolean };
  }[],
) {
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
  if (Date.now() - lastStorageReport > 10 * 60_000) {
    lastStorageReport = Date.now();
    const orphans = [
      ...(await runtime.releaseOrphans()),
      ...(await runtime.releaseCaches(
        environments
          .filter(({ project }) => project.archived)
          .map(({ session: s }) => s.projectId),
      )),
    ];
    if (orphans.length)
      console.log(`Removed unused Docker resources: ${orphans.join(", ")}`);
    await runtime.pruneImages();
    storage = await runtime.storageReport();
  }
}
let nextQuotaRefresh = 0,
  quotaRefresh: Promise<unknown> | undefined;
function refreshQuota() {
  if (quotaRefresh || stopping) return quotaRefresh;
  nextQuotaRefresh = Date.now() + 300_000;
  quotaRefresh = Promise.all(
    [
      ["codex", readCodexQuota] as const,
      // Without a Claude login the quota dialog keeps explaining it is unavailable.
      ...(config.claudeCredentialsFile
        ? [["claude", readClaudeQuota] as const]
        : []),
    ].map(([provider, read]) => {
      const started = Date.now();
      return read(config)
        .then((report) => api("/quotas", report))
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
          return api("/quotas", {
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
  nextTitles = 0,
  titling: Promise<unknown> | undefined;
// New sessions are renamed as soon as the model names them, beside agent turns.
// One title runs at a time, so its probe home never refreshes a login twice.
function nameSessions() {
  if (titling || stopping || Date.now() < nextTitles) return;
  if (!config.claudeCredentialsFile && !codexModels.length) return;
  nextTitles = Date.now() + 1000;
  titling = (async () => {
    const pending: { sessionId: string; prompt: string }[] =
      await api("/titles");
    for (const { sessionId, prompt } of pending) {
      if (stopping) break;
      const { title, usage } = await generateTitle(
        config,
        prompt,
        codexModels,
      ).catch((error) => {
        console.error(`Session title: ${redact(String(error))}`);
        return { title: undefined, usage: undefined };
      });
      await api(`/sessions/${sessionId}/title`, { title, usage });
    }
  })()
    .catch((error) => console.error(`Session titles: ${redact(String(error))}`))
    .finally(() => (titling = undefined));
}
async function maintenance() {
  if (Date.now() >= nextQuotaRefresh) refreshQuota();
  sampleResources();
  await api("/status", {
    id: workerId,
    status: "ready",
    storage,
    resources,
    ...workerHealth(config.root),
  });
  const environments: {
    environment: Environment;
    session: Session;
    project: { archived: boolean; allowContainerEngine: boolean };
  }[] = await api("/environments");
  for (const { environment: e, session: s, project } of environments) {
    if (stopping) return;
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
    // its engine storage is not kept indefinitely.
    const archived = !!(s.archivedAt || project.archived);
    if (
      ["ready", "failed"].includes(e.status) &&
      (idle || archived) &&
      !s.writer &&
      !s.activeExecutionId &&
      !terminals.active(s.id)
    ) {
      await runtime.sleep(s.id);
      await api(`/environments/${s.id}/sleep`);
    }
  }
  if (stopping) return;
  if (!engineMaintenance && Date.now() - lastEngineMaintenance > 60_000) {
    lastEngineMaintenance = Date.now();
    engineMaintenance = maintainStorage(environments)
      .catch((e) => console.error(`Storage maintenance: ${redact(String(e))}`))
      .finally(() => (engineMaintenance = undefined));
  }
  const targets: DeliveryTarget[] = await api("/deliveries");
  for (const target of targets) {
    if (stopping) return;
    const { delivery: d } = target;
    try {
      const secret = config.deliveryToken || (await api("/github/token")).token;
      ensure(secret, "Connect GitHub to deliver or follow a pull request");
      if (d.descriptionUpdateRequested) {
        await updateDescription(target, secret);
        await api(`/deliveries/${d.id}`, { descriptionUpdateRequested: false });
      } else if (d.status === "ready") {
        let claimed: DeliveryTarget;
        try {
          claimed = await api(`/deliveries/${d.id}/claim`);
        } catch (error) {
          // The session is briefly busy or the delivery changed; reconsider it on the next maintenance pass.
          if (error instanceof DomainError && error.status === 409) continue;
          throw error;
        }
        const lease = setInterval(
          () => void api(`/deliveries/${d.id}/heartbeat`).catch(() => {}),
          30_000,
        );
        try {
          const result =
            claimed.delivery.mode === "merge_main"
              ? await publishMain(runtime, claimed, secret)
              : await publish(runtime, claimed, secret);
          await api(`/deliveries/${d.id}`, result);
          if (
            claimed.delivery.mode === "merge_main" &&
            result.status === "merged"
          ) {
            // The owner opted in to new sessions starting from merged data.
            if (claimed.project.data?.promoteOnMerge)
              await saveProjectData(runtime, d.sessionId, claimed.project)
                .then((saved) =>
                  api(`/projects/${claimed.project.id}/data`, saved),
                )
                .catch((error) =>
                  console.error(
                    `Could not update project data after merging: ${redact(String(error))}`,
                  ),
                );
            // The local launcher updates itself when this was its own origin.
            process.send?.({
              type: "main-published",
              remote: claimed.project.repositories.find(
                (r) => r.id === claimed.session.repositoryId,
              )?.remote,
            });
          }
        } finally {
          clearInterval(lease);
        }
      } else if (d.prNumber) {
        const result = await observe(target, secret);
        if ("feedback" in result)
          await api(`/deliveries/${d.id}/feedback`, {
            content: result.feedback,
            at: "at" in result ? result.at : undefined,
            checks: "checks" in result ? result.checks : undefined,
          });
        else await api(`/deliveries/${d.id}`, result);
      }
    } catch (error) {
      await api(`/deliveries/${d.id}`, {
        ...(d.descriptionUpdateRequested
          ? {
              descriptionUpdateRequested: false,
              descriptionError: redact(String(error)).slice(-5000),
            }
          : { status: "blocked", error: redact(String(error)).slice(-5000) }),
      }).catch(() => {});
    }
  }
}
function stop() {
  if (shutdown) return shutdown;
  stopping = true;
  let phase = "interrupting agent turns";
  // Leave the application running to record paused turns and checkpoints.
  // A stuck subprocess, provider or network call must not hold shutdown forever.
  const deadline = setTimeout(() => {
    console.error(
      `Worker shutdown timed out while ${phase}. Saved session data is retained; final pause reporting may be incomplete.`,
    );
    process.exit(1);
  }, 55_000);
  shutdown = (async () => {
    // Background image copies can be large; close their clients and let their
    // normal failure cleanup finish before waiting for maintenance to settle.
    runtime.cancelTransfers();
    // A slow status request must not delay the actual interruption.
    const status = api("/status", {
      id: workerId,
      status: "stopping",
      ...workerHealth(config.root),
    }).catch(() => {});
    await Promise.allSettled([...active.values()].map((x) => x.interrupt()));
    phase = "finishing worker polling";
    await polling;
    // A claim already in flight may have returned during shutdown. Interrupt
    // it too before waiting for its normal checkpoint/completion path.
    await Promise.allSettled([...active.values()].map((x) => x.interrupt()));
    phase = "saving paused turns";
    await Promise.allSettled([...active.values()].map((x) => x.promise));
    phase = "finishing background work";
    await Promise.allSettled([
      status,
      quotaRefresh,
      titling,
      engineMaintenance,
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
// asking it to drain: claim nothing new, then exit once no turn is running, so
// a reload never interrupts an agent. IPC also allows a graceful stop on Windows.
let draining = false;
process.channel?.unref();
process.on("message", (message) => {
  if (message === "stop") void stop();
  else if (message === "drain") {
    draining = true;
    lastMaintenance = 0;
  }
});
// Reconcile orphan agent processes before granting any new session writer. Runtime services remain running.
polling = (async () => {
  await runtime.recoverEngineCopies();
  const orphans = await command("docker", [
    "ps",
    "-q",
    "--filter",
    `label=workbench.worker=${scope}`,
    "--filter",
    "label=workbench.role=agent",
  ]);
  if (orphans.code) throw new Error("Cannot inspect orphan agent containers");
  if (orphans.stdout.trim())
    for (const name of orphans.stdout.trim().split("\n"))
      await stopSubscriptionContainer(name);
  const probeOrphans = await command("docker", [
    "ps",
    "-q",
    "--filter",
    `label=workbench.worker=${scope}`,
    "--filter",
    "label=workbench.role=subscription-probe",
  ]);
  if (probeOrphans.code)
    throw new Error("Cannot inspect orphan subscription probes");
  for (const name of probeOrphans.stdout.trim().split("\n").filter(Boolean))
    await stopSubscriptionContainer(name);
  await recoverCredentials(
    config,
    (harness, outcome) => {
      console.log(`Subscription recovery · ${harness} · ${outcome}`);
    },
    { legacyStopped: true },
  );
  void harnessCatalogs(config)
    .then((v) => {
      codexModels = v.find((c) => c.harness === "codex")?.models || [];
      return api("/harnesses", v);
    })
    .catch((e) => console.error(`Provider catalog: ${redact(String(e))}`));
  while (!stopping) {
    if (draining) {
      if (active.size === 0) {
        // Resolve polling before stop waits for it.
        void stop();
        break;
      }
      // Queued sessions show that they wait for this restart, not for capacity.
      if (Date.now() - lastMaintenance > 20_000) {
        lastMaintenance = Date.now();
        await api("/status", {
          id: workerId,
          status: "draining",
          storage,
          resources,
          ...workerHealth(config.root),
        }).catch((e) => console.error(redact(String(e))));
      }
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }
    try {
      if (Date.now() - lastMaintenance > 20_000) {
        lastMaintenance = Date.now();
        await maintenance();
      }
      if (stopping) break;
      nameSessions();
      const job: Job | null = await api("/claim");
      if (job && stopping) {
        // The claim reached the application before stop. Release its lease
        // without starting environment preparation or an agent subprocess.
        await api(`/executions/${job.execution.id}/complete`, {
          leaseToken: job.execution.leaseToken,
          status: "paused",
          output: "",
          error: "Interrupted by owner or worker shutdown",
        });
        break;
      }
      if (job) {
        const entry = {
          job,
          promise: Promise.resolve(),
          interrupt: async () => {
            await command("docker", [
              "stop",
              "--time",
              "10",
              executionName(job),
            ]);
          },
        };
        active.set(job.execution.id, entry);
        entry.promise = execute(job);
      }
    } catch (error) {
      console.error(redact(String(error)));
    }
    await new Promise((r) => setTimeout(r, 500));
  }
})();
await polling;
