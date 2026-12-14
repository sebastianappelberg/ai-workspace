// Which projects use which resources. A resource is collected once; its
// project links decide where it's shown, who hears about it, and whether it's
// collected at all.
import { entity, type Events, type Projects, type Storage } from "./ports.ts";
import {
  linkId,
  type Connection,
  type ProjectLink,
} from "../../contract/connections.ts";
import type { Resource } from "../../contract/operations.ts";
import {
  describe,
  integrationName,
  appIntegration,
  checkIntegration,
} from "../../integrations/index.ts";

/** The projects a resource is linked to, oldest link first. */
export function linkedProjects(
  storage: Pick<Storage, "all">,
  resourceId: string,
): string[] {
  return storage
    .all("projectLinks")
    .filter((l) => l.resourceId === resourceId && !l.dismissed)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((l) => l.projectId);
}
/** A project's links that are in use, not the ones the owner removed. */
export const projectLinks = (storage: Storage, projectId: string) =>
  storage.all("projectLinks", { projectId }).filter((l) => !l.dismissed);
/** The resources a project uses, with how each came to it. */
export function projectResources(
  storage: Storage,
  projectId: string,
): { resource: Resource; link: ProjectLink }[] {
  return projectLinks(storage, projectId).flatMap((link) => {
    const resource = storage.get("resources", link.resourceId);
    return resource ? [{ resource, link }] : [];
  });
}
/** Links a resource to a project, or confirms it's linked. */
export function linkResource(
  storage: Storage,
  r: Pick<Resource, "id" | "ownerId">,
  projectId: string,
  origin: ProjectLink["origin"],
): ProjectLink {
  const id = linkId(projectId, r.id);
  const known = storage.get("projectLinks", id);
  if (known && !known.dismissed) return known;
  return storage.put("projectLinks", {
    ...entity(id),
    ownerId: r.ownerId,
    projectId,
    resourceId: r.id,
    origin,
  });
}
/** Tells each project using a resource that it changed. */
export function resourceChanged(
  storage: Storage,
  events: Events,
  r: Pick<Resource, "id" | "status">,
) {
  const projects = linkedProjects(storage, r.id);
  for (const projectId of projects)
    events.event(
      "operations.updated",
      { id: r.id, status: r.status },
      projectId,
    );
  if (!projects.length)
    events.event("operations.updated", { id: r.id, status: r.status });
}
/** The key an app's requests are signed with: its connection's. */
export function keyNameOf(
  storage: Storage,
  r: Pick<Resource, "connectionId">,
): string | undefined {
  return storage.get("connections", r.connectionId)?.keyName;
}
/**
 * The credential a connection's jobs run with, as access grants bind it:
 * none for site checks; `source:{id}` for the sources' credential, which
 * comes with each job; otherwise its vault entry, an app's key or a token.
 * No vault entry's name has a colon, so they never meet.
 */
export function credentialOf(
  c: Pick<Connection, "adapter" | "id" | "keyName">,
) {
  const type = describe(c.adapter)?.auth.type;
  if (type === "none") return "";
  if (type === "source") return `source:${c.id}`;
  return c.keyName ?? c.id;
}
/** The credential a resource's jobs run with: its connection's. */
export function credentialFor(
  storage: Storage,
  r: Pick<Resource, "connectionId">,
): string {
  const c = storage.get("connections", r.connectionId);
  return c ? credentialOf(c) : "";
}
/**
 * An owner's connection to an integration that signs in with the sources'
 * credential: there's nothing to set up, so it's made when first needed.
 */
export function sourceConnection(
  storage: Storage,
  ownerId: string,
  integration: string,
): Connection {
  const id = `${integration}:${ownerId}`;
  return (
    storage.get("connections", id) ??
    storage.put("connections", {
      ...entity(id),
      ownerId,
      adapter: integration,
      name: integrationName(integration),
      status: "connected",
      accounts: [],
      proven: [],
      missing: [],
      credentialVersion: 0,
      // What its credential reaches is listed straight away.
      discoverRequestedAt: new Date().toISOString(),
    })
  );
}
/** The owner's one connection for site checks, which needs no credential. */
export function siteConnection(storage: Storage, ownerId: string): Connection {
  const id = `${checkIntegration}:${ownerId}`;
  return (
    storage.get("connections", id) ??
    storage.put("connections", {
      ...entity(id),
      ownerId,
      adapter: checkIntegration,
      name: integrationName(checkIntegration),
      status: "connected",
      accounts: [],
      proven: [],
      missing: [],
      credentialVersion: 0,
    })
  );
}
/**
 * A project's app connection: the key the runner signs with, named for the
 * project so every app it makes operable, now or again later, trusts the same
 * key.
 */
export function appConnection(
  storage: Storage,
  ownerId: string,
  projectId: string,
  name: string,
): Connection {
  const id = `${appIntegration}:${projectId}`;
  return (
    storage.get("connections", id) ??
    storage.put("connections", {
      ...entity(id),
      ownerId,
      adapter: appIntegration,
      name,
      status: "connected",
      accounts: [],
      proven: [],
      missing: [],
      credentialVersion: 0,
      keyName: projectId,
    })
  );
}
/**
 * Resources some project still uses: linked, not removed, and in a project
 * that isn't archived. Only these are collected.
 */
export function resourcesInUse(
  storage: Storage,
  projects: Projects,
): Set<string> {
  const archived = projects.archived();
  return new Set(
    storage
      .all("projectLinks")
      .filter((l) => !l.dismissed && !archived.has(l.projectId))
      .map((l) => l.resourceId),
  );
}
