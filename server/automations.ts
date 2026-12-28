// Automations: work the workbench starts by itself when a signal arrives.
// The owner writes each one; every run is an ordinary new session whose
// origin carries the automation, its grant and its chain depth. This module
// is a subscriber of the signal bus (server/signals.ts): matching a signal,
// starting a run and moving it along all happen inside the transaction that
// raised the signal, so a run starts exactly once. Decisions are in the pure
// server/automation-machine.ts; deliveries run through the normal machine.
import { z } from "zod";
import { entity, now, type Store } from "./store.ts";
import { openDeliveryStatuses, ownerControls, type Domain } from "./domain.ts";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import { signals } from "./signals.ts";
import {
  afterDelivery,
  afterTurn,
  match,
  runActive,
  runFinished,
  type Next,
} from "./automation-machine.ts";
import { effectiveOrigin } from "./authority.ts";
import { ensureWorkspace } from "./workspace-project.ts";
import { normalizeRemote } from "./supervisor.ts";
import {
  signalLabels,
  triggerKinds,
  type Signal,
  workspaceTriggers,
  type UntrustedPart,
} from "../shared/signals.ts";
import { dueSlot, nextSlot, parseCron, validTimeZone } from "../shared/cron.ts";
import { automationModel } from "../shared/models.ts";
import type {
  Automation,
  AutomationRun,
  Grant,
  Origin,
  Provider,
  Session,
  TurnMode,
} from "../shared/types.ts";
import { idSchema, modelSchema, grants } from "../shared/types.ts";
import { ensureFits, filledLimits } from "./snippets.ts";

const limitsSchema = z
  .object({
    concurrent: z.number().int().min(1).max(10),
    perDay: z.number().int().min(1).max(100),
    quotaFloor: z.number().min(0).max(100).optional(),
    maxDepth: z.number().int().min(1).max(5),
  })
  .strict();
export const defaultLimits = { concurrent: 1, perDay: 5, maxDepth: 1 };
const fields = {
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  trigger: z
    .object({
      kind: z.enum(triggerKinds),
      filter: z.record(z.string().max(60), z.string().max(300)).optional(),
    })
    .strict(),
  schedule: z
    .object({ cron: z.string().trim().max(100), tz: z.string().max(100) })
    .strict()
    .optional(),
  action: z
    .object({
      prompt: z.string().trim().min(1).max(20_000),
      mode: z.enum(["plan", "build", "orchestrate"]),
      model: modelSchema.optional(),
    })
    .strict(),
  grant: z.enum(grants),
  limits: limitsSchema,
};
export const automationCreateSchema = z
  .object({
    projectId: idSchema,
    ...fields,
    enabled: fields.enabled.default(true),
    grant: fields.grant.default("build"),
    limits: limitsSchema.partial().optional(),
    action: fields.action.extend({
      mode: fields.action.shape.mode.default("build"),
    }),
  })
  .strict();
export const automationPatchSchema = z
  .object({
    name: fields.name.optional(),
    enabled: fields.enabled.optional(),
    trigger: fields.trigger.optional(),
    schedule: fields.schedule.nullable().optional(),
    action: fields.action
      .partial()
      .extend({
        model: modelSchema.nullable().optional(),
      })
      .optional(),
    grant: fields.grant.optional(),
    limits: limitsSchema.partial().optional(),
  })
  .strict();
export type AutomationCreate = z.input<typeof automationCreateSchema>;
export type AutomationPatch = z.input<typeof automationPatchSchema>;

/** Checks the parts that belong together, so a saved automation can run. */
function checked(a: Automation): Automation {
  if (a.trigger.kind === "schedule.fired") {
    ensure(a.schedule?.cron, "A scheduled automation needs a schedule");
    try {
      parseCron(a.schedule.cron);
    } catch (e) {
      ensure(false, (e as Error).message);
    }
    ensure(validTimeZone(a.schedule.tz), `Unknown time zone: ${a.schedule.tz}`);
  }
  // The grant decides the mode: a run that may only read discusses in Plan,
  // and one allowed to build or more works in Build or Orchestrate.
  return {
    ...a,
    action: { ...a.action, mode: modeFor(a.grant, a.action.mode) },
  };
}
/** A Workspace automation starts only from `workspaceTriggers`. */
function fitsWorkspace(a: Pick<Automation, "trigger" | "builtIn">) {
  ensure(
    a.builtIn ||
      (workspaceTriggers as readonly string[]).includes(a.trigger.kind),
    "A Workspace automation runs on a schedule or with Run now: other signals belong to a project and never reach the Workspace",
  );
}
/** The mode a run works in, by its automation's grant and requested mode. */
export const modeFor = (grant: Grant, mode?: TurnMode): TurnMode =>
  grant === "read" ? "plan" : mode === "orchestrate" ? "orchestrate" : "build";
