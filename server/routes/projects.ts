import { projectCreateSchema } from "../actions.ts";
import { repositoryRetrySchema } from "../protocol.ts";
import { projectPatch } from "../validation.ts";
import { owner, page, type App, type AppDeps } from "./context.ts";

export function registerProjectRoutes(app: App, deps: AppDeps) {
  const { store, domain, actions } = deps;

  app.get("/api/projects", (c) =>
    c.json(
      store.list("projects", {
        ownerId: owner(c),
        limit: page(c).limit,
        offset: page(c).offset,
      }),
    ),
  );
  app.get("/api/projects/archived", (c) =>
    c.json(
      store.list("projects", { ownerId: owner(c), archived: true, ...page(c) }),
    ),
  );
  app.post("/api/projects/:id/archive", (c) =>
    c.json(domain.archiveProject(c.req.param("id"), owner(c), true)),
  );
  app.delete("/api/projects/:id/archive", (c) =>
    c.json(domain.archiveProject(c.req.param("id"), owner(c), false)),
  );
  app.post("/api/projects", async (c) => {
    const b = projectCreateSchema.parse(await c.req.json());
    const p = actions.createProject(owner(c), b);
    return c.json(p, p.repositoryCreation ? 202 : 201);
  });
  app.get("/api/projects/:id/repository-creation", (c) =>
    c.json(domain.project(c.req.param("id"), owner(c))),
  );
  app.post("/api/projects/:id/repository-creation/retry", async (c) =>
    c.json(
      actions.retryRepository(
        owner(c),
        c.req.param("id"),
        repositoryRetrySchema.parse(await c.req.json()),
      ),
      202,
    ),
  );
  app.post("/api/projects/:id/repository-creation/cancel", (c) =>
    c.json(actions.cancelRepository(owner(c), c.req.param("id"))),
  );
  app.patch("/api/projects/:id", async (c) =>
    c.json(
      actions.updateProject(
        owner(c),
        c.req.param("id"),
        projectPatch.parse(await c.req.json()),
      ),
    ),
  );
  app.post("/api/projects/:id/retune", (c) =>
    c.json(actions.retuneProject(owner(c), c.req.param("id"))),
  );
  app.get("/api/projects/:id/documents/:document/revisions", (c) => {
    domain.project(c.req.param("id"), owner(c));
    return c.json(
      store.list("documentRevisions", {
        projectId: c.req.param("id"),
        documentId: c.req.param("document"),
        ...page(c),
      }),
    );
  });
  app.get("/api/projects/:id/diagnostics", (c) =>
    c.json(domain.diagnostics(c.req.param("id"), owner(c))),
  );
}
