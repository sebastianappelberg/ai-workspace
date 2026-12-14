// The connections module's ports: everything it needs from whoever hosts it.
// Hosted in the application, the application's store is its storage and event
// stream, and the application answers for projects and sessions. Extracted, each
// port gets its own implementation and nothing inside the module changes.
//
// Who is calling (the principal) is the authenticated owner's id, which the
// host passes as the first argument of every owner call; an agent's calls also
// name its work, as the host's opaque origin (`proposedBy`) or its session
// (`requestedBy`).
import { randomUUID } from "node:crypto";
import { ensure } from "../../contract/errors.ts";
import type { ConnectionTables } from "../../contract/connections.ts";
import type { Entity, HostOrigin } from "../../contract/records.ts";
import type { AccessPrincipal } from "../../contract/access.ts";

type Kind = keyof ConnectionTables;
export interface StorageFilter {
  ownerId?: string;
  projectId?: string;
  /** One status, or any of several. */
  status?: string | string[];
  /** Most recently created first. */
  newest?: boolean;
}
/** The module's own records, kept by the host. */
export interface Storage {
  get<K extends Kind>(kind: K, id: string): ConnectionTables[K] | undefined;
  /** Every matching record, for the module's own sweeps. */
  all<K extends Kind>(kind: K, filter?: StorageFilter): ConnectionTables[K][];
  /** A page of matching records, at most 500. */
  list<K extends Kind>(
    kind: K,
    filter?: StorageFilter & { limit?: number; offset?: number },
  ): ConnectionTables[K][];
  put<K extends Kind>(kind: K, value: ConnectionTables[K]): ConnectionTables[K];
  remove(kind: Kind, id: string): void;
  /** Runs `fn` atomically; nested calls join the outer one. */
  transaction<T>(fn: () => T): T;
  /** Runs `fn` once per key in `scope`, and returns its first result again. */
  dedupe<T>(scope: string, key: string, fn: () => T): T;
}
/** Change notifications, which readers follow and then read what changed. */
export interface Events {
  event(type: string, data: unknown, projectId?: string): void;
}
/** What the module needs to know about a project; it stores only the id. */
export interface ProjectRef {
  id: string;
  name: string;
  /** The Workspace project, which has no production to operate. */
  workspace: boolean;
  archived: boolean;
  sources: { id: string; remote?: string }[];
}
export interface Projects {
  /** The owner's project, or nothing if there's no such project of theirs. */
  get(ownerId: string, projectId: string): ProjectRef | undefined;
  /** The owner's projects. */
  list(ownerId: string): ProjectRef[];
  /** Ids of archived projects, whose resources aren't collected. */
  archived(): Set<string>;
  /** Owners with a project that isn't archived. */
  owners(): string[];
  /** Commits the workbench merged to a project's main, and which delivery did. */
  merged(
    projectId: string,
  ): { revision: string; deliveryId: string; sessionId: string }[];
}
/** Agent sessions, which the module starts and reports back to. */
export interface Sessions {
  /**
   * Starts a Build session that edits the project, once per `requestId`;
   * throws a DomainError if the project refuses it.
   */
  start(
    ownerId: string,
    input: {
      projectId: string;
      sourceId?: string;
      prompt: string;
      model?: unknown;
      requestId: string;
      attachments: { name: string; mime: string; content: string }[];
      origin?: HostOrigin;
    },
  ): { id: string };
  /**
   * Tells the work that proposed something its outcome, where that work
   * hears back (a Workspace session does); asked for at `requestedAt`.
   */
  report(
    ownerId: string,
    to: { origin: HostOrigin; requestedAt?: string },
    outcome: string,
  ): void;
  /** The session an origin's work runs in, to link to it. */
  sessionOf(origin: HostOrigin): string | undefined;
}
/**
 * What the host's authority says about work that access grants name: its
 * automations, and whether work for a principal may have a write approved
 * with no passkey now. The module never reads automations itself.
 */
export interface Authority {
  /** The owner's automations, for naming them in a grant. */
  automations(
    ownerId: string,
  ): { id: string; name: string; projectId: string }[];
  /**
   * `true`, or why not: an automation must still be enabled with a grant of
   * at least build, so turning it off or lowering it stops its writes at once.
   */
  mayWrite(ownerId: string, principal: AccessPrincipal): true | string;
}
/**
 * The credential of the owner's projects' sources, which the host holds:
 * what an integration that signs in with it uses, one job at a time.
 */
export interface Sources {
  /** The credential now, or nothing when there's none to give; never throws. */
  credential(ownerId: string): Promise<string | undefined>;
}
export interface Ports {
  storage: Storage;
  events: Events;
  projects: Projects;
  sessions: Sessions;
  authority: Authority;
  sources: Sources;
}

export const now = () => new Date().toISOString();
/** A new record's identity. */
export const entity = (id: string = randomUUID()): Entity => ({
  id,
  createdAt: now(),
  updatedAt: now(),
});
/** The owner's project, or a 404. */
export function projectOf(
  projects: Projects,
  owner: string,
  projectId: string,
): ProjectRef {
  const p = projects.get(owner, projectId);
  ensure(p, "Project not found", 404);
  return p;
}
