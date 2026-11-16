// The application hosting the connections module: its store keeps the
// module's records and events, and it answers what the module asks about
// projects and sessions (server/connections/ports.ts).
import type { Domain } from "./domain.ts";
import type { Store } from "./store.ts";
import type { Ports, ProjectRef } from "./connections/index.ts";
import {
  workspaceVia,
  type Model,
  type Origin,
  type Project,
} from "../shared/types.ts";
import { may } from "./authority.ts";

const ref = (p: Project): ProjectRef => ({
  id: p.id,
  name: p.name,
  workspace: !!p.scope,
  archived: !!p.archivedAt,
  repositories: p.repositories.map((r) => ({ id: r.id, remote: r.remote })),
});

export function connectionsHost(store: Store, domain: Domain): Ports {
  return {
    storage: store,
    events: store,
    projects: {
      get(ownerId, projectId) {
        const p = store.get("projects", projectId);
        return p && p.ownerId === ownerId ? ref(p) : undefined;
      },
      list: (ownerId) =>
        store.list("projects", { ownerId, limit: 500 }).map(ref),
      archived: () =>
        new Set(
          store
            .list("projects", { archived: true, limit: 500 })
            .map((p) => p.id),
        ),
      merged: (projectId) =>
        store.list("deliveries", { projectId, limit: 500 }).flatMap((d) =>
          d.status === "merged" && d.squash?.revision
            ? [
                {
                  revision: d.squash.revision,
                  deliveryId: d.id,
                  sessionId: d.sessionId,
                },
              ]
            : [],
        ),
    },
    sessions: {
      start: (ownerId, { model, origin, ...input }) =>
        domain.createSession(ownerId, {
          ...input,
          mode: "build",
          intent: "edit",
          ...(model !== undefined && { model: model as Model }),
          ...(origin && { origin: origin as Origin }),
        }),
      report(ownerId, { origin, requestedAt }, outcome) {
        const via = workspaceVia(origin as Origin);
        if (via)
          domain.reportToWorkspace(
            ownerId,
            { sessionId: via.sessionId, requestedAt },
            outcome,
          );
      },
      sessionOf: (origin) => workspaceVia(origin as Origin)?.sessionId,
    },
    authority: {
      automations: (ownerId) =>
        store
          .list("automations", { ownerId, limit: 500 })
          .map((a) => ({ id: a.id, name: a.name, projectId: a.projectId })),
      mayWrite(ownerId, principal) {
        if (!principal.automationId) return true;
        const a = store.get("automations", principal.automationId);
        if (!a || a.ownerId !== ownerId) return "The automation was deleted";
        if (!a.enabled) return "The automation is turned off";
        // Held to its grant as it is now, as a run in progress is.
        return may(
          undefined,
          {
            kind: "automation",
            automationId: a.id,
            runId: "",
            grant: a.grant,
            depth: 0,
          },
          "connection_write",
        );
      },
    },
  };
}