/** Refuses mismatched grants and modes. */
function consistent(grant: Grant, mode?: TurnMode, workspace = false) {
  ensure(
    mode !== "plan" || grant === "read",
    "A run that may build or orchestrate works in Build or Orchestrate mode; use the read grant for Plan runs",
  );
  ensure(
    !(mode === "orchestrate" && grant === "read"),
    "An orchestration run needs a grant of at least build; use Plan mode for read-only runs",
  );
  ensure(
    !(mode === "orchestrate" && workspace),
    "Workspace automations run in Plan or Build mode",
  );
}

const stepNames: Record<string, string> = {
  install: "dependency install",
  build: "build",
  test: "build or test",
  start: "start",
  health: "health check",
};
/** The built-in automation's instructions in the installation's own project. */
export const fixUpdatesPrompt =
  "Find the cause on main and fix it so the update succeeds. Reproduce it with the project's test command where the step allows. If the failure cannot be reproduced in a session (for example a health check against production data), explain what you found instead of guessing. Do not merge; the owner will ask.";
/**
 * Where a fix has to go, for a run in the installation's own project. Added to
 * each run rather than to the instructions, which the owner may have edited.
 */
export const fixReaches = (signal: Signal) =>
  signal.kind === "host.update_failed" && signal.facts.releases
    ? "\n\nThis installation follows releases, so a fix only on main won't be picked up: it must be merged and then released, by tagging a commit on main with the next version (vMAJOR.MINOR.PATCH). Say so when you report the fix."
    : "";
/**
 * Its instructions when the installation's repository is not a project here:
 * often the owner only follows it, and cannot merge or release there.
 */
export const fixUpdatesElsewhere = (where: string) =>
  `The installation's repository (${where}) is not a project here. Investigate the failure first: find its cause, and whether it is this installation's own (its host, data or settings) or the repository's.\n\nDon't assume the owner maintains that repository. If they don't, the fix is its maintainers' to make: draft an issue in your reply for the owner to post, with a title, what failed and at which revision, the relevant output without secrets or personal details, and the likely cause. If the owner does maintain it and a project fits, start a Build session there to fix it instead. If you can't tell, draft the issue and ask.\n\nOnly draft: don't post the issue, comment, open a pull request or deliver anything.`;

/** What happened, in the workbench's own words: the trusted part of a run's prompt. */
export function describeSignal(signal: Signal, a?: Pick<Automation, "name">) {
  switch (signal.kind) {
    case "host.update_failed": {
      const step = stepNames[signal.facts.step] ?? signal.facts.step;
      return `The workbench failed to update to ${signal.facts.revision.slice(0, 7)} at its ${step} step and kept running its previous version.\n\nUpdate notice: ${redact(signal.facts.message)}`;
    }
    case "schedule.fired":
      return `This is a scheduled run of the automation “${a?.name ?? "automation"}”, for ${signal.facts.slot}.`;
    case "manual.run":
      return `The owner started the automation “${a?.name ?? "automation"}” with Run now.`;
    case "ci.failed_after_merge":
      return `GitHub Actions ${signal.facts.status === "failed" ? "failed" : "was still failing when the workbench stopped following it"} on commit ${signal.facts.revision.slice(0, 7)}, which a merge to the default branch pushed. The failing jobs are in context.untrusted.`;
    default:
      return `${signalLabels[signal.kind]}.${signal.summary ? " What the workbench saw is in context.untrusted." : ""}`;
  }
}

/** The built-in automation that fixes failed workbench updates, for an owner. */
export function fixFailedUpdates(
  ownerId: string,
  projectId: string,
  enabled = true,
): Automation {
  return {
    ...entity(),
    ownerId,
    projectId,
    name: "Fix failed workbench updates",
    enabled,
    trigger: { kind: "host.update_failed" },
    action: { prompt: fixUpdatesPrompt, mode: "build" },
    grant: "build",
    // The launcher retries a failed revision every minute; each revision
    // gets its own session, as it always has.
    limits: { concurrent: 5, perDay: 20, maxDepth: 1 },
    builtIn: "fix-failed-updates",
  };
}
/** The owner's built-in automations, created on first need. */
export function ensureBuiltIns(store: Store, ownerId: string, enabled = true) {
  const known = store
    .all("automations", { ownerId })
    .find((a) => a.builtIn === "fix-failed-updates");
  if (known) return known;
  return store.transaction(() =>
    store.put(
      "automations",
      fixFailedUpdates(ownerId, ensureWorkspace(store, ownerId).id, enabled),
    ),
  );
}

