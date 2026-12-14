// The connections module: connections and their credentials, the resources on
// them and the projects that link to them, what's collected about each, and
// the reads and approved writes run on them. The runner executes its work.
// This file is its only entry: the host provides the ports (./ports.ts), and
// nothing outside reaches past what's exported here.
import type { Ports } from "./ports.ts";
import { OperationsData } from "./data.ts";
import { createProjectOperations } from "./project-operations.ts";
import { createOperationsReads } from "./reads.ts";
import { createPlatformOperations } from "./platforms.ts";
import { createOperationsBatches } from "./batches.ts";
import { createJobs } from "./jobs.ts";
import { createConnectionApprovals } from "./approvals.ts";
import { createConnectionAccess } from "./access.ts";

export type {
  Authority,
  Events,
  Ports,
  ProjectRef,
  Projects,
  Sessions,
  Sources,
  Storage,
} from "./ports.ts";
export { OperationsData, startOperationsRetention } from "./data.ts";
export { OperationsLogs } from "./logs.ts";
export { linkedProjects } from "./links.ts";
export { batchSent, summarize } from "./batches.ts";
export { logsQuerySchema, queueQuerySchema } from "./project-operations.ts";
export { batchProposalSchema, operationsProposalSchema } from "./batches.ts";
export { readRequestSchema } from "./reads.ts";
export { accessRequestSchema, accessScopeSchema } from "./access.ts";

export type Connections = ReturnType<typeof createConnections>;
/**
 * The module's services, on the host's ports and its collected-data file:
 * resources and their collection (`operations`), connections and platform
 * resources (`platforms`), reads, approved writes (`batches`) and their
 * place in the owner's inbox (`approvals`), the owner's access grants
 * (`access`), and the runner's `jobs`, which they hand out.
 */
export function createConnections(
  host: Ports,
  data: OperationsData = new OperationsData(),
) {
  // Every change the module announces may be work for the runner, so a claim
  // waiting for some looks again once the change has committed.
  let wake = () => {};
  const ports: Ports = {
    ...host,
    events: {
      event(...args) {
        host.events.event(...args);
        setTimeout(() => wake(), 0);
      },
    },
  };
  const operations = createProjectOperations(ports, data);
  const platforms = createPlatformOperations(ports, data, operations);
  operations.usePlatforms(platforms.reportResource);
  // Overview also says where the project is served and what's live there.
  const overview = operations.overview;
  operations.overview = (owner, projectId) => {
    const production = platforms.production(owner, projectId);
    return { ...overview(owner, projectId), ...(production && { production }) };
  };
  const access = createConnectionAccess(ports, data);
  const reads = createOperationsReads(ports, data, operations, access);
  // A disconnected connection's grants end when it's disconnected.
  const removeConnection = platforms.removeConnection;
  platforms.removeConnection = (owner, id) =>
    ports.storage.transaction(() => {
      const r = removeConnection(owner, id);
      access.forgetConnection(owner, id);
      return r;
    });
  const batches = createOperationsBatches(ports, data, operations, access);
  const jobs = createJobs(
    ports.storage,
    operations,
    platforms,
    reads,
    batches,
    access,
    ports.sources,
  );
  wake = jobs.wake;
  const approvals = createConnectionApprovals(ports.storage, batches, access);
  return { operations, platforms, reads, batches, approvals, access, jobs };
}
