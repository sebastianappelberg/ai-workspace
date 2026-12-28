// The signal bus. Each derivation turns one table's change into signals,
// (before, after) → Signal[], and runs as a store observer, so signals are
// raised inside the transaction that caused them, after it settled. emit()
// raises facts from outside, also inside a transaction. Subscribers only
// write records (pushes, activity, runs, sessions, deliveries), each in its
// own savepoint: whatever leaves the database already has its own durable
// queue, so reacting in the causing transaction is atomic and happens once.
import type { Store } from "./store.ts";
import type {
  Delivery,
  DeliverySignal,
  Origin,
  Tables,
} from "../shared/types.ts";
import { signalSchema, type Signal } from "../shared/signals.ts";
import {
  approvalTerminal,
  operationsNotification,
} from "../contract/operations.ts";
import {
  deliveryNotification,
  mergeNotification,
  turnNotification,
} from "../shared/notifications.ts";
import { ciHeadline } from "../shared/ci.ts";
import { filesChangedAfterReview } from "./delivery-machine.ts";
import { batchSent, linkedProjects, summarize } from "./connections/index.ts";
import { describe } from "../integrations/index.ts";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";

/** What the session list and alerts read of a session's open delivery. */
export function deliverySignal(
  store: Pick<Store, "list">,
  d: Delivery,
): DeliverySignal {
  const last = store
    .list("executions", { sessionId: d.sessionId, newest: true, limit: 20 })
    .find((e) => e.status !== "queued");
  return {
    mode: d.mode,
    status: d.status,
    findings: d.findings.length,
    ...(d.testsFailed && { testsFailed: true }),
    ownsLastTurn: last?.deliveryId === d.id,
    changedByOwner: d.error === filesChangedAfterReview,
    ...(d.toParent && { toParent: true }),
  };
}
/** The settled state a derivation reads besides the change itself. */
export type View = Pick<Store, "get" | "all" | "list">;
export type Derivation<K extends keyof Tables> = (
  before: Tables[K] | undefined,
  after: Tables[K],
  view: View,
) => Signal[];

const busy = new Set<string | undefined>(["queued", "working"]);
const asksOwner = new Set<string>(["question", "blocked", "paused"]);

/**
 * The automation run responsible for a piece of work, for chain limits: read
 * from the execution or delivery that did it, never from the session it
 * happened in. An owner's session that an automation's run delegated work to
 * is still the owner's, and an automation's session the owner then steers is
 * the owner's work too.
 */
export function causeOf(origin: Origin | undefined): Signal["cause"] {
  return origin?.kind === "automation"
    ? { runId: origin.runId, depth: origin.depth }
    : undefined;
}

/**
 * A session's turn stopped: its active execution ended, or it stopped being
 * busy. One signal per stop, whether or not anyone is told; `summary` is what
 * the owner is told, when they are.
 */
export const sessionSignals: Derivation<"sessions"> = (before, after, view) => {
  const endedId =
    before?.activeExecutionId &&
    before.activeExecutionId !== after.activeExecutionId
      ? before.activeExecutionId
      : undefined;
  const ended = endedId ? view.get("executions", endedId) : undefined;
  const outcome =
    ended &&
    (ended.status === "succeeded" ||
      ended.status === "failed" ||
      ended.status === "paused")
      ? ended.status
      : undefined;
  const stopped = busy.has(before?.status) && !busy.has(after.status);
  if (!outcome && !stopped) return [];
  const question = !!ended?.question;
  const review =
    ended?.kind === "review" && outcome === "succeeded"
      ? reviewOf(view, ended.id)
      : undefined;
  const finished = outcome
    ? outcome === "succeeded" && !question && !asksOwner.has(after.status)
    : !asksOwner.has(after.status);
  // The turn that ended, or else the session's latest one (held or stopped
  // before it ran).
  const responsible =
    ended ??
    view.list("executions", { sessionId: after.id, newest: true, limit: 1 })[0];
  const cause = causeOf(responsible?.origin);
  let summary: string | undefined;
  if (turnNotification(before?.status, after)) {
    const [latest] = view.list("deliveries", {
      sessionId: after.id,
      newest: true,
      limit: 1,
    });
    const delivery =
      latest && !["merged", "closed"].includes(latest.status)
        ? deliverySignal(view, latest)
        : undefined;
    summary = turnNotification(before?.status, { ...after, delivery });
  }
  return [
    {
      kind: finished ? "turn.finished" : "turn.needs_owner",
      ownerId: after.ownerId,
      projectId: after.projectId,
      sessionId: after.id,
      dedupeKey: `turn:${outcome ? ended!.id : `${after.id}:${after.updatedAt}`}`,
      ...(summary && { summary }),
      facts: {
        status: after.status,
        ...(before?.status && { was: before.status }),
        ...(outcome && { executionId: ended!.id, outcome }),
        ...(question && { question }),
        ...(review && { review }),
      },
      ...(cause && { cause }),
    },
  ];
};
/**
 * A review step's verdict, from the artifact it published. One that left no
 * readable verdict did not pass, as the delivery machine treats it.
 */
