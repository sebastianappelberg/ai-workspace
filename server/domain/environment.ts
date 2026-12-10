import { canonicalJson } from "../../contract/approvals.ts";
import type {
  Environment,
  Execution,
  Session,
  Tables,
} from "../../shared/types.ts";
import {
  afterFollow,
  definitionHash,
  followPolicy,
} from "../follow-machine.ts";
import type { FollowReport } from "../protocol.ts";
import { now, type Store } from "../store.ts";
import { openDelivery } from "./helpers.ts";
import type { CheckpointInput } from "./types.ts";

export interface EnvironmentHost {
  checkpoint(s: Session, input: CheckpointInput): Tables["checkpoints"];
  invalidate(s: Session): void;
}

export function createEnvironment(store: Store, host: EnvironmentHost) {
  /** Whether a safe point follows the default branch (server/follow-machine.ts). */
  function followFor(s: Session, point: "turn" | "wake", e?: Execution) {
    return followPolicy({
      point,
      execution: e,
      session: s,
      project: store.require("projects", s.projectId),
      delivery: openDelivery(store, s.id),
      environment: store.require("environments", s.id),
    });
  }

  /**
   * Records what following the default branch did: the session's upstream,
   * an adopted definition, and the update's checkpoints. Code that moved
   * invalidates reviewed deliveries, as an editable claim does.
   */
  function applyFollow(s: Session, report: FollowReport, executionId?: string) {
    return store.transaction(() => {
      const environment = store.require("environments", s.id);
      const { upstream, invalidate } = afterFollow(
        environment.upstream,
        report,
      );
      store.put("environments", {
        ...store.require("environments", s.id),
        upstream,
        ...(report.definition && {
          definitionBasis: report.definition.basis,
          localDefinition: undefined,
        }),
        ...(report.moved && { baseRevision: report.moved.to }),
      });
      for (const cp of report.checkpoints ?? [])
        host.checkpoint(s, { ...cp, ...(executionId && { executionId }) });
      if (invalidate) host.invalidate(s);
      store.event(
        "environment.updated",
        { id: s.id, upstream: upstream.status },
        s.projectId,
        s.id,
      );
    });
  }

  /**
   * The session tuned its own definition, unless it is the project's again,
   * with `also` changed beside it. A change open views show is announced to
   * the session in the same transaction, so a lost reply or a missing later
   * report can't leave them showing the old state.
   */
  function markDefinition(
    s: Session,
    definition: unknown,
    by: "owner" | "agent",
    also: Partial<Environment> = {},
  ) {
    store.transaction(() => {
      const p = store.require("projects", s.projectId);
      const environment = store.get("environments", s.id);
      if (!environment) return;
      const own = canonicalJson(definition) !== canonicalJson(p.definition);
      const next: Environment = {
        ...environment,
        ...also,
        ...(own
          ? { localDefinition: { by, at: now() } }
          : {
              localDefinition: undefined,
              definitionBasis: definitionHash(p.definition),
            }),
      };
      store.put("environments", next);
      // Only who owns it counts: the time it was last tuned shows nowhere.
      const shown = (e: Environment) =>
        canonicalJson({
          ...e,
          localDefinition: e.localDefinition?.by,
          updatedAt: undefined,
        });
      if (shown(next) !== shown(environment))
        store.event("environment.updated", { id: s.id }, s.projectId, s.id);
    });
  }

  return { followFor, applyFollow, markDefinition };
}

export type EnvironmentDomain = ReturnType<typeof createEnvironment>;
