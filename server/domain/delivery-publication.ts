import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { appendFollowUps } from "../../shared/review.ts";
import type { CiReport, Delivery, Session } from "../../shared/types.ts";
import { pendingCi } from "../ci.ts";
import {
  descriptionOnly,
  publicationRefusal,
  workerStatuses,
} from "../delivery-machine.ts";
import {
  grantLease,
  leaseHeld,
  releasedLease,
  renewLease,
  requireLease,
} from "../leases.ts";
import type { Operations } from "../operations.ts";
import type { DeliveryTarget } from "../protocol.ts";
import { now, type Store } from "../store.ts";
import type { Deliveries } from "./deliveries.ts";
import {
  lastMerge,
  publicDelivery,
  putDelivery,
  summaryMerged,
  turnOf,
} from "./helpers.ts";
import type { Landing } from "./landing.ts";
import type { Sessions } from "./sessions.ts";
import type { DeliveryUpdateInput } from "./types.ts";

export interface DeliveryPublicationDeps {
  sessions: Pick<Sessions, "openSubSessions" | "held">;
  deliveries: Pick<Deliveries, "authorized" | "reintegrateMain" | "queueTests">;
  landing: Pick<Landing, "publishable" | "land">;
  operations: Pick<Operations, "open">;
}

export interface DeliveryPublicationHost {
  recover(): void;
}