function reviewOf(view: View, executionId: string) {
  const artifact = view
    .list("artifacts", { executionId, newest: true, limit: 20 })
    .find((a) => a.kind === "review");
  if (!artifact?.content) return { passed: false, findings: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(artifact.content);
  } catch {
    /* Corrupt review artifacts count as unpassed. */
    return { passed: false, findings: 0 };
  }
  const v =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { passed?: unknown; findings?: unknown })
      : undefined;
  if (typeof v?.passed === "boolean")
    return {
      passed: v.passed,
      findings: Array.isArray(v.findings) ? v.findings.length : 0,
    };
  return { passed: false, findings: 0 };
}

/** CI failing after a merge, and a delivery stopping, publishing or merging. */
export const deliverySignals: Derivation<"deliveries"> = (
  before,
  after,
  view,
) => {
  const session = view.get("sessions", after.sessionId);
  if (!session) return [];
  const cause = causeOf(after.origin);
  const common = {
    ownerId: session.ownerId,
    projectId: after.projectId,
    sessionId: after.sessionId,
    ...(cause && { cause }),
  };
  const facts = {
    deliveryId: after.id,
    ...(after.mode && { mode: after.mode }),
    ...(before?.status && { was: before.status }),
  };
  // CI failing on a merged commit is news even though the merge itself is done.
  if (
    after.ci &&
    before?.ci?.status !== after.ci.status &&
    (after.ci.status === "failed" ||
      (after.ci.status === "timed_out" && after.ci.failures.length))
  )
    return [
      {
        kind: "ci.failed_after_merge",
        ...common,
        dedupeKey: `ci:${after.id}:${after.ci.revision}:${after.ci.status}`,
        summary: ciHeadline(after.ci).slice(0, 200),
        facts: {
          deliveryId: after.id,
          revision: after.ci.revision,
          status: after.ci.status,
        },
        untrusted: after.ci.failures.slice(0, 6).map((f) => ({
          label: `${f.workflow} / ${f.job}`.slice(0, 100),
          text: redact(
            [
              f.steps.length ? `Failed steps: ${f.steps.join(", ")}` : "",
              ...f.annotations,
              f.log ?? "",
            ]
              .filter(Boolean)
              .join("\n"),
          ).slice(-4000),
        })),
      },
    ];
  if (before?.status === after.status) return [];
  // A merge usually archives its session, which turn notices leave out, and
  // its notice is how the owner finds it again to continue.
  if (after.status === "merged") {
    const summary = mergeNotification(after);
    return [
      {
        kind: "delivery.merged",
        ...common,
        dedupeKey: `merged:${after.id}`,
        ...(summary && { summary }),
        facts: {
          ...facts,
          ...(after.revision && { revision: after.revision }),
        },
      },
    ];
  }
  const summary = deliveryNotification(
    before?.status,
    deliverySignal(view, after),
    session,
  );
  const told = summary ? { summary } : {};
  if (after.status === "blocked")
    return [
      {
        kind: "delivery.blocked",
        ...common,
        dedupeKey: `blocked:${after.id}:${after.updatedAt}`,
        ...told,
        facts: { ...facts, findings: after.findings.length },
      },
    ];
  if (after.status === "draft")
    return [
      {
        kind: "delivery.draft_ready",
        ...common,
        dedupeKey: `draft:${after.id}:${after.updatedAt}`,
        ...told,
        facts,
      },
    ];
  return [];
};

/**
 * A resource went down, recovered or stopped being trusted: one signal for
 * each project linked to it, so each project's automations may react. The
 * debounce in contract/operations.ts has already ruled out blips.
 */
export const resourceSignals: Derivation<"resources"> = (
  before,
  after,
  view,
) => {
  const notices = operationsNotification(before, after);
  if (!notices.length) return [];
  const projects = linkedProjects(view, after.id);
  return notices.flatMap(({ key, body }) => {
    const check = after.checks[key];
    return projects.map(
      (projectId) =>
        ({
          kind:
            key === "sign-in"
              ? "ops.connection_blocked"
              : check?.state === "ok"
                ? "ops.check_recovered"
                : key === "production"
                  ? "ops.production_failed"
                  : "ops.check_down",
          ownerId: after.ownerId,
          projectId,
          dedupeKey: `ops:${after.id}:${projectId}:${key}:${check?.state ?? after.status}:${after.updatedAt}`,
          summary: body.slice(0, 2000),
          facts: {
            resourceId: after.id,
            key,
            ...(check
              ? { checkId: check.id, state: check.state }
              : { state: after.status }),
          },
        }) satisfies Signal,
    );
  });
};

/**
 * A platform token that stopped working is one signal for every site it
 * watched, not one per site.
 */
