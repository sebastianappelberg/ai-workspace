import { githubRepository } from "../../contract/platforms.ts";
import {
  baseBranch,
  type Delivery,
  type Execution,
  type Session,
} from "../../shared/types.ts";
import {
  landedSince,
  landingOrder,
  overtaken,
  type LandingCandidate,
} from "../delivery-machine.ts";
import type { Operations } from "../operations.ts";
import type { Store } from "../store.ts";
import type { Deliveries } from "./deliveries.ts";
import { ownerControls, startsTurns } from "./helpers.ts";
import type { Models } from "./models.ts";

export interface LandingDeps {
  deliveries: Pick<Deliveries, "authorized" | "reintegrateMain" | "queueTests">;
  models: Pick<Models, "resolveModel" | "reviewModel">;
  operations: Pick<Operations, "open">;
}

/** Statuses that may hold a landing mark, taken over with the slot. */
const unfinished: Delivery["status"][] = [
  "integrating",
  "awaiting_input",
  "reviewing",
  "repairing",
  "testing",
  "ready",
  "blocked",
];

/**
 * The landing queue: one approved main merge per project, repository and
 * branch integrates again, tests and pushes at a time. It only orders work;
 * the fast-forward push in `publishMain` stays what keeps main safe.
 */
export function createLanding(store: Store, deps: LandingDeps) {
  /**
   * Whether a reviewed delivery will be published without its owner: only a
   * worker's writer, a running turn, an environment operation or another
   * landing merge, which all end, may still delay it. Queued work stops a
   * main merge until it has run.
   */
  function publishable(d: Delivery, s: Session) {
    return (
      d.status === "ready" &&
      !!d.reviewedRevision &&
      deps.deliveries.authorized(d, s) &&
      !s.readOnly &&
      !ownerControls(s) &&
      (d.mode !== "merge_main" || (!!d.mainRevision && !queued(s.id, 1).length))
    );
  }

  const queued = (sessionId: string, limit = 500) =>
    store.list("executions", { sessionId, status: "queued", limit });

  /** Whether a queued step has a model, without which it never starts. */
  const hasModel = (e: Execution, s: Session) =>
    !!deps.models
      .resolveModel(
        e.kind === "review" && !e.model.trim() ? deps.models.reviewModel(s) : e,
        e.kind,
      )
      .model.trim();

  /**
   * Whether a merge's step is running or its publication is claimed. Either
   * ends by itself, or with its lease, and until then nothing else may start
   * in its turn, even if its owner stops or locks the session meanwhile.
   */
  const underway = (d: Delivery, s: Session) =>
    !!d.leaseToken ||
    (!!s.activeExecutionId &&
      store.require("executions", s.activeExecutionId).deliveryId === d.id);

  /**
   * Whether a merge goes on without its owner and without waiting for work in
   * its session that isn't its own step.
   */
  function goesOn(d: Delivery, s: Session) {
    if (underway(d, s)) return true;
    if (d.status === "ready")
      return (
        publishable(d, s) &&
        !s.writer &&
        !s.activeExecutionId &&
        !deps.operations.open(s.id)
      );
    if (s.readOnly || s.activeExecutionId || !deps.deliveries.authorized(d, s))
      return false;
    const steps = queued(s.id);
    return (
      !!steps.length &&
      steps.every((e) => e.deliveryId === d.id && hasModel(e, s)) &&
      startsTurns(store, s) &&
      !deps.operations.open(s.id)
    );
  }

  /** The unfinished or `merged` merges that land where `d` does, `d` included. */
  function sameTarget(d: Delivery, status: Delivery["status"][]) {
    const project = store.require("projects", d.projectId);
    const target = (x: Delivery) => {
      const s = store.require("sessions", x.sessionId);
      // One repository can be listed twice in a project, spelled differently.
      const source = project.sources.find((r) => r.id === s.sourceId);
      return JSON.stringify([
        githubRepository(source?.remote ?? "") ?? source?.remote ?? s.sourceId,
        baseBranch(project, s, x),
      ]);
    };
    const own = target(d);
    return store
      .all("deliveries", { projectId: d.projectId, status })
      .filter((x) => target(x) === own);
  }

  /** Whose turn it is where `d` lands. */
  function turn(d: Delivery) {
    const projectAway = !!store.require("projects", d.projectId).archivedAt;
    return landingOrder(
      sameTarget(d, unfinished)
        .filter((x) => x.mode === "merge_main")
        .map((x): LandingCandidate => {
          const s = store.require("sessions", x.sessionId);
          return {
            delivery: x,
            goesOn: goesOn(x, s),
            setAside:
              !underway(x, s) &&
              (projectAway || !!s.archivedAt || s.status === "paused"),
          };
        }),
    );
  }

  /**
   * When the main `d` last integrated was read, at the earliest: its last
   * integration, or the one before that whose unfinished merge it continued.
   */
  function integratedAt(d: Delivery) {
    const runs = store
      .all("executions", { deliveryId: d.id })
      .filter((e) => e.kind === "integration");
    let i = runs.length - 1;
    while (
      i > 0 &&
      (runs[i - 1].question || runs[i - 1].status !== "succeeded")
    )
      i--;
    return runs[i]?.createdAt;
  }

  /** What landed since `d` read the main it integrated, if anything did. */
  const missed = (d: Delivery) =>
    landedSince(d, integratedAt(d), sameTarget(d, ["merged"]));

  /**
   * Whether the merge whose turn it is just integrated a main another delivery
   * has moved since: an integration resumed after losing its turn finishes the
   * Git merge it had begun.
   */
  function behind(d: Delivery, mainRevision?: string) {
    return !!d.landing && !!mainRevision && !!missed({ ...d, mainRevision });
  }

  /**
   * Integrates again, in the same turn, a merge that was `behind`, before its
   * review or tests. Not while its owner holds the session or it needs a
   * repair or an answer: `land` then checks it before its tests.
   */
  function catchUp(d: Delivery) {
    const s = store.require("sessions", d.sessionId);
    if (
      !["ready", "reviewing"].includes(d.status) ||
      s.readOnly ||
      !startsTurns(store, s)
    )
      return;
    const held = store.put("deliveries", { ...d, landing: true });
    return deps.deliveries.reintegrateMain(d.id, missed(held)?.revision);
  }

  /** Gives `d` the slot; whoever had it before must take it again to go on. */
  function take(d: Delivery) {
    for (const x of sameTarget(d, unfinished)) {
      if (x.id === d.id || x.mode !== "merge_main") continue;
      if (x.landing) store.put("deliveries", { ...x, landing: false });
      // Sessions that wait show whom they wait for.
      if (x.status === "ready" || overtaken(x))
        store.event("delivery.updated", { id: x.id }, x.projectId, x.sessionId);
    }
    return store.put("deliveries", { ...d, landing: true });
  }

  /**
   * Whether a queued integration may start. One whose merge lost the slot
   * while it was stopped takes it again first, or stays queued: it would
   * integrate a main that the merge landing now is about to move.
   */
  function mayIntegrate(id: string) {
    const d = store.require("deliveries", id);
    if (!overtaken(d)) return true;
    const first = turn(d);
    if (first && first.id !== d.id) return false;
    take(d);
    return true;
  }

  /**
   * Moves a ready main merge as far as it gets now: it waits its turn, or
   * takes the slot and queues what must still run before the push, integrating
   * a main another delivery moved before testing. Whether it may be pushed.
   */
  function land(id: string): "waiting" | "queued" | "publish" {
    const d = store.require("deliveries", id),
      s = store.require("sessions", d.sessionId);
    if (!goesOn(d, s) || turn(d)?.id !== d.id) return "waiting";
    if (d.landing)
      return deps.deliveries.queueTests(d, s) ? "queued" : "publish";
    const taken = take(d);
    const landed = missed(taken);
    if (landed) {
      deps.deliveries.reintegrateMain(d.id, landed.revision);
      return "queued";
    }
    return deps.deliveries.queueTests(taken, s) ? "queued" : "publish";
  }

  /** The session whose merge lands before this approved one, if any. */
  function landsAfter(d: Delivery | undefined) {
    if (d?.mode !== "merge_main" || d.leaseToken) return;
    const s = store.require("sessions", d.sessionId);
    if (!publishable(d, s) && !(overtaken(d) && goesOn(d, s))) return;
    const first = turn(d);
    if (!first || first.id === d.id) return;
    const { id, title } = store.require("sessions", first.sessionId);
    return { sessionId: id, title };
  }

  return { publishable, land, mayIntegrate, behind, catchUp, landsAfter };
}

export type Landing = ReturnType<typeof createLanding>;
