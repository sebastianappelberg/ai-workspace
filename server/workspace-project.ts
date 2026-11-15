// The owner's built-in Workspace project, shared by the domain and migrations.
import { entity, now, type Store } from "./store.ts";
import type { Project } from "../shared/types.ts";
import { workspaceDefinition } from "../shared/types.ts";

/**
 * The owner's built-in Workspace project, created on first use. Its sessions
 * have no repository or preview and act on the other projects.
 */
export function ensureWorkspace(store: Store, owner: string): Project {
  const existing = store
    .list("projects", { ownerId: owner, limit: 500 })
    .find((p) => p.scope === "workspace");
  if (existing) return existing;
  return store.transaction(() => {
    const p = store.put("projects", {
      ...entity(),
      ownerId: owner,
      name: "Workspace",
      scope: "workspace",
      instructions: "",
      documents: [],
      repositories: [],
      definition: workspaceDefinition(),
      lastInteractionAt: now(),
    });
    store.event("project.created", p, p.id);
    return p;
  });
}