export const connectionSignals: Derivation<"connections"> = (
  before,
  after,
  view,
) => {
  if (
    after.status !== "needs_sign_in" ||
    // The sources' credential isn't replaced in Settings → Connections: it
    // has its own sign-in.
    describe(after.adapter)?.auth.type === "source" ||
    !before ||
    before.status === "needs_sign_in" ||
    before.status === "connecting"
  )
    return [];
  const watched = view
    .all("resources", { ownerId: after.ownerId })
    .filter((r) => r.connectionId === after.id)
    .flatMap((r) => linkedProjects(view, r.id).slice(0, 1));
  return [
    {
      kind: "account.needs_sign_in",
      ownerId: after.ownerId,
      ...(watched[0] && { projectId: watched[0] }),
      dedupeKey: `account:${after.id}:${after.updatedAt}`,
      summary: `${after.name} no longer accepts the workbench's token${watched.length ? `, so ${watched.length === 1 ? "1 site isn't" : `${watched.length} sites aren't`} being watched` : ""}. Replace it in Settings → Connections.`,
      facts: { connectionId: after.id, watched: watched.length },
    },
  ];
};

/** An approval the owner gave finished running, whoever proposed it. */
export const batchSignals: Derivation<"approvals"> = (before, after) => {
  if (
    before?.status === after.status ||
    (after.status !== "done" &&
      after.status !== "partial" &&
      after.status !== "failed") ||
    (before && approvalTerminal.has(before.status))
  )
    return [];
  return [
    {
      kind: "approval.finished",
      ownerId: after.ownerId,
      projectId: after.projectId,
      dedupeKey: `batch:${after.id}`,
      summary:
        after.status === "failed" && after.error
          ? batchSent(after)
            ? `A batch on ${after.queueTitle} stopped: ${after.error.slice(0, 150)}. ${summarize(after)}.`
            : `A batch on ${after.queueTitle} didn't run: ${after.error.slice(0, 150)}`
          : `Batch on ${after.queueTitle}: ${summarize(after)}.`,
      facts: {
        approvalId: after.id,
        provider: "connections",
        kind: after.kind,
        resourceId: after.resourceId,
        status: after.status,
      },
    },
  ];
};

/**
 * An agent proposed a batch, which waits for the owner's passkey. The owner's
 * own batches don't: they're applying it already.
 */
export const approvalSignals: Derivation<"approvals"> = (before, after) => {
  if (before || after.status !== "proposed" || !after.proposedBy) return [];
  const sent = after.items.filter((item) => item.action !== "leave").length;
  const what =
    after.kind === "write"
      ? `${sent === 1 ? "A write" : `${sent} writes`} to ${after.resourceName}`
      : `${sent === 1 ? "A decision" : `${sent} decisions`} on ${after.queueTitle} in ${after.resourceName}`;
  return [
    {
      kind: "approval.waiting",
      ownerId: after.ownerId,
      projectId: after.projectId,
      dedupeKey: `approval:${after.id}`,
      summary: `${what} ${sent === 1 ? "waits" : "wait"} for your passkey.`,
      facts: {
        approvalId: after.id,
        provider: "connections",
        kind: after.kind,
        needs: "passkey",
        resourceId: after.resourceId,
      },
    },
  ];
};

/** Work asked the owner for access, which only their passkey grants. */
export const accessRequestSignals: Derivation<"accessRequests"> = (
  before,
  after,
) => {
  if (before || after.status !== "pending") return [];
  return [
    {
      kind: "approval.waiting",
      ownerId: after.ownerId,
      projectId: after.projectId,
      dedupeKey: `access-request:${after.id}`,
      summary: `Work asks for access to ${after.connectionName}: ${after.reason.slice(0, 150)}`,
      facts: {
        approvalId: after.id,
        provider: "connections",
        kind: "access",
        needs: "passkey",
      },
    },
  ];
};

const derivations: { [K in keyof Tables]?: Derivation<K> } = {
  sessions: sessionSignals,
  deliveries: deliverySignals,
  resources: resourceSignals,
  connections: connectionSignals,
  accessRequests: accessRequestSignals,
  approvals: (before, after, view) => [
    ...approvalSignals(before, after, view),
    ...batchSignals(before, after, view),
  ],
};

export type Subscriber = (signal: Signal) => void;
export interface Signals {
  /** Raises a fact from outside; must run inside a transaction. */
  emit(signal: Signal): void;
  /** Adds a subscriber, replacing an earlier one of the same name. */
  subscribe(name: string, handler: Subscriber): void;
}
const buses = new WeakMap<Store, Signals>();

/** The store's signal bus, created with its derivations on first use. */
export function signals(store: Store): Signals {
  const known = buses.get(store);
  if (known) return known;
  const subscribers = new Map<string, Subscriber>();
  const dispatch = (signal: Signal) => {
    for (const [name, handler] of subscribers)
      try {
        store.savepoint(() => handler(signal));
      } catch (e) {
        console.error(
          `Signal subscriber ${name} failed on ${signal.kind}: ${redact((e as Error).message)}`,
        );
      }
  };
  for (const [kind, derive] of Object.entries(derivations) as [
    keyof Tables,
    Derivation<keyof Tables>,
  ][])
    store.observe(kind, (before, after) => {
      for (const signal of derive(before, after, store)) dispatch(signal);
    });
  const bus: Signals = {
    emit(signal) {
      ensure(store.inTransaction, "Signals are emitted inside a transaction");
      dispatch(signalSchema.parse(signal));
    },
    subscribe(name, handler) {
      subscribers.set(name, handler);
    },
  };
  buses.set(store, bus);
  return bus;
}