const startOfDay = (at = Date.now()) => {
  const d = new Date(at);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  ).toISOString();
};

export function createAutomations(store: Store, domain: Domain) {
  const bus = signals(store);
  // Limits and revocation read complete queries, never a page of history:
  // however many runs were skipped, every active one still counts.
  const counted = [
    "pending",
    "started",
    "succeeded",
    "failed",
    "needs_owner",
  ] as const;
  /** The runs limits count: every active one, and those started today. */
  const runsCounted = (automationId: string, at: number) => {
    const found = new Map<string, AutomationRun>();
    for (const r of [
      ...store.all("runs", { automationId, status: ["pending", "started"] }),
      ...store.all("runs", {
        automationId,
        status: [...counted],
        createdSince: startOfDay(at),
      }),
    ])
      found.set(r.id, r);
    return [...found.values()];
  };
  /** Runs for one signal, newest first: at most one started, any skips. */
  const runsFor = (automationId: string, dedupeKey: string) =>
    store.all("runs", {
      automationId,
      where: { "signal.dedupeKey": dedupeKey },
      newest: true,
    });
  const newestRun = (automationId: string, status?: readonly string[]) =>
    store.list("runs", {
      automationId,
      ...(status && { status: [...status] }),
      newest: true,
      limit: 1,
    })[0] as AutomationRun | undefined;

  function changed(run: AutomationRun) {
    store.event(
      "run.updated",
      { id: run.id, status: run.status },
      run.projectId,
    );
  }
  function putRun(run: AutomationRun) {
    const value = store.put("runs", run);
    changed(value);
    return value;
  }
  function finish(
    run: AutomationRun,
    status: AutomationRun["status"],
    reason?: string,
  ) {
    return putRun({
      ...run,
      status,
      ...(reason ? { reason: reason.slice(0, 300) } : { reason: undefined }),
      ...(status !== "needs_owner" && { finishedAt: now() }),
    });
  }
  /** Percent of a provider's quota left, from its latest snapshot. */
  function quotaLeft(provider: Provider) {
    const q = store.get("quotas", provider);
    const used = q?.buckets.flatMap((b) => b.windows.map((w) => w.usedPercent));
    return used?.length ? 100 - Math.max(...used) : undefined;
  }

  /** Where a run works: the automation's project, or for the built-in, the installation's. */
  function target(a: Automation, signal: Signal) {
    if (
      a.builtIn !== "fix-failed-updates" ||
      signal.kind !== "host.update_failed"
    )
      return { projectId: a.projectId };
    const remote = signal.facts.remote;
    // Projects list most recently active first.
    const found =
      remote &&
      store
        .list("projects", { ownerId: a.ownerId, archived: false, limit: 500 })
        .filter((p) => !p.scope)
        .flatMap((p) =>
          p.sources
            .filter((r) => normalizeRemote(r.remote) === remote)
            .map((r) => ({ projectId: p.id, sourceId: r.id })),
        )[0];
    return found || { projectId: a.projectId };
  }

  /** Starts a run's session: an ordinary new session with the run as its origin. */
  function launch(
    a: Automation,
    run: AutomationRun,
    signal: Signal,
    depth: number,
  ) {
    const origin: Origin = {
      kind: "automation",
      automationId: a.id,
      runId: run.id,
      grant: a.grant,
      depth,
    };
    const untrusted: UntrustedPart[] = [
      ...(signal.summary
        ? [{ label: "What the workbench saw", text: signal.summary }]
        : []),
      ...(signal.untrusted ?? []),
    ];
    const mode = modeFor(a.grant, a.action.mode);
    const model = automationModel(a.action, domain.defaultAutomationModel());
    const where = target(a, signal);
    const intro = describeSignal(signal, a);
    const requestId = `automation:${run.id}`;
    const inWorkspace =
      store.get("projects", where.projectId)?.scope === "workspace";
    const ask = (content: string) => {
      ensure(domain.askWorkspace, "The Workspace is unavailable", 503);
      return domain.askWorkspace(a.ownerId, {
        content,
        requestId,
        mode,
        model,
        origin,
        untrusted,
      }).sessionId;
    };
    const elsewhere = () =>
      ask(
        `${intro}\n\n${
          a.builtIn === "fix-failed-updates" &&
          signal.kind === "host.update_failed"
            ? fixUpdatesElsewhere(signal.facts.remote ?? "unknown")
            : a.action.prompt
        }`,
      );
    let sessionId: string;
    if (inWorkspace) sessionId = elsewhere();
    else
      try {
        sessionId = store.savepoint(
          () =>
            domain.createSession(a.ownerId, {
              projectId: where.projectId,
              ...("sourceId" in where && {
                sourceId: where.sourceId,
              }),
              prompt: `${intro}${fixReaches(signal)}\n\n${a.action.prompt}`,
              model,
              mode,
              // Explicit, so no wording in the prompt becomes a delivery.
              intent: mode === "build" ? "edit" : "discuss",
              requestId,
              origin,
              untrusted,
            }).id,
        );
      } catch (error) {
        if (a.builtIn !== "fix-failed-updates") throw error;
        console.error(
          `Could not start a session to fix the update; asking the Workspace: ${redact((error as Error).message)}`,
        );
        sessionId = elsewhere();
      }
    return putRun({ ...run, status: "started", sessionId });
  }

  /** A run for a matched automation, once per signal. */
  function start(a: Automation, signal: Signal, depth: number) {
    return store.dedupe(`automation-run:${a.id}`, signal.dedupeKey, () => {
      const run = putRun({
        ...entity(),
        ownerId: a.ownerId,
        automationId: a.id,
        projectId: a.projectId,
        signal,
        status: "pending",
      });
      try {
        store.savepoint(() => launch(a, run, signal, depth));
      } catch (error) {
        finish(run, "failed", redact((error as Error).message));
      }
      return run.id;
    });
  }
  /** A skip is recorded once per signal and reason, so the owner sees why. */
  function skip(a: Automation, signal: Signal, reason: string) {
    const latest = newestRun(a.id);
    if (
      latest?.status === "skipped" &&
      latest.signal.dedupeKey === signal.dedupeKey &&
      latest.reason === reason
    )
      return;
    putRun({
      ...entity(),
      ownerId: a.ownerId,
      automationId: a.id,
      projectId: a.projectId,
      signal,
      status: "skipped",
      reason,
      finishedAt: now(),
    });
  }

  /** Its session, or the whole project, was put away: nothing in it runs. */
  const putAway = (s: Session) =>
    !!s.archivedAt || !!store.get("projects", s.projectId)?.archivedAt;
  /** The run's reviewed delivery, until it is published or stopped. */
  const readyDelivery = (run: AutomationRun) => {
    const d = run.deliveryId && store.get("deliveries", run.deliveryId);
    return d && d.status === "ready" ? d : undefined;
  };
  /** Whether a stopped session's run still goes on without its owner. */
  function goesOn(run: AutomationRun, s: Session) {
    const d = readyDelivery(run);
    return (
      !!domain.awaitingLimit(s).length || (!!d && domain.publishable(d, s))
    );
  }
  /**
   * The one way a run gives up its place to wait for its owner. Nothing it
   * left goes on by itself any more, which would run it beside its successor:
   * its limited turns, and an archived session's queued ones, wait for the
   * owner's Resume, even once the session is restored, and its unpublished
   * delivery for a retry.
   */
  function release(run: AutomationRun, s: Session, reason?: string) {
    for (const e of store.all("executions", {
      sessionId: s.id,
      status: "paused",
    }))
      if (e.retryAt && !e.resumeHeld)
        store.put("executions", { ...e, resumeHeld: true });
    if (run.deliveryId)
      domain.stopReadyDelivery(
        run.deliveryId,
        `The automation's run stopped before publication (${reason ?? "needs you"}). Retry the delivery to continue, restoring the session first if it is archived.`,
      );
    // Turns queued since the session was archived, such as pre-merge tests,
    // or left so by versions that archived them without a pause.
    if (putAway(s)) {
      const held = domain.held(s);
      if (held !== s) store.put("sessions", held);
    }
    if (run.status !== "needs_owner" || run.reason !== reason)
      finish(run, "needs_owner", reason);
  }
  /**
   * Ends active runs whose session stopped for good without a signal saying
   * so. A run keeps its place only while a worker is on it, a queued turn
   * will start (`awaitingTurn`), or it goes on by itself (`goesOn`);
   * whatever else its session's state, it would hold the place forever, and
   * every later slot would be "busy".
   */
  function settleStopped(automationId?: string) {
    for (const run of store.all("runs", {
      ...(automationId && { automationId }),
      status: ["pending", "started"],
    })) {
      const s = run.sessionId && store.get("sessions", run.sessionId);
      if (!s) {
        finish(run, "failed", "session missing");
        continue;
      }
      // Work in progress ends the run itself.
      if (s.activeExecutionId || s.writer === "delivery") continue;
      if (putAway(s)) {
        release(run, s, "session archived");
        continue;
      }
      if (s.origin?.kind !== "automation") continue;
      // Queued work doesn't start either until the owner releases control.
      if (ownerControls(s)) {
        release(run, s, "manual control");
        continue;
      }
      if (s.awaiting)
        for (const childId of s.awaiting.sessionIds) domain.wakeParent(childId);
      const current = store.require("sessions", s.id);
      if (domain.awaitingTurn(current) || current.awaiting) continue;
      const resumes = goesOn(run, s);
      const grant = effectiveOrigin(store, s.origin).grant;
      const next = afterTurn(run, { status: s.status }, grant, {
        lowered: grant !== s.origin.grant,
        resumes,
      });
      if (next.kind === "finish" && next.status === "needs_owner")
        release(run, s, next.reason);
      // Such as a limited delivery step that a later turn left behind.
      else if (!resumes)
        release(run, s, run.deliveryId ? "delivery stopped" : "turn stopped");
    }
  }

  /** Moves a run along when its session or delivery reports. */
  function progress(signal: Signal) {
    const s = signal.sessionId
      ? store.get("sessions", signal.sessionId)
      : undefined;
    const origin = s?.origin;
    if (!s || origin?.kind !== "automation") return;
    const run = store.get("runs", origin.runId);
    if (!run || run.sessionId !== s.id) return;
    let next: Next;
    if (signal.kind === "turn.finished" || signal.kind === "turn.needs_owner") {
      // Asked to stop, but the worker hasn't yet: the turn reports when it
      // ends, and until then the run is still at work.
      if (s.activeExecutionId) return;
      // However this turn ended, the run's delivery is about to be published.
      const ready = readyDelivery(run);
      if (ready && domain.publishable(ready, s)) return;
      const grant = effectiveOrigin(store, origin).grant;
      next = afterTurn(run, signal.facts, grant, {
        lowered: grant !== origin.grant,
        resumes: goesOn(run, s),
        coordinates:
          store.get("projects", s.projectId)?.scope === "workspace" ||
          !!s.orchestrate,
        awaiting: !!s.awaiting || domain.awaitingTurn(s),
      });
    } else if (
      (signal.kind === "delivery.merged" ||
        signal.kind === "delivery.draft_ready" ||
        signal.kind === "delivery.blocked") &&
      run.deliveryId === signal.facts.deliveryId
    )
      // A step that a provider limit paused stops its delivery only until the
      // step resumes by itself.
      next =
        runFinished(run) ||
        (signal.kind === "delivery.blocked" && domain.awaitingLimit(s).length)
          ? { kind: "wait" }
          : afterDelivery(signal.kind);
    else return;
    if (next.kind === "wait") return;
    if (next.kind === "finish") {
      if (next.status === "needs_owner") release(run, s, next.reason);
      else if (run.status !== next.status || run.reason !== next.reason)
        finish(run, next.status, next.reason);
      return;
    }
    // The owner asked for this by granting it: the delivery is requested in
    // the owner's name, with the run as its origin, and runs unchanged.
    const asked: Origin = effectiveOrigin(store, origin);
    try {
      store.savepoint(() => {
        if (next.mode === "review_fix") {
          domain.requestReviewFix(
            s.id,
            s.ownerId,
            `automation:${run.id}:review`,
            asked,
          );
          putRun({
            ...run,
            status: "started",
            reason: undefined,
            requested: "review_fix",
          });
        } else {
          const d = domain.requestDelivery(
            s.id,
            s.ownerId,
            undefined,
            next.mode,
            asked,
          );
          const merged = d.status === "merged";
          putRun({
            ...run,
            status: merged ? "succeeded" : "started",
            reason: undefined,
            requested: next.mode,
            deliveryId: d.id,
            ...(merged && { finishedAt: now() }),
          });
        }
      });
    } catch (error) {
      release(run, s, redact((error as Error).message).slice(0, 300));
    }
  }

  bus.subscribe("automations", (signal) => {
    progress(signal);
    if (!(triggerKinds as readonly string[]).includes(signal.kind)) return;
    // A signal raised again (a retried request, a repeated report) has
    // already started its run: it neither starts another nor counts as a skip.
    const automations = store
      .all("automations", { ownerId: signal.ownerId })
      .filter(
        (a) =>
          a.enabled &&
          !runsFor(a.id, signal.dedupeKey).some((r) => r.status !== "skipped"),
      );
    if (!automations.length) return;
    for (const a of automations) settleStopped(a.id);
    const settings = store.require("settings", "settings");
    const at = Date.now();
    const matched = match(
      signal,
      automations,
      automations.flatMap((a) => runsCounted(a.id, at)),
      {
        paused: !!settings.automationsPaused,
        quotaLeft,
        defaultModel: settings.automation,
        now: at,
      },
    );
    for (const { automation, reason } of matched.skip)
      skip(automation, signal, reason);
    for (const { automation, depth } of matched.start)
      start(automation, signal, depth);
  });

  /**
   * The recovery tick: runs that stopped for good give up their place, then
   * due schedule slots fire, missed ones coalesced. Each
   * automation fires in its own savepoint, so one that fails leaves the
   * others firing; a slot that fires no run leaves a skipped run saying why,
   * never nothing.
   */
  function tick(at = new Date()) {
    try {
      store.savepoint(() => settleStopped());
    } catch (error) {
      console.error(
        `Automation runs could not be settled: ${redact((error as Error).message)}`,
      );
    }
    if (store.get("settings", "settings")?.automationsPaused) return;
    for (const a of store.all("automations")) {
      if (!a.enabled || a.trigger.kind !== "schedule.fired" || !a.schedule)
        continue;
      const schedule = a.schedule;
      let slot: string | undefined;
      try {
        slot = dueSlot(schedule.cron, schedule.tz, schedule.lastSlot, at);
      } catch (error) {
        scheduleSkipped(
          a,
          "schedule",
          `The schedule can't be read: ${(error as Error).message}`,
        );
        continue;
      }
      if (!slot) continue;
      const fired = {
        kind: "schedule.fired" as const,
        ownerId: a.ownerId,
        projectId: a.projectId,
        dedupeKey: `${a.id}:${slot}`,
        facts: { automationId: a.id, slot },
      };
      try {
        store.savepoint(() => {
          store.put("automations", {
            ...a,
            schedule: { ...schedule, lastSlot: slot },
          });
          bus.emit(fired);
        });
      } catch (error) {
        // The slot stays due and is tried again on the next tick.
        scheduleSkipped(
          a,
          slot,
          `The scheduled slot couldn't fire: ${(error as Error).message}`,
        );
        continue;
      }
      // Subscribers' own failures are only logged by the bus: the slot is
      // spent, so its run, or the reason there is none, is recorded here.
      if (!runsFor(a.id, fired.dedupeKey).length)
        scheduleSkipped(
          a,
          slot,
          "The scheduled slot fired but started no run; see the server log",
        );
    }
  }
  /** A schedule that couldn't fire: recorded once per slot and reason. */
  function scheduleSkipped(a: Automation, slot: string, why: string) {
    const reason = redact(why).slice(0, 500);
    try {
      store.savepoint(() => {
        const latest = newestRun(a.id);
        if (
          latest?.status === "skipped" &&
          latest.signal.dedupeKey === `${a.id}:${slot}` &&
          latest.reason === reason
        )
          return;
        console.error(`Automation schedule "${a.name}" (${a.id}): ${reason}`);
        skip(
          a,
          {
            kind: "schedule.fired",
            ownerId: a.ownerId,
            projectId: a.projectId,
            dedupeKey: `${a.id}:${slot}`,
            facts: { automationId: a.id, slot },
          },
          reason,
        );
      });
    } catch (error) {
      console.error(
        `Automation schedule "${a.name}" (${a.id}): ${reason}; the skip could not be recorded: ${redact((error as Error).message)}`,
      );
    }
  }
  domain.tick = (at) => tick(at);

  // Owner actions (server/actions.ts), also used by the Workspace.
  function automation(owner: string, id: string) {
    const a = store.get("automations", id);
    ensure(a && a.ownerId === owner, "Automation not found", 404);
    return a;
  }
  function event(a: Automation) {
    store.event("automation.updated", { id: a.id }, a.projectId);
  }
  /**
   * A change that lowers a grant or disables reaches work in progress: every
   * open delivery requested for this automation, by its runs or by work they
   * delegated, whatever the run's own status. Queued edits are held when
   * claimed (Domain.claim).
   */
  function enforce(a: Automation) {
    for (const d of store.all("deliveries", {
      status: [...openDeliveryStatuses],
      where: { "origin.automationId": a.id },
    }))
      domain.stopUnauthorized(d);
  }
  /**
   * Why an enabled schedule isn't running: its latest slot was skipped or
   * couldn't start. A skip the owner's own limits ask for is no news: the
   * daily limit, or a run that was simply still working at the next slot.
   */
  function attention(a: Automation, last: AutomationRun | undefined) {
    if (!a.enabled || a.trigger.kind !== "schedule.fired") return;
    if (store.get("projects", a.projectId)?.archivedAt) return;
    const latest = newestRun(a.id);
    if (latest?.status === "failed")
      return {
        since: latest.createdAt,
        message: `Its latest run couldn't start: ${latest.reason ?? "unknown error"}`,
      };
    if (latest?.status !== "skipped" || latest.reason === "daily limit") return;
    let why = latest.reason ?? "unknown reason";
    if (why === "busy") {
      if (!last || last.status === "succeeded") return;
      const s = last.sessionId && store.get("sessions", last.sessionId);
      const waits =
        s && domain.awaitingLimit(s).length
          ? "to resume after a provider limit"
          : readyDelivery(last)
            ? "for its delivery to be published"
            : undefined;
      if (runActive(last) && !waits) return;
      why = runActive(last)
        ? `its last run is waiting ${waits}`
        : `its last run stopped before finishing (${last.reason ?? last.status})`;
    } else if (why === "quota")
      why = "its provider has less quota left than its limit asks for";
    const [first] = store.list("runs", {
      automationId: a.id,
      status: "skipped",
      ...(last && { createdSince: last.createdAt }),
      limit: 1,
    });
    return {
      since: (first ?? latest).createdAt,
      message: `Scheduled runs were skipped: ${why}`,
    };
  }
  function view(a: Automation) {
    const last = newestRun(a.id, counted);
    const stalled = attention(a, last);
    let next: string | undefined;
    if (a.enabled && a.trigger.kind === "schedule.fired" && a.schedule)
      try {
        next = nextSlot(a.schedule.cron, a.schedule.tz, new Date());
      } catch {
        /* Omit nextAt if a stored schedule can no longer be parsed. */
      }
    return {
      ...a,
      ...(last && { lastRun: last }),
      ...(next && { nextAt: next }),
      ...(stalled && { attention: stalled }),
    };
  }
  function list(owner: string, projectId?: string) {
    ensureBuiltIns(store, owner);
    return store
      .all("automations", { ownerId: owner, ...(projectId && { projectId }) })
      .map(view);
  }
  /** Instructions still fit once their snippets are filled in. */
  const fitsWithSnippets = (owner: string, prompt: string) =>
    ensureFits(
      store,
      owner,
      prompt,
      filledLimits.automation,
      "The automation's instructions",
    );
  function create(owner: string, input: AutomationCreate) {
    const b = automationCreateSchema.parse(input);
    const p = domain.project(b.projectId, owner);
    consistent(b.grant, b.action.mode, !!p.scope);
    ensure(!p.archivedAt, "Restore this project to add automations to it", 409);
    if (p.scope) fitsWorkspace(b);
    fitsWithSnippets(owner, b.action.prompt);
    return store.transaction(() => {
      const a = store.put(
        "automations",
        checked({
          ...entity(),
          ownerId: owner,
          ...b,
          action: {
            ...b.action,
            ...(b.action.model && {
              model: domain.supportedModel(b.action.model),
            }),
          },
          limits: { ...defaultLimits, ...b.limits },
          ...(b.schedule && {
            // A new schedule starts with the next slot, not a missed one.
            schedule: { ...b.schedule, lastSlot: new Date().toISOString() },
          }),
        }),
      );
      event(a);
      return view(a);
    });
  }
  function update(owner: string, id: string, input: AutomationPatch) {
    const b = automationPatchSchema.parse(input);
    const a = automation(owner, id);
    consistent(
      b.grant ?? a.grant,
      b.action?.mode,
      !!store.get("projects", a.projectId)?.scope,
    );
    if (b.action?.prompt !== undefined)
      fitsWithSnippets(owner, b.action.prompt);
    ensure(
      !a.builtIn || (!b.trigger && b.schedule === undefined),
      "A built-in automation keeps its trigger",
      409,
    );
    if (b.trigger && store.get("projects", a.projectId)?.scope)
      fitsWorkspace({ trigger: b.trigger, builtIn: a.builtIn });
    return store.transaction(() => {
      const { schedule, ...rest } = b;
      const { model, ...actionPatch } = b.action ?? {};
      const action = { ...a.action, ...actionPatch };
      if (model === null) delete action.model;
      else if (model !== undefined) action.model = model;
      if (action.model) action.model = domain.supportedModel(action.model);
      const nextSchedule =
        schedule === null
          ? undefined
          : schedule
            ? {
                ...schedule,
                lastSlot:
                  schedule.cron === a.schedule?.cron &&
                  schedule.tz === a.schedule?.tz
                    ? a.schedule?.lastSlot
                    : new Date().toISOString(),
              }
            : a.schedule;
      const value = store.put(
        "automations",
        checked({
          ...a,
          ...rest,
          // The same trigger keeps its filter unless the change names one
          // (an empty one clears it): editing other fields never widens it.
          trigger:
            b.trigger &&
            b.trigger.filter === undefined &&
            b.trigger.kind === a.trigger.kind &&
            a.trigger.filter
              ? { ...b.trigger, filter: a.trigger.filter }
              : (b.trigger ?? a.trigger),
          schedule: nextSchedule,
          action,
          limits: { ...a.limits, ...b.limits },
          ...(b.enabled === true &&
            !a.enabled &&
            a.schedule && {
              // Turning a schedule back on skips the slots it missed.
              schedule: {
                ...(nextSchedule ?? a.schedule),
                lastSlot: new Date().toISOString(),
              },
            }),
        }),
      );
      enforce(value);
      event(value);
      return view(value);
    });
  }
  function remove(owner: string, id: string) {
    const a = automation(owner, id);
    ensure(!a.builtIn, "Turn a built-in automation off instead", 409);
    return store.transaction(() => {
      store.remove("automations", a.id);
      // Its runs in progress lose their authority with it.
      enforce(a);
      event(a);
      return { id: a.id, deleted: true };
    });
  }
  /**
   * Run now. The owner's own request is held only by the pause and the
   * chain. Asked by work an automation's run is doing (`cause`, from the
   * acting turn's origin), it is part of that chain and meets every limit.
   */
  function runNow(
    owner: string,
    id: string,
    requestId: string,
    cause?: Signal["cause"],
  ) {
    const a = automation(owner, id);
    return store.transaction(() => {
      const dedupeKey = `manual:${a.id}:${requestId}`;
      bus.emit({
        kind: "manual.run",
        ownerId: owner,
        projectId: a.projectId,
        dedupeKey,
        facts: { automationId: a.id },
        ...(cause && { cause }),
      });
      const runs = runsFor(a.id, dedupeKey);
      const run = runs.find((r) => r.status !== "skipped") ?? runs[0];
      ensure(
        run,
        a.enabled
          ? "The automation didn't run"
          : "Turn the automation on to run it",
        409,
      );
      return run;
    });
  }
  /** Runs for the Runs view, newest first, with what they ran on. */
  function runs(owner: string, projectId?: string, limit = 100) {
    const names = new Map(
      store.all("automations", { ownerId: owner }).map((a) => [a.id, a.name]),
    );
    return store
      .list("runs", {
        ownerId: owner,
        ...(projectId && { projectId }),
        newest: true,
        limit,
      })
      .map((r) => ({
        ...r,
        automationName: names.get(r.automationId),
        signalLabel: signalLabels[r.signal.kind],
        ...(r.sessionId && {
          sessionTitle: store.get("sessions", r.sessionId)?.title,
        }),
        signal: { ...r.signal, untrusted: undefined },
      }));
  }
  /** Runs started today, for limits shown in the editor. */
  const startedToday = (id: string) =>
    store.all("runs", {
      automationId: id,
      status: [...counted],
      createdSince: startOfDay(),
    }).length;
  return {
    list,
    create,
    update,
    remove,
    runNow,
    runs,
    tick,
    startedToday,
    get: automation,
  };
}
export type Automations = ReturnType<typeof createAutomations>;
