// One claimed turn, review, repair, main integration or run of a delivery's
// pre-merge tests, from preparing the
// session to reporting how it ended. Each step saves what it did in the
// execution's turn state (server/protocol.ts TurnState) before the next
// starts, so a retry, resume or worker restart continues where it stopped:
// a finished model run is never repeated, and the agent's commit subject,
// summary and definition attempts survive.
import { setTimeout as delay } from "node:timers/promises";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import {
  command,
  stopSubscriptionContainer,
  type WorkerConfig,
} from "./execution.ts";
import type { FollowUpdate, Runtime, RuntimeState } from "./runtime.ts";
import type { AppCall, ArtifactDownloader } from "./app-client.ts";
import {
  artifactName,
  artifactStream,
  rejectedEvidence,
} from "./artifact-names.ts";
import { DomainError, ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import {
  contextFor,
  contextParts,
  promptFor,
  shouldRunFullTests,
  turnCommitMessage,
  withoutRuntime,
  type TurnDiagnostics,
} from "./turn-context.ts";
import {
  reviewVerdict,
  type ActivityEntry,
  type ProviderResult,
} from "./providers.ts";
import {
  failureLine,
  fixPrompt,
  flagsUnsaved,
  maxFixRounds,
  pendingAttempt,
  validationRecord,
  type Attempt,
  type CheckFailure,
} from "./environment-proof.ts";
import { openWork, testedOtherCode } from "./delivery-machine.ts";
import { integrateMain, reusableMainReview } from "./main-delivery.ts";
import { knownFailure } from "./follow-machine.ts";
import {
  followLine,
  followMain,
  landedReport,
  recoveryFollow,
} from "./follow-main.ts";
import { agentTmpLimit, startAgentTmp } from "./agent-tmp.ts";
import {
  agentContainer,
  conversationMissing,
  runningAgents,
  runHarness,
  type HarnessOptions,
} from "./turn-harness.ts";
import {
  environmentReport,
  turnStateSchema,
  type AppCalls,
  type Completion,
  type Input,
  type TurnState,
} from "./protocol.ts";
import { addUsage, freshStartLine } from "../shared/usage.ts";
import { sessionSource, type AccessProvider } from "./sources.ts";
import { hasPreview } from "../shared/types.ts";
import type {
  Artifact,
  ClaimArtifact,
  DefinitionValidation,
  EnvironmentDefinition,
  ExecutionContext,
  FollowJob,
  FreshReason,
  MainContext,
  Job,
  Project,
  Provider,
  TokenUsage,
} from "../shared/types.ts";

export interface TurnDeps {
  config: WorkerConfig;
  runtime: Runtime;
  app: AppCall;
  /** Streams binary artifact bytes to disk when omitted from claim. */
  fetchAttachment?: ArtifactDownloader;
  toolsUrl: string;
  /** Labels this worker's containers. */
  scope: string;
  agentPath: () => Promise<string[]>;
  /** Access to a project's source, which the application answers. */
  access: AccessProvider;
  /** The worker is shutting down. */
  stopping: () => boolean;
  refreshQuota: () => Promise<unknown> | undefined;
  publishPreview: (id: string, state: RuntimeState) => Promise<unknown>;
}

/**
 * The turn's saved state. Each save merges into the execution record under
 * the turn's lease, one at a time, and the local copy follows it.
 */
class TurnRecorder {
  state: TurnState;
  private saving: Promise<unknown> = Promise.resolve();
  private app: AppCall;
  private job: Job;
  constructor(app: AppCall, job: Job) {
    this.app = app;
    this.job = job;
    const parsed = turnStateSchema.safeParse(job.execution.turn ?? {});
    this.state = parsed.success ? parsed.data : {};
  }
  save(patch: TurnState): Promise<void> {
    this.state = { ...this.state, ...patch };
    const e = this.job.execution;
    const saved = this.saving.then(() =>
      this.app("turn", { leaseToken: e.leaseToken!, turn: patch }, e.id),
    );
    this.saving = saved.catch(() => {});
    return saved.then(() => {});
  }
  /**
   * Saves `patch` through another call that commits it in its own
   * transaction (the follow evidence), in order with the other saves.
   */
  saveWith(patch: TurnState, send: () => Promise<unknown>): Promise<void> {
    this.state = { ...this.state, ...patch };
    const saved = this.saving.then(send);
    this.saving = saved.catch(() => {});
    return saved.then(() => {});
  }
  get attempts(): Attempt[] {
    return (this.state.attempts ?? []) as Attempt[];
  }
  /** Saves the turn's definition attempts after one changed. */
  saveAttempts(attempts: Attempt[]) {
    return this.save({
      attempts: attempts.map((a) => ({
        ...a,
        proof: {
          ...a.proof,
          error: a.proof.error?.slice(-20_000),
          ...(a.proof.validation && {
            validation: {
              ...a.proof.validation,
              output: a.proof.validation.output.slice(-20_000),
            },
          }),
        },
      })),
    });
  }
}

/** A running turn, as the worker's tools and interruption see it. */
export interface ActiveTurn {
  job: Job;
  turn: TurnRecorder;
  record: (entry: ActivityEntry) => void;
  /**
   * The owner stopped it (or its lease was lost): it ends paused. With
   * `prepares`, the caller prepares the environment itself afterwards.
   */
  interrupt: (options?: { prepares?: boolean }) => Promise<void>;
  /**
   * The worker is shutting down: the agent stops, and a turn whose model
   * already finished is left to resume by itself once its lease expires.
   */
  halt: () => Promise<void>;
  promise: Promise<void>;
}

const firstLine = (text: string) => text.trim().split("\n", 1)[0].slice(0, 300);

export function startTurn(
  deps: TurnDeps,
  job: Job,
  capabilities: Map<string, { turn: ActiveTurn; expires: number }>,
): ActiveTurn {
  const capability = randomBytes(32).toString("hex");
  let stopped = false;
  const activity: ActivityEntry[] = [];
  const tests = new AbortController();
  let leaveAsleep = false;
  const stop = async () => {
    if (job.execution.kind === "test") tests.abort();
    else await command("docker", ["stop", "--time", "10", agentContainer(job)]);
  };
  const active: ActiveTurn = {
    job,
    turn: new TurnRecorder(deps.app, job),
    record: (entry) =>
      activity.push({
        kind: entry.kind,
        // The agent's tool capability is valid only for this run; keep it out of the record.
        title: entry.title.replaceAll(capability, "[redacted]").slice(0, 500),
        detail: entry.detail
          ?.replaceAll(capability, "[redacted]")
          .slice(0, 50_000),
      }),
    interrupt: async ({ prepares } = {}) => {
      stopped = true;
      if (prepares) leaveAsleep = true;
      await stop();
    },
    halt: stop,
    promise: Promise.resolve(),
  };
  active.promise = runTurn(deps, active, {
    capability,
    activity,
    stopped: () => stopped,
    tests: tests.signal,
    leaveAsleep: () => leaveAsleep,
    authorize: () =>
      capabilities.set(capability, {
        turn: active,
        expires: Date.now() + 2 * 3600_000,
      }),
  }).finally(() => capabilities.delete(capability));
  return active;
}

/**
 * Ensures every binary artifact referenced by the turn exists under
 * `attachmentDir/<id>`, caching decoded bytes in `cacheDir/<id>` so later
 * turns and retries hardlink instead of fetching again.
 */
export async function materializeAttachments(
  artifacts: ClaimArtifact[],
  attachmentDir: string,
  cacheDir: string,
  fetchToFile?: (artifactId: string, destination: string) => Promise<void>,
) {
  mkdirSync(attachmentDir, { recursive: true, mode: 0o755 });
  const binaries = artifacts.filter(
    (a) => a.kind === "attachment" || a.kind === "screenshot",
  );
  if (!binaries.length) return;
  mkdirSync(cacheDir, { recursive: true, mode: 0o755 });
  for (const a of binaries) {
    const target = resolve(attachmentDir, a.id);
    if (existsSync(target)) continue;
    const cached = resolve(cacheDir, a.id);
    if (!existsSync(cached)) {
      const temp = resolve(cacheDir, `.tmp-${a.id}-${randomUUID()}`);
      try {
        if (a.content)
          writeFileSync(temp, Buffer.from(a.content, "base64"), {
            mode: 0o644,
          });
        else if (a.contentLength === 0)
          writeFileSync(temp, Buffer.alloc(0), { mode: 0o644 });
        else {
          ensure(fetchToFile, `Cannot fetch binary artifact ${a.id}`, 500);
          await fetchToFile!(a.id, temp);
        }
        renameSync(temp, cached);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    }
    try {
      linkSync(cached, target);
    } catch {
      copyFileSync(cached, target);
    }
  }
}

/** Clears bulky claim arrays from the in-memory job once context is written. */
export function releaseJobPayloads(job: Job, resumable?: Job) {
  for (const target of resumable && resumable !== job
    ? [job, resumable]
    : [job]) {
    target.artifacts = [];
    target.messages = [];
    target.summary = undefined;
    target.plans = undefined;
  }
}

async function prepareTurnContext(o: {
  deps: TurnDeps;
  job: Job;
  resumable: Job;
  turn: TurnRecorder;
  ctx: string;
  lease: string;
  environmentError?: string;
  hasSavedProvider: boolean;
}) {
  const { deps, job, resumable, turn, ctx, lease, environmentError } = o;
  const { runtime, app } = deps;
  const e = job.execution,
    id = job.session.id;
  const continuation = resumable.continuation;
  const diagnostics = await app("context", { leaseToken: lease }, e.id);
  const supplied = contextFor(
    resumable,
    diagnostics.diagnostics as TurnDiagnostics,
    {
      ...runtime.state(id),
      ...(e.kind === "review" && job.delivery?.mode === "merge_main"
        ? { baseRevision: job.delivery.mainRevision }
        : {}),
      error: environmentError,
    },
    continuation?.history,
    diagnostics.workspace,
    diagnostics.tree,
  );
  const contextJson = JSON.stringify(supplied, null, 2);
  writeFileSync(resolve(ctx, "context.json"), contextJson, { mode: 0o644 });
  await materializeAttachments(
    job.artifacts,
    resolve(ctx, "attachments"),
    resolve(runtime.directory(id), "attachments"),
    deps.fetchAttachment
      ? (artifactId, destination) =>
          deps.fetchAttachment!(e.id, lease, artifactId, destination)
      : undefined,
  );
  const fallbackCommitMessage = turnCommitMessage(job);
  const latestReview =
    e.kind === "integration"
      ? job.artifacts.filter((a) => a.kind === "review").at(-1)
      : undefined;
  let prompt: string | undefined,
    freshStart: FreshReason | undefined,
    context: ExecutionContext | undefined;
  if (!o.hasSavedProvider) {
    // Saved before any agent starts, and never cleared: the application reads
    // from it that one worked here (`agentWorkedSince`).
    await turn.save({
      context: {
        messageIds: job.messages.map((m) => m.id),
        artifactIds: job.artifacts.map((a) => a.id),
      },
    });
    const native = continuation?.nativeId;
    prompt =
      promptFor(resumable) +
      (native && e.attempt > 1
        ? ` Continue the interrupted work from where it stopped. Inspect the current checkout and checkpoints before repeating changes. ${job.session.orchestrate ? "An earlier needs_owner or archive_self no longer counts." : "An earlier needs_owner no longer counts."}`
        : "");
    freshStart = !native ? resumable.freshStart?.reason : undefined;
    context = {
      bytes: Buffer.byteLength(contextJson),
      promptBytes: Buffer.byteLength(prompt),
      resumed: !!native,
      ...(freshStart && { freshStart }),
      messages: supplied.messages.length,
      artifacts: supplied.artifacts.length,
      ...contextParts(supplied),
    };
  }
  releaseJobPayloads(job, resumable);
  return {
    prompt,
    freshStart,
    context,
    fallbackCommitMessage,
    latestReview,
  };
}

async function runTurn(
  deps: TurnDeps,
  active: ActiveTurn,
  run: {
    capability: string;
    activity: ActivityEntry[];
    stopped: () => boolean;
    /** Ends running pre-merge checks. */
    tests: AbortSignal;
    /** Whoever stopped it prepares the environment. */
    leaveAsleep: () => boolean;
    authorize: () => void;
  },
) {
  const { runtime, app } = deps;
  const { job, turn, record } = active;
  const e = job.execution,
    id = job.session.id,
    runDir = resolve(runtime.directory(id), "executions", e.id);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const turnStarted = Date.now();
  const queuedMs =
    e.attempt === 1
      ? Math.max(0, turnStarted - Date.parse(e.createdAt))
      : undefined;
  const lease = e.leaseToken!;
  let latestReply = "",
    latestProgress = "Preparing environment",
    dirty = false,
    reporting: Promise<void> | undefined;
  let parsed: ProviderResult | undefined;
  // Measured only when this attempt runs the harness, so a recovered result is not counted twice.
  let usage: TokenUsage | undefined, context: ExecutionContext | undefined;
  const { activity } = run;
  const stopped = () => run.stopped();
  // A run the owner or a shutdown cut short is not a finished model run.
  const halted = () => stopped() || deps.stopping();
  const send = async () => {
    const batch = activity.splice(0, 50);
    try {
      const r = await app(
        "heartbeat",
        {
          leaseToken: lease,
          ...(dirty ? { progress: latestProgress, reply: latestReply } : {}),
          ...(batch.length ? { activity: batch } : {}),
        },
        e.id,
      );
      dirty = false;
      if (r.interrupt) await active.interrupt();
    } catch (error) {
      if (error instanceof DomainError && error.status === 409)
        await active.interrupt();
      else activity.unshift(...batch);
    }
  };
  const heartbeat = () =>
    (reporting ??= send().finally(() => {
      reporting = undefined;
    }));
  // Sends recorded activity that has not been delivered yet before the run completes.
  const flush = async () => {
    for (let failures = 0; activity.length && failures < 5;) {
      const before = activity.length;
      await reporting;
      await heartbeat();
      if (activity.length >= before) {
        failures++;
        await delay(1000);
      }
    }
  };
  const timer = setInterval(() => void heartbeat(), 3000);
  const evidence = (body: Omit<Input<AppCalls["evidence"]>, "leaseToken">) =>
    app("evidence", { leaseToken: lease, ...body }, e.id).catch((error) => {
      throw rejectedEvidence(error, body.systemArtifact);
    });
  // After the model finished, a shutdown leaves the turn to resume by itself,
  // as it does pre-merge tests, which have no model run to lose.
  const resumesLater = () =>
    deps.stopping() &&
    !stopped() &&
    (e.kind === "test" || !!turn.state.provider);
  const complete = (result: Completion) =>
    app("complete", { ...result, leaseToken: lease }, e.id);
  const report = (state?: RuntimeState, error?: string) =>
    state ? { ...environmentReport(state), error } : undefined;
  try {
    // A result whose report was lost is reported again, unchanged.
    const saved = turn.state.result;
    if (
      saved &&
      ((e.kind !== "review" && e.kind !== "integration") ||
        saved.revision === (await runtime.revision(id)))
    ) {
      await complete(replayedResult(saved));
      return;
    }
    ensure(
      e.model.trim(),
      "Choose an explicit model in Settings before running this provider",
    );
    if (runtime.state(id)?.status !== "ready")
      await evidence({
        environment: {
          ...environmentReport(runtime.state(id) ?? { status: "preparing" }),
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
    const source = sessionSource(
      runtime,
      job.project,
      job.session.sourceId,
      deps.access,
    );
    // Turns that only read code need the checkout, not a running application.
    const light = withoutRuntime(job);
    // A safe point: the session follows its default branch before the agent
    // starts, and the turn's context says what moved (server/follow-main.ts).
    const unfinished = recoveryFollow(runtime, job.session, job.follow);
    const safePoint =
      turnFollow(job.follow, turn.state) ??
      (unfinished && { follow: unfinished });
    if (safePoint) {
      const { resume: own, follow } = safePoint;
      const resumed = !!own;
      const target = {
        session: job.session,
        project: job.project,
        environment: job.environment,
        follow,
      };
      const followed = await followMain(runtime, target, source, {
        point: "turn",
        intent: (update) =>
          turn.save({ update: { ...update, status: "merging" } }),
        // An attempt interrupted mid-update resumes it before any new plan.
        ...(own && { resume: own }),
      });
      job.environment = target.environment;
      const r = followed.report;
      // A conflicted update belongs to this turn, also one an earlier
      // turn left: resolve_conflicts finishes it.
      const current =
        followed.update && r
          ? {
              ...followed.update,
              branch: r.branch,
              status: "merging" as const,
            }
          : turn.state.update;
      // Held, deferred, unreachable or rewritten outcomes keep an
      // unfinished update owned for the next attempt, unless it was
      // settled locally first.
      const status = !r
        ? undefined
        : r.status === "conflicted"
          ? "conflicted"
          : r.status === "failed"
            ? // A failed local recovery is retried by the next attempt.
              resumed && !followed.recovered
              ? undefined
              : "failed"
            : r.status === "current" || followed.recovered
              ? "done"
              : undefined;
      // What this safe point tells the agent. Its follow report moves the
      // agent's baseline, so the notice is saved in the same transaction: a
      // recovered attempt tells the agent the same instead of following again.
      job.main = turnMain(
        job.follow,
        safePoint,
        turn.state.main,
        followed.main,
      );
      const finished: TurnState = {
        followed: true,
        ...(job.main && {
          main: {
            ...job.main,
            ...(job.main.conflictPaths && {
              conflictPaths: job.main.conflictPaths.slice(0, 1000),
            }),
          },
        }),
        ...(current &&
          current.status !== "done" &&
          status && {
            update: {
              ...current,
              status,
              conflicts: r?.conflictPaths?.slice(0, 1000),
            },
          }),
      };
      if (r) {
        await turn.saveWith(finished, () =>
          evidence({ follow: r, turn: finished }),
        );
        const line = followLine(r);
        if (line) progress(line, r.status === "failed" ? "error" : "event");
      } else await turn.save(finished);
    } else
      job.main = turnMain(job.follow, undefined, turn.state.main, job.main);
    let { state, error: environmentError } = light
      ? {
          state: await runtime.checkout(
            job.session,
            job.environment,
            source,
            phase,
          ),
          // An earlier failure stays visible for the agent to explain.
          error:
            job.environment.status === "failed"
              ? job.environment.error
              : undefined,
        }
      : await runtime.prepareChecked(job, source, phase, {
          deferPreview: true,
        });
    if (environmentError && !light)
      progress("Environment preparation failed", "error", environmentError);
    else if (prepared) progress("Workspace ready; starting the agent");
    await evidence({
      environment: report(state, environmentError),
      ...(state.defaultBranch && { defaultBranch: state.defaultBranch }),
    });
    const latestPreview = runtime.state(id);
    if (latestPreview?.preview?.attempt && latestPreview.status === "ready")
      await deps.publishPreview(id, latestPreview);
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
    ensure(!stopped(), "Agent was interrupted during environment preparation");
    if (e.kind === "test") {
      ensure(
        !environmentError,
        `The environment failed, so the pre-merge tests did not run: ${environmentError}`,
      );
      // One nobody uses would share the container's memory with the tests.
      const { test, testBeforeMerge: slow } = state.definition;
      if (slow?.trim() || (job.delivery?.reviewCarried && test.trim())) {
        await runtime
          .stopUnusedPreview(
            id,
            async (current) =>
              (
                await app(
                  "previewStop",
                  { ...current, work: { id: e.id, leaseToken: lease } },
                  id,
                )
              ).stop,
          )
          .catch((error) =>
            console.error(`Stopping the preview: ${redact(String(error))}`),
          );
        await evidence({ environment: report(runtime.state(id)) });
      }
      let previewChecked = false;
      const completion = await testBeforeMerge(runtime, job, {
        stopped: halted,
        signal: run.tests,
        progress,
        evidence,
        previewChecked: () => (previewChecked = true),
      }).finally(async () => {
        // Tests that ended without a pass left the environment asleep. Reporting that first
        // makes sure this worker still holds the session.
        const asleep = runtime.state(id);
        if (asleep?.status !== "sleeping" || deps.stopping()) return;
        await evidence({ environment: report(asleep) });
        // After its preview check, waking could repeat the build that hung.
        if (run.leaveAsleep() || previewChecked) return;
        const woken = await runtime.prepareChecked(job, source, phase, {
          deferPreview: true,
        });
        await evidence({ environment: report(woken.state, woken.error) });
      });
      if (resumesLater()) {
        await flush().catch(() => {});
        return;
      }
      await flush();
      await complete(completion);
      return;
    }
    const recovery =
      e.kind === "integration" ? integrationRecovery(turn.state) : undefined;
    if (e.kind === "integration" && recovery !== "report") {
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
        source,
      );
      job.delivery = {
        ...job.delivery,
        baseBranch: integration.baseBranch,
        mainRevision: integration.mainRevision,
        conflictPaths: integration.conflicts,
      };
      // An update following left resolved but unlanded landed first, as
      // its own checkpoint.
      if ("landed" in integration && integration.landed) {
        await evidence({
          follow: landedReport(job.session.sourceId ?? "", integration.landed),
        });
        if (turn.state.update)
          await turn.save({
            update: { ...turn.state.update, status: "done", conflicts: [] },
          });
        record({ kind: "event", title: integration.landed.label });
      }
      await evidence({
        integration: {
          baseBranch: integration.baseBranch,
          mainRevision: integration.mainRevision,
          conflictPaths: integration.conflicts,
        },
      });
      ensure(!stopped(), "Main integration was interrupted");
      if (
        !integration.conflicts.length &&
        !e.integrationReply &&
        recovery !== "rerun"
      ) {
        const checkpoint = await runtime.checkpoint(
          id,
          `Integrate ${integration.baseBranch}`,
          `Merge ${integration.baseBranch} into ${job.session.title}`.slice(
            0,
            100,
          ),
        );
        await evidence({
          checkpoint,
          environment: report(runtime.state(id)),
        });
        // Findings the last review left open are repaired before any review.
        const open =
          !job.delivery.unreviewed && !!job.delivery.findings?.length;
        const reused = open
          ? undefined
          : await reusableMainReview(
              runtime,
              id,
              job.artifacts,
              checkpoint.revision,
              integration.mainRevision,
            );
        await complete({
          status: "succeeded",
          output: open
            ? `Integrated the latest ${integration.baseBranch}. Repairing ${openWork(job.delivery)}, then reviewing before pushing.`
            : job.delivery.unreviewed
              ? `Integrated the latest ${integration.baseBranch}. This project merges without independent review; proceeding to push.`
              : reused?.carried
                ? `Integrated the latest ${integration.baseBranch}. The change is the one the independent review passed. The review stands if no agent has worked here since and the project's tests pass on the integrated code; otherwise it is reviewed again.`
                : reused
                  ? `Integrated ${integration.baseBranch}. The code matches the passing independent review; reusing it and proceeding to push.`
                  : `Integrated the latest ${integration.baseBranch}. Proceeding to independent review before pushing.`,
          revision: checkpoint.revision,
          mainRevision: integration.mainRevision,
          conflictPaths: [],
          ...(reused && {
            reusedReviewId: reused.id,
            ...(reused.carried && { reviewCarried: true }),
          }),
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
    // A model run that already finished in an earlier attempt is not repeated.
    parsed = savedProviderRun(
      turn.state,
      e,
      // The checkpoint above may have just committed the merge it resolved.
      recovery === "report"
        ? turn.state.provider!.revision
        : checkpoint.revision,
    );
    // Its own answer comes back with it, not one a cut-short fix round gave.
    if (parsed)
      await turn.save({ needsOwner: turn.state.provider?.needsOwner ?? null });
    const home = resolve(
      runtime.directory(id),
      "agent-homes",
      e.kind === "review" ? e.id : e.harness,
    );
    mkdirSync(home, { recursive: true, mode: 0o755 });
    // A conversation retention or a manual cleanup removed can't be
    // continued: the turn starts a new one, given the full context.
    const resumable =
      job.continuation &&
      conversationMissing(home, e.harness, job.continuation.nativeId)
        ? {
            ...job,
            continuation: undefined,
            freshStart: { reason: "missing" as const },
          }
        : job;
    const ctx = resolve(runDir, "context");
    mkdirSync(ctx, { recursive: true, mode: 0o755 });
    const checkout: HarnessOptions["checkout"] & { unavailable?: string } =
      e.kind === "review"
        ? await runtime.reviewSnapshot(id, runDir, checkpoint.revision)
        : {
            repo: runtime.repo(id),
            git: resolve(runtime.directory(id), "git"),
          };
    if (checkout.unavailable)
      record({
        kind: "event",
        title: "The review runs without the session's node_modules",
        detail: checkout.unavailable,
      });
    const preparedContext = await prepareTurnContext({
      deps,
      job,
      resumable,
      turn,
      ctx,
      lease,
      environmentError,
      hasSavedProvider: !!parsed,
    });
    context = preparedContext.context;
    const { fallbackCommitMessage, latestReview } = preparedContext;
    const harness: HarnessOptions = {
      config: deps.config,
      runtime,
      job: resumable,
      home,
      context: ctx,
      checkout,
      definition: state.definition,
      capability: run.capability,
      toolsUrl: deps.toolsUrl,
      scope: deps.scope,
      agentPath: await deps.agentPath(),
      turnStarted,
      queuedMs,
      record,
      onReply: (reply) => {
        latestReply = reply;
        dirty = true;
      },
      onProgress: (p) => {
        latestProgress = p;
        dirty = true;
      },
      // The conversation's identity is saved as soon as it is known, so
      // even an interrupted or failed run can be continued.
      onNative: (native) => {
        void turn
          .save({ native: { harness: e.harness, id: native } })
          .catch((error) =>
            console.error(`Saving the conversation: ${redact(String(error))}`),
          );
      },
      beforeAttempt: async () => {
        const before = await app("context", { leaseToken: lease }, e.id);
        if (before.session.readOnly || before.session.writer !== "agent")
          ensure(!e.editable, "Session no longer authorizes writes", 409);
        // needs_owner answers for the run that called it: neither a resumed
        // attempt nor a fix round inherits an earlier run's.
        if (turn.state.needsOwner) await turn.save({ needsOwner: null });
        if (turn.state.archiveSelf) await turn.save({ archiveSelf: false });
        run.authorize();
      },
      interrupted: () => stopped() || deps.stopping(),
      log: resolve(runDir, "provider.log"),
    };
    let code = 0,
      stderr = "";
    /** Runs the harness and saves what the conversation needs later. */
    const harnessRun = async (
      prompt: string,
      native: string | undefined,
      log: string,
    ) => {
      latestReply = "";
      const result = await runHarness({ ...harness, log }, prompt, native);
      stderr = result.stderr;
      // Conversation identity survives an unsuccessful run; its result does not.
      if (
        result.parsed.nativeId &&
        result.parsed.nativeId !== turn.state.native?.id
      )
        await turn.save({
          native: { harness: e.harness, id: result.parsed.nativeId },
        });
      // A resumed conversation that fails without any response (for example,
      // a prompt that no longer fits) would fail every later resume, so later
      // turns start fresh. Docker's own launch failures (exit 125-127) say
      // nothing about the conversation.
      if (
        native &&
        result.parsed.failed &&
        !result.parsed.limited &&
        !result.parsed.output &&
        !stopped() &&
        result.code < 125
      )
        await turn.save({ abandoned: { harness: e.harness, id: native } });
      return result;
    };
    // Also when the model run is not repeated: a fix round may still follow.
    if (e.kind !== "review") {
      // The folder is walked only once nothing has it mounted.
      for (const container of await runningAgents(runtime.run, deps.scope, id))
        await stopSubscriptionContainer(container, runtime.run);
      const cleared = await startAgentTmp(
        runtime.directory(id),
        job.session,
        job.project,
        // An attempt that continues this turn's own run keeps its files.
        parsed || turn.state.native ? Infinity : agentTmpLimit,
      );
      if (cleared === "full")
        record({
          kind: "event",
          title: `Cleared /tmp, which held more than ${agentTmpLimit / 1024 ** 3} GB or folders too deep to measure`,
        });
    }
    if (!parsed) {
      const native = resumable.continuation?.nativeId;
      const freshStart = preparedContext.freshStart;
      harness.measured = context;
      if (freshStart)
        record({ kind: "event", title: freshStartLine(freshStart) });
      const first = await harnessRun(
        preparedContext.prompt!,
        native,
        resolve(runDir, "provider.log"),
      );
      ({ code, parsed } = first);
      usage = first.usage;
      if (first.code === 0 && !halted() && !parsed.failed && !parsed.limited)
        await saveProvider(turn, e.harness, checkpoint.revision, parsed);
    }
    let result = await checkAndFix(deps, active, {
      parsed,
      code,
      checkpointRevision: checkpoint.revision,
      fallbackCommitMessage,
      latestReview,
      light,
      state,
      environmentError,
      evidence,
      progress,
      stopped,
      fix: async (prompt, round) => {
        const earlier = parsed!;
        const fix = await harnessRun(
          prompt,
          earlier.nativeId,
          resolve(runDir, `provider-fix-${round}.log`),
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
        if (fix.code === 0 && !halted() && !parsed.failed && !parsed.limited)
          await saveProvider(turn, e.harness, checkpoint.revision, parsed);
        return { code, parsed };
      },
    });
    ({ code, parsed } = result);
    // The worker is shutting down after the model finished: the saved turn
    // resumes by itself once this lease expires, without the model.
    if (resumesLater()) {
      await flush().catch(() => {});
      return;
    }
    const completion: Completion = {
      ...result.completion,
      output: redact(parsed.output).slice(-200_000),
      actualModel: parsed.actualModel,
      ...(usage ? { usage } : {}),
      ...(context ? { context } : {}),
      error:
        result.completion.error ??
        (code !== 0 || parsed.failed
          ? redact(stderr || parsed.error || "Provider execution failed").slice(
              -5000,
            )
          : undefined),
    };
    if (completion.status === "succeeded")
      await turn.save({ result: savedResult(completion) });
    // The application takes retryAt from the limited provider's reported reset.
    if (parsed.limited && !stopped()) await deps.refreshQuota();
    await flush();
    await complete(completion);
  } catch (error) {
    if (runtime.state(id)?.status === "failed")
      await evidence({
        environment: report(
          runtime.state(id),
          redact(String(error)).slice(-5000),
        ),
      }).catch(() => {});
    await command("docker", [
      "stop",
      "--time",
      "10",
      agentContainer(job),
    ]).catch(() => {});
    record({ kind: "error", title: firstLine(redact(String(error))) });
    await flush().catch(() => {});
    if (resumesLater()) return;
    // Unresolved conflicts keep the delivery continuable from a later Build reply.
    const conflictPaths =
      e.kind === "integration"
        ? await runtime.mergeConflicts(id).catch(() => undefined)
        : undefined;
    await complete({
      status: stopped() || deps.stopping() ? "paused" : "failed",
      output: redact(parsed?.output || latestReply).slice(-200_000),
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
  }
}

/**
 * The model run an earlier attempt of this turn finished, if this attempt may
 * reuse it: the same provider, and for a review or integration the exact
 * revision it was run against.
 */
/**
 * The turn's safe point: how it follows main, and the update it resumes.
 * Once the safe point finished, or model work began, a recovered attempt
 * only finishes this turn's own pending update, locally (`resolve`), and
 * otherwise doesn't follow at all: following a newer main then could leave
 * conflicts no agent run is left to resolve.
 */
export function turnFollow(
  follow: Job["follow"],
  state: TurnState,
): { follow: FollowJob; resume?: FollowUpdate } | undefined {
  if (!follow || follow.code === "skip") return;
  const own = state.update;
  const resume =
    own && (own.status === "merging" || own.status === "conflicted")
      ? own
      : undefined;
  const begun = !!(state.followed || state.provider || state.native);
  if (!begun) return { follow, ...(resume && { resume }) };
  if (!resume) return;
  return { follow: { ...follow, code: "resolve" }, resume };
}

/**
 * context.main for the turn: what this attempt's safe point found, or, for a
 * recovered attempt that didn't follow again, what the first one told the
 * agent (its follow report already moved the agent's baseline). Finishing
 * the turn's own update locally only changes the status.
 */
export function turnMain(
  follow: Job["follow"],
  safePoint: ReturnType<typeof turnFollow>,
  told: MainContext | undefined,
  fresh: MainContext | undefined,
): MainContext | undefined {
  if (!told || !follow || follow.code === "skip") return fresh;
  if (!safePoint) return told;
  if (safePoint.follow.code !== "resolve" || follow.code === "resolve")
    return fresh;
  if (!fresh) return told;
  const { conflictPaths: _c, error: _e, heldBy: _h, ...movement } = told;
  return {
    ...movement,
    status: fresh.status,
    ...(fresh.conflictPaths?.length && { conflictPaths: fresh.conflictPaths }),
    ...(fresh.error && { error: fresh.error }),
  };
}

/**
 * What a recovered main integration owes the owner's question, which a merge
 * that is clean by now would otherwise skip: a finished run that asked is
 * reported as it ended, before a newer main is read, and one cut short after
 * saying it needs the owner runs again, also when that rerun, which clears the
 * answer as it starts, was cut short too.
 */
export function integrationRecovery(
  state: TurnState,
): "report" | "rerun" | undefined {
  const run = state.provider;
  if (run && waitsForOwner(run, run.output)) return "report";
  return state.needsOwner?.needed || (!run && state.needsOwner === null)
    ? "rerun"
    : undefined;
}

export function savedProviderRun(
  state: TurnState,
  e: { harness: Provider; kind: Job["execution"]["kind"] },
  revision: string,
): ProviderResult | undefined {
  const provider = state.provider;
  if (
    !provider ||
    provider.harness !== e.harness ||
    ((e.kind === "review" || e.kind === "integration") &&
      provider.revision !== revision)
  )
    return;
  return {
    output: provider.output,
    nativeId: provider.nativeId,
    actualModel: provider.actualModel,
    failed: false,
    limited: false,
  };
}

/**
 * A finished result as the turn saves it: a rated verdict's findings are
 * derived from its items, so they are left out rather than stored twice.
 */
export function savedResult(result: Completion): Completion {
  const review = result.review;
  return review?.items
    ? { ...result, review: { ...review, findings: [] } }
    : result;
}
/** A saved result as reported again, its rated verdict's findings derived anew. */
export function replayedResult(saved: Completion): Completion {
  const review =
    saved.review?.items && reviewVerdict(JSON.stringify(saved.review));
  return review ? { ...saved, review } : saved;
}

/**
 * Whether a reply asks the owner something: a question in its closing
 * paragraph or list, or the block before it, since a closing line ("Or say
 * use defaults") may follow the questions and a question may run on with an
 * explanation. A `?` in code asks nothing.
 */
export function asksOwner(output: string) {
  const prose = output
    .replace(/```[\s\S]*?(?:```|$)/g, "\n\n")
    .replace(/`[^`\n]*`/g, "code");
  return prose
    .split(/\n\s*\n/)
    .filter((b) => b.trim())
    .slice(-2)
    .some((b) => /\?[*_)"'\u201d\u2019]*(?:\s|$)/.test(b));
}

/**
 * Whether a finished run waits for the owner. Unresolved conflicts always do;
 * otherwise the agent's own answer (operation needs_owner) counts, and its
 * reply's wording only when it gave none.
 */
export function waitsForOwner(
  state: Pick<TurnState, "needsOwner">,
  output: string,
  conflictPaths?: string[],
) {
  return (
    !!conflictPaths?.length || (state.needsOwner?.needed ?? asksOwner(output))
  );
}

/** When a limited turn retries: the provider's reported reset, else a
 * 60-minute backoff. `resetAt` tells the application the time is known, so
 * it can weigh it against its quota snapshot. */
export function limitRetry(
  parsed: Pick<ProviderResult, "resetAt">,
  now = Date.now(),
): { retryAt: string; resetAt?: string } {
  const reset = parsed.resetAt ? Date.parse(parsed.resetAt) : NaN;
  return reset > now
    ? { retryAt: parsed.resetAt!, resetAt: parsed.resetAt }
    : { retryAt: new Date(now + 60 * 60_000).toISOString() };
}

/** A completed provider run is durable before checks; recovery never repeats it. */
function saveProvider(
  turn: TurnRecorder,
  harness: Provider,
  revision: string,
  parsed: ProviderResult,
) {
  return turn.save({
    ...(parsed.nativeId && { native: { harness, id: parsed.nativeId } }),
    provider: {
      harness,
      revision,
      output: redact(parsed.output).slice(-200_000),
      ...(parsed.nativeId && { nativeId: parsed.nativeId }),
      ...(parsed.actualModel && { actualModel: parsed.actualModel }),
      ...(turn.state.needsOwner && { needsOwner: turn.state.needsOwner }),
    },
  });
}

/**
 * After the agent finishes: checkpoint its work and summary, then check the
 * environment, preview and test command. A failure resumes the agent's own
 * conversation to fix it, at most `maxFixRounds` times, counted across
 * restarts.
 */
async function checkAndFix(
  deps: TurnDeps,
  active: ActiveTurn,
  s: {
    parsed: ProviderResult;
    code: number;
    checkpointRevision: string;
    fallbackCommitMessage: string;
    latestReview?: Artifact;
    light: boolean;
    state: RuntimeState;
    environmentError?: string;
    evidence: (
      body: Omit<Input<AppCalls["evidence"]>, "leaseToken">,
    ) => Promise<unknown>;
    progress: (
      title: string,
      kind?: ActivityEntry["kind"],
      detail?: string,
    ) => void;
    stopped: () => boolean;
    fix: (
      prompt: string,
      round: number,
    ) => Promise<{ code: number; parsed: ProviderResult }>;
  },
): Promise<{
  code: number;
  parsed: ProviderResult;
  completion: Omit<Completion, "output">;
}> {
  const { runtime } = deps;
  const { job, turn, record } = active;
  const e = job.execution,
    id = job.session.id;
  let { parsed, code, state, environmentError } = s;
  const stopped = () => s.stopped() || deps.stopping();
  const report = (error?: string) => ({
    environment: { ...environmentReport(state), error },
  });
  let revision = s.checkpointRevision;
  let conflictPaths: string[] | undefined,
    question = false,
    failures: CheckFailure[] = [];
  let rounds = turn.state.fixRounds ?? 0;
  // What this turn's agent saved replaces what the job started with.
  const tuning = () => {
    const saved = turn.attempts.findLast((a) => a.saved);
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
  for (;;) {
    if (e.editable) {
      const after = await runtime.checkpoint(
        id,
        rounds ? "After validation fix" : "After changes",
        turn.state.commitMessage ?? s.fallbackCommitMessage,
      );
      revision = after.revision;
      // Committing a merge of main moves the session's base with it.
      const rebased = after.baseRevision !== state.baseRevision;
      state = runtime.state(id) ?? state;
      await s.evidence({
        checkpoint: after,
        ...(rebased && report(environmentError)),
      });
      if (turn.state.summary)
        await s.evidence({
          systemArtifact: {
            stream: "summary",
            kind: "summary",
            name: "Session summary",
            mime: "text/markdown",
            content: turn.state.summary,
            revision,
          },
        });
    }
    // The agent may have repaired or reconfigured the environment through its tool.
    state = runtime.state(id) ?? state;
    // A fix round may have repaired what left the environment failed, such
    // as a broken rebuild: prepare it again before checking.
    if (
      e.editable &&
      !s.light &&
      rounds > 0 &&
      state.status === "failed" &&
      !stopped()
    ) {
      ({ state, error: environmentError } = await runtime.prepareChecked(job));
      await s.evidence(report(environmentError));
    }
    const changed = revision !== s.checkpointRevision;
    // A Build turn or a repair can also hold conflicts, from following main.
    conflictPaths =
      e.kind === "integration" || e.editable
        ? await runtime.mergeConflicts(id)
        : undefined;
    question =
      e.kind !== "review" &&
      waitsForOwner(turn.state, parsed.output, conflictPaths);
    failures = [];
    if (e.editable && !s.light && !stopped()) {
      const pending = pendingAttempt(turn.attempts);
      if (pending)
        failures.push({
          step: "definition",
          detail: `The environment definition you last applied was not saved to the project:\n${pending.proof.error ?? ""}`,
        });
      else if (state.status === "failed")
        failures.push({
          step: "environment",
          detail:
            environmentError ||
            state.preview?.error ||
            "Environment preparation failed; read operation logs.",
        });
      const prepared = !failures.length && state.status === "ready";
      if (
        state.status !== "failed" &&
        shouldRunFullTests(job, changed, state.definition) &&
        !(job.delivery?.mode === "merge_main" && question)
      ) {
        const test = await runtime.validate(id);
        await s.evidence({
          systemArtifact: {
            stream: artifactStream("test:", state.definition.test),
            kind: "test",
            name: artifactName(state.definition.test, {
              fallback: "Test command",
            }),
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
      // Changed code leaves a preview that builds, and one that opens if it
      // runs or failed before; only a changed environment starts a stopped
      // one here, and deliveries check the rest once (`testBeforeMerge`).
      // After the tests, so the two don't share the container's memory, and
      // also when they failed: one fix round then gets both. With merge
      // conflicts left in the files there is nothing to check yet.
      if (
        prepared &&
        (changed || turn.attempts.length) &&
        !stopped() &&
        !(await runtime.merging(id))
      ) {
        let error: string | undefined;
        try {
          await runtime.checkPreview(id, { start: !!turn.attempts.length });
        } catch (failure) {
          error = redact((failure as Error).message).slice(-20_000);
          failures.push({
            step: "preview",
            detail: `The preview does not open after your changes:\n${error}\nRead operation logs (preview.log, refresh.log) for the output of the start and refresh commands.`,
          });
        }
        state = runtime.state(id) ?? state;
        await s.evidence(report(error));
      }
    }
    if (
      !failures.length ||
      stopped() ||
      code !== 0 ||
      parsed.failed ||
      parsed.limited ||
      rounds >= maxFixRounds ||
      // After a fix round, a question means the agent could not fix it.
      (rounds > 0 && question)
    )
      break;
    rounds++;
    // Counted before it runs, so recovery never runs more rounds than allowed.
    await turn.save({ fixRounds: rounds });
    s.progress(
      `Validation failed (${failureLine(failures)}); fixing, round ${rounds} of ${maxFixRounds}`,
      "error",
      failures
        .map((f) => f.detail)
        .join("\n\n")
        .slice(-20_000),
    );
    ({ code, parsed } = await s.fix(fixPrompt(failures, rounds), rounds));
  }
  // A failing definition the agent neither fixed nor flagged is flagged for
  // a later turn, unless the project has a passing definition to keep.
  const unsaved = pendingAttempt(turn.attempts);
  if (
    unsaved &&
    !stopped() &&
    flagsUnsaved({ ...job.project, ...tuning() }, unsaved)
  ) {
    unsaved.saved = await saveProjectDefinition(
      deps.app,
      job,
      { definition: unsaved.definition, revision },
      validationRecord(
        unsaved.proof,
        "agent",
        revision,
        "The agent ended its turn without fixing or flagging this definition.",
      ),
    );
    await turn.saveAttempts(turn.attempts);
  }
  const validationFailed = failures.length > 0;
  const review = e.kind === "review" ? reviewVerdict(parsed.output) : undefined;
  const reused =
    e.kind === "integration" && !question && !parsed.failed && !validationFailed
      ? await reusableMainReview(
          runtime,
          id,
          s.latestReview ? [s.latestReview] : [],
          revision,
          job.delivery?.mainRevision,
        )
      : undefined;
  // Whether the session has files to merge, whatever its commits
  // (`Domain.mergeAutomatically`). Before the stop check below, so a Stop
  // during the lookup still pauses the turn.
  const differs =
    e.kind === "turn" &&
    e.editable &&
    !e.deliveryId &&
    (await filesDiffer(runtime, id, revision));
  const isStopped = s.stopped() || deps.stopping();
  return {
    code,
    parsed,
    completion: {
      status: isStopped
        ? "paused"
        : parsed.limited
          ? "paused"
          : code === 0 && !parsed.failed && !validationFailed
            ? "succeeded"
            : "failed",
      error: isStopped
        ? "Interrupted by owner or worker shutdown"
        : parsed.limited
          ? "Provider limit reached; resume after the limit resets"
          : validationFailed
            ? `Validation still fails${rounds ? ` after ${rounds} fix round${rounds > 1 ? "s" : ""}` : ""}: ${failureLine(failures)}.${unsaved?.saved ? " The definition was saved flagged for a later turn to fix." : ""} The agent's reply says what it needs; inspect the test artifact and logs.`
            : undefined,
      ...(parsed.limited ? limitRetry(parsed) : {}),
      revision,
      ...(differs && { differs }),
      review,
      // A turn whose agent could not fix validation asks the owner; other
      // failures stay blocked.
      question: code === 0 && !parsed.failed && (question || validationFailed),
      ...(e.kind === "integration"
        ? { mainRevision: job.delivery?.mainRevision, conflictPaths }
        : {}),
      ...(reused && {
        reusedReviewId: reused.id,
        ...(reused.carried && { reviewCarried: true }),
      }),
    },
  };
}

/**
 * Runs a delivery's pre-merge tests on exactly the reviewed revision, then
 * checks that its preview opens, and says how the step ends. A stop, a runtime
 * that went away and a killed command (usually out of memory) say nothing about
 * the code, so they fail the step instead of reporting failed tests.
 */
export async function testBeforeMerge(
  runtime: Pick<Runtime, "validate" | "state" | "provePreview" | "holds">,
  job: Job,
  s: {
    stopped: () => boolean;
    signal?: AbortSignal;
    progress: (title: string) => void;
    /** Called when the tests are over and the preview's check begins. */
    previewChecked?: () => void;
    evidence: (
      body: Omit<Input<AppCalls["evidence"]>, "leaseToken">,
    ) => Promise<unknown>;
  },
): Promise<Completion> {
  const id = job.session.id,
    revision = job.delivery?.reviewedRevision;
  const superseded = (error: string): Completion => ({
    status: "failed",
    output: "The pre-merge tests did not run.",
    error,
    tests: { status: "superseded" },
  });
  if (!revision) return superseded(testedOtherCode);
  const passed: Completion = {
    status: "succeeded",
    output: "",
    revision,
    tests: { status: "passed" },
  };
  /** After the tests, so the two don't share the container's memory. */
  const opens = async (tested: string): Promise<Completion> => {
    if (!hasPreview(runtime.state(id)!.definition))
      return { ...passed, output: `${tested} Proceeding to publish.`.trim() };
    s.progress("Checking that the preview opens");
    s.previewChecked?.();
    // Only the application's own failure is returned; any other is no result.
    let error = await runtime
      .provePreview(id, s.signal)
      .finally(() => ensure(!s.stopped(), "Pre-merge checks were stopped"));
    if (error === undefined && !(await runtime.holds(id, revision)))
      error =
        "Building or starting the preview left tracked or unignored files changed, so it does not describe the code being delivered. Make it leave them unchanged, or have Git ignore what it writes.";
    await s.evidence({
      environment: { ...environmentReport(runtime.state(id)!), error },
    });
    if (error === undefined)
      return {
        ...passed,
        output: `${tested} The preview opens. Proceeding to publish.`.trim(),
      };
    return {
      status: "succeeded",
      output:
        `${tested} The preview check failed, so nothing was published.\n${error.slice(-4000)}`.trim(),
      revision,
      tests: {
        status: "failed",
        failure: `The preview check failed; operation logs (preview.log, refresh.log) have the output of its commands:\n${error.slice(-4000)}`,
      },
    };
  };
  // A review kept on a newer main never saw the integrated code: the test
  // command, which otherwise runs after turns, runs on it too.
  const carried = !!job.delivery?.reviewCarried;
  const results: string[] = [];
  for (const command of carried
    ? (["test", "testBeforeMerge"] as const)
    : (["testBeforeMerge"] as const)) {
    if (runtime.state(id)?.definition[command]?.trim())
      s.progress("Running the pre-merge tests");
    const run = await runtime
      .validate(id, {
        run: command,
        beforeMerge: true,
        revision,
        signal: s.signal,
      })
      // Before anything else: a stop ends the command with a failure of its own.
      .finally(() => ensure(!s.stopped(), "Pre-merge checks were stopped"));
    if (run.status === "superseded") return superseded(run.output);
    if (run.status === "skipped") continue;
    const test = runtime.state(id)!.definition[command]!;
    const ended = `Exit code: ${run.code}${run.cached ? " (reused passing result)" : ""}${run.status === "timed_out" ? " (timed out)" : ""}`;
    await s.evidence({
      systemArtifact: {
        stream: artifactStream("test-before-merge:", test),
        kind: "test",
        name: artifactName(test, {
          prefix: "Pre-merge tests: ",
          fallback: "test command",
        }),
        mime: "text/plain",
        content: `${ended}\n${run.output}`,
        revision,
      },
    });
    if (run.status === "passed") {
      results.push(
        run.cached
          ? "The pre-merge tests already passed for this exact code; reusing that result."
          : `The pre-merge tests passed in ${Math.max(1, Math.round(run.durationMs / 1000))} s.`,
      );
      continue;
    }
    ensure(
      run.status === "failed" || run.status === "timed_out",
      "The pre-merge tests were killed, usually because the session's container ran out of memory. Their output is in the test artifact.",
    );
    return {
      status: "succeeded",
      output: `The pre-merge tests ${run.status === "timed_out" ? "timed out" : `failed with exit code ${run.code}`}, so nothing was published. Their output is in the test artifact.`,
      revision,
      tests: {
        status: "failed",
        failure: `Pre-merge tests ${run.status === "timed_out" ? "timed out" : "failed"}: ${artifactName(test, { fallback: "test command" })}\n${ended}\n${run.output.slice(-4000)}`,
      },
    };
  }
  ensure(
    results.length || !carried,
    "The environment definition declares no tests to run, so nothing shows that the kept review still holds",
  );
  return opens(results.at(-1) ?? "");
}

/** Saves a session's proven or flagged definition as its project's default. */
export async function saveProjectDefinition(
  app: AppCall,
  job: Job,
  state: { definition: EnvironmentDefinition; revision?: string },
  validation: DefinitionValidation,
) {
  const e = job.execution;
  const saved = await app(
    "projectDefinition",
    {
      leaseToken: e.leaseToken!,
      definition: state.definition,
      revision: state.revision,
      validation,
    },
    e.id,
  );
  await app(
    "evidence",
    {
      leaseToken: e.leaseToken!,
      systemArtifact: {
        stream: "project-environment",
        kind: "log",
        name: "Project environment",
        content: JSON.stringify(
          { definition: state.definition, validation },
          null,
          2,
        ),
        mime: "application/json",
      },
    },
    e.id,
  );
  return saved && "proposal" in saved
    ? { ...validation, proposal: saved.proposal }
    : validation;
}

/**
 * Whether a checkpoint's files verifiably differ from the session's base's:
 * a lookup that fails, or no base, is no evidence of a difference.
 */
export async function filesDiffer(
  runtime: Pick<Runtime, "gitResult" | "state">,
  id: string,
  revision: string | undefined,
) {
  const base = runtime.state(id)?.baseRevision;
  if (!base || !revision) return false;
  const trees = await runtime.gitResult(id, [
    "rev-parse",
    `${revision}^{tree}`,
    `${base}^{tree}`,
  ]);
  const [a, b] = trees.stdout.trim().split("\n");
  return (
    !trees.code &&
    /^[0-9a-f]{40,64}$/.test(a) &&
    /^[0-9a-f]{40,64}$/.test(b ?? "") &&
    a !== b
  );
}
