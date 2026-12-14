// The connections module on its ports alone: storage is a bare store, and
// projects and sessions are fakes, with one project, Garden.
import { Store } from "../server/store.ts";
import {
  createConnections,
  OperationsData,
  type Ports,
  type ProjectRef,
} from "../server/connections/index.ts";
import { runnerProtocol } from "../contract/runner-protocol.ts";

export const owner = "owner-1";
export function setup() {
  const store = new Store();
  const garden: ProjectRef = {
    id: "garden",
    name: "Garden",
    workspace: false,
    archived: false,
    sources: [{ id: "repo-1", remote: "https://github.com/acme/garden" }],
  };
  const known = new Map([[garden.id, garden]]);
  const started: { ownerId: string; projectId: string; prompt: string }[] = [];
  /** What was reported back to the work that proposed it. */
  const reported: { ownerId: string; origin: unknown; outcome: unknown }[] = [];
  /** The host's automations, as the authority port answers for them. */
  const automations = new Map<
    string,
    {
      id: string;
      name: string;
      projectId: string;
      enabled: boolean;
      grant: string;
    }
  >();
  /** The sources' credential the host holds, if any. */
  const source: { token?: string } = {};
  const ports: Ports = {
    storage: store,
    events: store,
    projects: {
      get: (ownerId, id) => (ownerId === owner ? known.get(id) : undefined),
      list: (ownerId) => (ownerId === owner ? [...known.values()] : []),
      archived: () =>
        new Set([...known.values()].filter((p) => p.archived).map((p) => p.id)),
      merged: () => [],
      owners: () => [owner],
    },
    sources: { credential: async () => source.token },
    sessions: {
      start: (ownerId, input) => {
        started.push({ ownerId, ...input });
        return { id: `session-${started.length}` };
      },
      report: (ownerId, request, outcome) =>
        void reported.push({ ownerId, origin: request.origin, outcome }),
      sessionOf: () => undefined,
    },
    authority: {
      automations: () =>
        [...automations.values()].map(({ id, name, projectId }) => ({
          id,
          name,
          projectId,
        })),
      mayWrite(_ownerId, principal) {
        if (!principal.automationId) return true;
        const a = automations.get(principal.automationId);
        if (!a) return "The automation was deleted";
        if (!a.enabled) return "The automation is turned off";
        return a.grant === "read" ? "This automation may only read" : true;
      },
    },
  };
  const data = new OperationsData();
  const connections = createConnections(ports, data);
  const claim = () =>
    connections.jobs.claim({ protocol: runnerProtocol, capacity: 4 });
  return {
    store,
    data,
    garden,
    known,
    started,
    reported,
    automations,
    connections,
    claim,
    source,
  };
}
