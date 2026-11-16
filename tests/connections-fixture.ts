// The connections module on its ports alone: storage is a bare store, and
// projects and sessions are fakes, with one project, Garden.
import { Store } from "../server/store.ts";
import {
  createConnections,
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
    repositories: [{ id: "repo-1", remote: "https://github.com/acme/garden" }],
  };
  const known = new Map([[garden.id, garden]]);
  const started: { ownerId: string; projectId: string; prompt: string }[] = [];
  const ports: Ports = {
    storage: store,
    events: store,
    projects: {
      get: (ownerId, id) => (ownerId === owner ? known.get(id) : undefined),
      list: (ownerId) => (ownerId === owner ? [...known.values()] : []),
      archived: () =>
        new Set([...known.values()].filter((p) => p.archived).map((p) => p.id)),
      merged: () => [],
    },
    sessions: {
      start: (ownerId, input) => {
        started.push({ ownerId, ...input });
        return { id: `session-${started.length}` };
      },
      report: () => {},
      sessionOf: () => undefined,
    },
  };
  const connections = createConnections(ports);
  const claim = () =>
    connections.jobs.claim({ protocol: runnerProtocol, capacity: 4 });
  return { store, garden, known, started, connections, claim };
}
