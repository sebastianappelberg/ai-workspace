import { z } from "zod";
import { sessionPatch } from "../actions.ts";
import { ensure } from "../domain.ts";
import { idSchema, modelSchema } from "../../shared/types.ts";
import { owner, page, session, type App, type AppDeps } from "./context.ts";

export function registerSessionRoutes(app: App, deps: AppDeps) {
  const { store, domain, actions } = deps;

  app.get("/api/projects/:id/sessions", (c) => {
    domain.project(c.req.param("id"), owner(c));
    // Without `archived`, both archived and active sessions are listed.
    const archived = z
      .enum(["true", "false"])
      .optional()
      .parse(c.req.query("archived"));
    return c.json(
      store.list("sessions", {
        projectId: c.req.param("id"),
        ownerId: owner(c),
        ...(archived && { archived: archived === "true" }),
        ...page(c),
      }),
    );
  });
  app.get("/api/sessions/archived", (c) =>
    c.json(
      store.list("sessions", {
        ownerId: owner(c),
        archived: true,
        projectArchived: false,
        ...page(c),
      }),
    ),
  );
  app.post("/api/sessions", async (c) => {
    const b = z
      .object({
        projectId: idSchema,
        sourceId: idSchema.optional(),
        prompt: z.string().trim().min(1).max(100_000),
        model: modelSchema.optional(),
        reviewModel: modelSchema.optional(),
        readOnly: z.boolean().optional(),
        mode: z.enum(["plan", "build"]).optional(),
        requestId: z.string().min(1).max(100),
      })
      .parse(await c.req.json());
    return c.json(domain.createSession(owner(c), { ...b, typed: true }), 201);
  });
  app.get("/api/sessions/:id", (c) =>
    c.json(domain.view(c.req.param("id"), owner(c))),
  );
  app.get("/api/sessions/:id/live", (c) => {
    const { execution, from, generation } = z
      .object({
        execution: z.string().min(1).max(100),
        from: z.coerce.number().int().min(0).default(0),
        generation: z.coerce.number().int().min(0).optional(),
      })
      .parse(c.req.query());
    return c.json(
      domain.live(c.req.param("id"), owner(c), execution, from, generation),
    );
  });
  // Entries arrive in order; `after` is the number of entries the reader already holds.
  app.get("/api/sessions/:id/executions/:execution/activity", (c) => {
    const s = domain.session(c.req.param("id"), owner(c));
    const e = store.get("executions", c.req.param("execution"));
    ensure(e && e.sessionId === s.id, "Execution not found", 404);
    return c.json(
      store.list("activity", {
        sessionId: s.id,
        executionId: e.id,
        offset: Math.max(0, Number(c.req.query("after")) || 0),
        limit: 500,
      }),
    );
  });
  app.patch("/api/sessions/:id", async (c) =>
    c.json(
      actions.updateSession(
        owner(c),
        c.req.param("id"),
        sessionPatch.parse(await c.req.json()),
      ),
    ),
  );
  app.get("/api/sessions/:id/messages", (c) => {
    const s = session(deps, c);
    return c.json(store.list("messages", { sessionId: s.id, ...page(c) }));
  });
  app.post("/api/sessions/:id/messages", async (c) => {
    const s = session(deps, c),
      b = z
        .object({
          content: z.string().trim().min(1).max(100_000),
          attachments: z.array(idSchema).max(10).default([]),
          requestId: z.string().min(1).max(100),
          intent: z
            .enum([
              "discuss",
              "edit",
              "review",
              "review_fix",
              "deliver",
              "merge",
            ])
            .optional(),
          mode: z.enum(["plan", "build"]).optional(),
          restore: z.boolean().optional(),
        })
        .parse(await c.req.json());
    return c.json(domain.message(s.id, owner(c), { ...b, typed: true }), 201);
  });
  app.post("/api/sessions/:id/archive", (c) =>
    c.json(domain.archive(c.req.param("id"), owner(c), true)),
  );
  app.delete("/api/sessions/:id/archive", (c) =>
    c.json(domain.archive(c.req.param("id"), owner(c), false)),
  );
  app.post("/api/sessions/:id/interrupt", (c) =>
    c.json(domain.interrupt(c.req.param("id"), owner(c))),
  );
  app.post("/api/sessions/:id/resume", (c) =>
    c.json(domain.resume(c.req.param("id"), owner(c))),
  );
  app.get("/api/sessions/:id/diagnostics", (c) => {
    const s = session(deps, c);
    const d = domain.diagnostics(s.projectId, owner(c));
    return c.json({
      ...d,
      sessions: d.sessions.filter((x) => x.id === s.id),
      environments: d.environments.filter((x) => x.id === s.id),
      executions: d.executions.filter((x) => x.sessionId === s.id),
      evidence: d.evidence.filter((x) => x.sessionId === s.id),
    });
  });
}