export function createDeliveryPublication(
  store: Store,
  deps: DeliveryPublicationDeps,
  host: DeliveryPublicationHost,
) {
  /** Deliveries the worker publishes, observes or describes. */
  function deliveryTargets(ownerLogin?: string): DeliveryTarget[] {
    const targets = new Map<string, Delivery>();
    for (const d of [
      ...store.all("deliveries", { status: [...workerStatuses] }),
      ...store.all("deliveries", { flag: "descriptionUpdateRequested" }),
      ...store.all("deliveries", { flag: "ciWatching" }),
    ])
      targets.set(d.id, d);
    return [...targets.values()].map((d) => deliveryTarget(d, ownerLogin));
  }

  function deliveryTarget(d: Delivery, ownerLogin?: string): DeliveryTarget {
    const s = store.require("sessions", d.sessionId);
    return {
      delivery: d,
      session: s,
      project: store.require("projects", d.projectId),
      environment: store.require("environments", d.sessionId),
      ownerLogin,
      ...(d.mode === "merge_main" && { commit: squashMessage(s, d) }),
    };
  }

  /**
   * A main merge lands as one commit: its subject is the latest commit
   * subject the session's agent chose for its own work, and its body the
   * running summary of everything the session changed. A summary the session's
   * last merge already published says nothing about this one, so the review's
   * summary stands in when no newer one was written.
   */
  function squashMessage(s: Session, d: Delivery) {
    const subject =
      store
        .list("executions", { sessionId: s.id, newest: true, limit: 500 })
        .filter((e) => e.kind === "turn" && e.status === "succeeded")
        .map((e) => turnOf(e).commitMessage)
        .find(Boolean) ?? s.title;
    const latest = store.latestArtifact(s.id, "summary");
    const summary =
      latest && !summaryMerged(latest, lastMerge(store, s.id))
        ? latest.content
        : undefined;
    return {
      subject: subject.replace(/\s+/g, " ").trim().slice(0, 100),
      body: appendFollowUps(
        redact(summary || d.summary || ""),
        { notes: d.notes?.map(redact) },
        20_000,
      ),
    };
  }

  /**
   * A reading of GitHub Actions on the commit a main merge pushed. It is
   * recorded for the owner and the session's next turn; it never starts a
   * turn or changes the merge.
   */
  function recordCi(id: string, report: CiReport) {
    return store.transaction(() => {
      const d = store.require("deliveries", id);
      ensure(
        d.mode === "merge_main" &&
          d.status === "merged" &&
          d.ciWatching &&
          d.ci?.revision === report.revision &&
          d.ci.startedAt === report.startedAt,
        "Delivery is no longer following CI",
        409,
      );
      const value = store.put("deliveries", {
        ...d,
        ci: report,
        ciWatching: report.status === "pending",
      });
      const shown = (c?: CiReport) =>
        JSON.stringify([c?.status, c?.runs, c?.failures, c?.error]);
      if (shown(d.ci) !== shown(report))
        store.event(
          "delivery.updated",
          publicDelivery(value),
          d.projectId,
          d.sessionId,
        );
      return { ok: true as const };
    });
  }

  /** The worker takes the session's writer to publish a reviewed delivery. */
  function claimDelivery(id: string, ownerLogin?: string) {
    let refused = "";
    const target = store.transaction(() => {
      host.recover();
      const d = store.require("deliveries", id),
        s = store.require("sessions", d.sessionId);
      ensure(
        deps.landing.publishable(d, s) &&
          !d.leaseToken &&
          !s.writer &&
          !s.activeExecutionId &&
          !deps.operations.open(s.id),
        "Delivery is not ready",
        409,
      );
      // Refused after the transaction, which keeps what this queued.
      const next =
        d.mode === "merge_main"
          ? deps.landing.land(d.id)
          : deps.deliveries.queueTests(d, s)
            ? "queued"
            : "publish";
      if (next === "waiting") refused = "Another merge lands first";
      else if (next === "queued")
        refused =
          store.require("deliveries", d.id).status === "integrating"
            ? "Main moved; the merge integrates it before publication"
            : "The pre-merge tests run before publication";
      if (refused) return;
      const lease = grantLease();
      const claimed = store.put("deliveries", {
        ...store.require("deliveries", d.id),
        ...lease,
      });
      store.put("sessions", { ...s, writer: "delivery" });
      store.event("delivery.publishing", { id: d.id }, s.projectId, s.id);
      return { ...deliveryTarget(claimed, ownerLogin), ...lease };
    });
    ensure(target, refused, 409);
    return target;
  }

  /** Publication renews its lease while it pushes and calls GitHub. */
  function renewDelivery(id: string, token: string) {
    return store.transaction(() => {
      const d = store.require("deliveries", id),
        s = store.require("sessions", d.sessionId);
      requireLease(d, token, "Delivery");
      ensure(
        d.status === "ready" && s.writer === "delivery",
        "Delivery no longer holds the session writer",
        409,
      );
      store.put("deliveries", { ...d, ...renewLease() });
      return { ok: true as const };
    });
  }

  /** The squash commit, recorded before the push so a lost response is recognized. */
  function recordSquash(
    id: string,
    token: string,
    squash: NonNullable<Delivery["squash"]>,
  ) {
    return store.transaction(() => {
      const d = store.require("deliveries", id);
      requireLease(d, token, "Delivery");
      ensure(
        d.mode === "merge_main" &&
          d.status === "ready" &&
          squash.reviewedRevision === d.reviewedRevision &&
          squash.mainRevision === d.mainRevision,
        "Main delivery revision is no longer approved",
        409,
      );
      store.put("deliveries", { ...d, squash });
      return { ok: true as const };
    });
  }

  /** What the worker reports from publishing or observing a delivery. */
  function updateDelivery(id: string, b: DeliveryUpdateInput): Delivery {
    return store.transaction(() => {
      const d = store.require("deliveries", id),
        s = store.require("sessions", d.sessionId);
      ensure(b.status || descriptionOnly(b), "Delivery status is required");
      const holds = leaseHeld(d, b.leaseToken);
      const refusal = publicationRefusal(d, b, holds);
      ensure(!refusal, refusal!, 409);
      // Publication results also need the session as the claim left it.
      if (
        (d.mode === "merge_main" &&
          (b.status === "merged" || b.status === "integrating")) ||
        (b.prUrl && !d.prUrl)
      )
        ensure(
          deps.deliveries.authorized(d, s) &&
            s.writer === "delivery" &&
            !s.activeExecutionId &&
            !s.readOnly,
          "Delivery revision is no longer approved",
          409,
        );
      const { leaseToken: _, ...fields } = b;
      if (b.status === "integrating") {
        store.put("deliveries", { ...d, ...releasedLease });
        return deps.deliveries.reintegrateMain(d.id, b.mainRevision);
      }
      const value = putDelivery(
        store,
        b.status
          ? {
              ...d,
              ...fields,
              ...releasedLease,
              ...(b.status === "merged" &&
                d.status !== "merged" && {
                  mergedAt: now(),
                  landing: undefined,
                }),
              // Follow GitHub Actions on the commit the merge pushed.
              ...(b.status === "merged" &&
                d.status !== "merged" &&
                d.mode === "merge_main" &&
                b.revision && {
                  ci: pendingCi(b.revision, now()),
                  ciWatching: true,
                }),
            }
          : {
              ...d,
              descriptionUpdateRequested: false,
              descriptionError: b.descriptionError,
            },
      );
      if (b.status) {
        if (s.writer === "delivery")
          store.put("sessions", {
            ...s,
            writer: null,
            ...(d.mode === "merge_main" && b.status === "merged"
              ? { status: "idle" as const }
              : {}),
          });
        // The session continues from the merged commit: its changes are on main.
        if (d.mode === "merge_main" && b.status === "merged" && d.squash)
          store.put("environments", {
            ...store.require("environments", s.id),
            revision: d.squash.revision,
            baseRevision: d.squash.revision,
          });
        if (
          b.status === "merged" &&
          d.status !== "merged" &&
          store.require("projects", s.projectId).archiveOnMerge !== false
        ) {
          // A PR may merge while a turn or manual writer is active; that work
          // stays intact. The session is done unless its sub-sessions are
          // still open or the owner has already asked for more.
          const current = store.require("sessions", s.id);
          const continues =
            deps.sessions.openSubSessions(current).length > 0 ||
            store.list("executions", {
              sessionId: s.id,
              status: "queued",
              limit: 1,
            }).length > 0;
          if (!current.archivedAt && !continues) {
            store.put("sessions", {
              ...deps.sessions.held(current),
              archivedAt: now(),
            });
            store.event("session.archived", { id: s.id }, s.projectId, s.id);
          }
        }
      }
      store.event("delivery.updated", value, s.projectId, s.id);
      return value;
    });
  }

  return {
    deliveryTargets,
    recordCi,
    claimDelivery,
    renewDelivery,
    recordSquash,
    updateDelivery,
  };
}

export type DeliveryPublication = ReturnType<typeof createDeliveryPublication>;
