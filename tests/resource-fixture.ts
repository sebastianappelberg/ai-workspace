// Resources made directly in a store, with the connection and project link
// that the application would have made for them.
import { entity, type Store } from "../server/store.ts";
import {
  appConnection,
  linkResource,
  siteConnection,
} from "../server/connections/links.ts";
import type { ProjectLink } from "../contract/connections.ts";
import type { Resource } from "../contract/operations.ts";

type Made = Omit<
  Resource,
  "id" | "createdAt" | "updatedAt" | "connectionId" | "type"
> &
  Partial<Pick<Resource, "id" | "connectionId" | "type">> & {
    projectId: string;
    origin?: ProjectLink["origin"];
    /** An app's: the key its project's connection holds. */
    publicKey?: string;
    keyId?: string;
  };
export function putResource(store: Store, made: Made): Resource {
  const { projectId, origin = "owner", publicKey, keyId, ...r } = made;
  let connectionId = r.connectionId;
  if (!connectionId && r.adapter === "site")
    connectionId = siteConnection(store, r.ownerId).id;
  if (!connectionId && r.adapter === "ops-app") {
    const key = appConnection(store, r.ownerId, projectId, r.name);
    store.put("connections", {
      ...key,
      ...(publicKey && { publicKey, keyId }),
    });
    connectionId = key.id;
  }
  if (!connectionId) throw new Error(`Name the ${r.adapter} connection`);
  const resource = store.put("resources", {
    ...entity(r.id),
    ...r,
    connectionId,
    type: r.type ?? (r.adapter === "ops-app" ? "app" : r.adapter),
  });
  linkResource(store, resource, projectId, origin);
  return resource;
}
