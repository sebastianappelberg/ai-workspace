import { z } from "zod";
import { DomainError, ensure, redact } from "../domain.ts";
import { definitionSchema } from "../validation.ts";
import type { Session } from "../../shared/types.ts";
import { owner, session, type App, type AppDeps } from "./context.ts";

export function registerEnvironmentRoutes(app: App, deps: AppDeps) {
  const { store, domain, actions } = deps;
  const { env, call, event } = actions;
  const ensureEditableSession = (s: Session) =>
    ensure(
      !s.orchestrate,
      "Orchestration sessions have no runtime or editable files; use a sub-session",
      409,
    );

  app.patch("/api/sessions/:id/environment", async (c) => {
    const s = session(deps, c);
    ensureEditableSession(s);
    ensure(
      !s.activeExecutionId && s.writer !== "delivery" && s.writer !== "handoff",
      "Stop active work before changing environment configuration",
      409,
    );
    domain.ensureNotProving(s);
    const b = z
      .object({
        definition: definitionSchema,
        saveProject: z.boolean().optional(),
        // Saves to the project without a passing validation, flagged.
        flag: z
          .object({ reason: z.string().trim().max(1000).optional() })
          .optional(),
      })
      .parse(await c.req.json());
    domain.project(s.projectId, owner(c));
    const currentBefore = session(deps, c);
    ensureEditableSession(currentBefore);
    ensure(
      !currentBefore.activeExecutionId &&
        currentBefore.writer !== "delivery" &&
        currentBefore.writer !== "handoff",
      "Stop active work before changing environment configuration",
      409,
    );
    domain.ensureNotProving(currentBefore);
    domain.project(currentBefore.projectId, owner(c));
    const release = domain.operations.beginConfigure(currentBefore.id);
    try {
      const r = await call(currentBefore, "configure", {
        definition: b.definition,
      });
      const result = store.transaction(() => {
        release();
        const current = store.require("sessions", currentBefore.id);
        ensureEditableSession(current);
        ensure(
          !current.activeExecutionId &&
            current.writer !== "delivery" &&
            current.writer !== "handoff",
          "Stop active work before changing environment configuration",
          409,
        );
        domain.ensureNotProving(current);
        store.put("environments", {
          ...env(current),
          ...r,
          definition: b.definition,
        });
        domain.markDefinition(current, b.definition, "owner");
        domain.invalidate(current);
        event(current, "environment.configured", { id: current.id });
        if (!b.saveProject) return { body: env(current), status: 200 as const };
        if (b.flag) {
          const flagged = actions.flagForProject(current, b.flag.reason);
          domain.markDefinition(current, b.definition, "owner");
          return { body: flagged, status: 200 as const };
        }
        // The project changes only once the definition proves itself.
        actions.proveForProject(current);
        return { body: env(current), status: 202 as const };
      });
      return c.json(result.body, result.status);
    } finally {
      release();
    }
  });
  app.get("/api/sessions/:id/environment", (c) =>
    c.json(env(session(deps, c))),
  );
  // Rebuilding, preparing and resetting run in the background as operations;
  // the environment reports their progress and outcome.
  app.post("/api/sessions/:id/environment/refresh", async (c) =>
    c.json(await actions.refreshPreview(owner(c), c.req.param("id")), 202),
  );
  app.post("/api/sessions/:id/environment/:action", async (c) => {
    const action = z
      .enum(["prepare", "sleep", "reset-data"])
      .parse(c.req.param("action"));
    return c.json(
      await actions.environmentAction(owner(c), c.req.param("id"), action),
      action === "sleep" ? 200 : 202,
    );
  });
  // Project data is the owner's: agents have no tool to save or reset it.
  app.post("/api/sessions/:id/data/save-default", async (c) =>
    c.json(await actions.saveData(owner(c), c.req.param("id")), 202),
  );
  app.post("/api/sessions/:id/data/reset", async (c) =>
    c.json(
      await actions.environmentAction(
        owner(c),
        c.req.param("id"),
        "reset-data",
      ),
      202,
    ),
  );
  // A session's checkout exists only once its environment was first prepared.
  const prepared = (s: Session) => {
    const e = env(s);
    ensure(
      e.status !== "new" && !(e.status === "preparing" && !e.revision),
      e.status === "new"
        ? "This session is not prepared yet. Its files appear once its first turn starts."
        : "Files appear once the environment is prepared.",
      409,
    );
    return s;
  };
  app.get("/api/sessions/:id/files", async (c) =>
    c.json(
      await call(prepared(session(deps, c)), "files", {
        includeIgnored: c.req.query("includeIgnored") === "true",
      }),
    ),
  );
  app.get("/api/sessions/:id/file", async (c) =>
    c.json(
      await call(prepared(session(deps, c)), "read", {
        path: z.string().min(1).max(1000).parse(c.req.query("path")),
      }),
    ),
  );
  app.put("/api/sessions/:id/file", async (c) => {
    const s = session(deps, c);
    ensureEditableSession(s);
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before editing",
      409,
    );
    const b = z
      .object({
        path: z.string().min(1).max(1000),
        content: z.string().max(1_000_000),
        version: z.string().max(100),
      })
      .parse(await c.req.json());
    const r = await call(s, "write", b);
    store.transaction(() => {
      if (r.version !== b.version) domain.invalidate(s);
      event(s, "files.changed", { path: b.path });
    });
    if (env(s).definition.refresh && r.version !== b.version) {
      const value = await call(s, "refresh");
      store.transaction(() => {
        store.put("environments", { ...env(s), ...value });
        event(s, "environment.preview.updated", { id: s.id });
      });
    }
    return c.json(r);
  });
  app.post("/api/sessions/:id/control", async (c) => {
    let s = session(deps, c);
    ensureEditableSession(s);
    ensure(
      !s.readOnly,
      "Disable the read-only lock before taking manual control",
      409,
    );
    if (s.writer === "owner") return c.json(s);
    domain.ensureNotProving(s);
    domain.interrupt(s.id, owner(c), true);
    await call(s, "interrupt");
    s = store.require("sessions", s.id);
    ensureEditableSession(s);
    ensure(
      !s.activeExecutionId,
      "Agent is stopping; retry manual control once it pauses",
      409,
    );
    await actions.prepareManual(s);
    const checkpoint = await call(s, "checkpoint", {
      label: "Before manual editing",
    });
    return c.json(
      store.transaction(() => {
        s = store.require("sessions", s.id);
        domain.checkpoint(s, checkpoint);
        if (checkpoint.revision !== env(s).revision) domain.invalidate(s);
        store.put("environments", { ...env(s), revision: checkpoint.revision });
        s = store.put("sessions", { ...s, writer: "owner", status: "paused" });
        event(s, "control.granted", { id: s.id });
        return s;
      }),
    );
  });
  app.delete("/api/sessions/:id/control", async (c) => {
    const s = session(deps, c);
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" || s.writer === "handoff",
      "Manual control is not held",
      409,
    );
    await call(s, "terminalClose");
    const priorRevision = env(s).revision;
    const checkpoint = await call(s, "checkpoint", {
      label: "After manual editing",
    });
    if (env(s).status === "ready" && env(s).definition.refresh)
      try {
        const value = await call(s, "refresh");
        store.transaction(() => {
          store.put("environments", { ...env(s), ...value });
          event(s, "environment.preview.updated", { id: s.id });
        });
      } catch (e) {
        // Conflicts and busy sessions still stop the release. A failed
        // rebuild must not trap the session in manual control: the
        // environment reports it, so the next turn can repair it.
        if (e instanceof DomainError && e.status === 409) throw e;
        store.transaction(() => {
          store.put("environments", {
            ...env(s),
            status: "failed",
            error: redact(String(e)),
          });
          event(s, "environment.failed", { id: s.id });
        });
      }
    return c.json(
      store.transaction(() => {
        domain.checkpoint(s, checkpoint);
        if (checkpoint.revision !== priorRevision) domain.invalidate(s);
        store.put("environments", { ...env(s), revision: checkpoint.revision });
        return domain.releaseControl(s.id, owner(c));
      }),
    );
  });
  app.post("/api/sessions/:id/commands", async (c) => {
    const s = session(deps, c);
    ensureEditableSession(s);
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before running commands",
      409,
    );
    const b = z
      .object({ command: z.string().min(1).max(20_000) })
      .parse(await c.req.json());
    const r = await call(s, "command", { script: b.command });
    domain.invalidate(s);
    return c.json(r);
  });
  app.get("/api/sessions/:id/diff", async (c) =>
    c.json(await actions.diff(session(deps, c))),
  );
  app.get("/api/sessions/:id/logs", async (c) =>
    c.json(await call(session(deps, c), "logs")),
  );
  app.post("/api/sessions/:id/checkpoints", async (c) => {
    const s = session(deps, c);
    ensureEditableSession(s);
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      !s.activeExecutionId && s.writer !== "delivery",
      "Wait for the active writer to stop",
      409,
    );
    const b = z
        .object({ label: z.string().min(1).max(100) })
        .parse(await c.req.json()),
      r = await call(s, "checkpoint", b);
    return c.json(domain.checkpoint(s, r));
  });
  app.post("/api/sessions/:id/checkpoints/:checkpoint/restore", async (c) => {
    const s = session(deps, c);
    ensureEditableSession(s);
    // Nothing changes the session while its definition is being proven.
    domain.ensureNotProving(s);
    ensure(
      s.writer === "owner" && !s.activeExecutionId && !s.readOnly,
      "Take manual control before restoring code",
      409,
    );
    const cp = store.get("checkpoints", c.req.param("checkpoint"));
    ensure(cp?.sessionId === s.id, "Checkpoint not found", 404);
    await call(s, "checkpoint", { label: "Before restoring code" });
    const r = await call(s, "restore", {
      revision: cp.revision,
      ...(cp.baseRevision && { baseRevision: cp.baseRevision }),
    });
    store.transaction(() => {
      store.put("environments", {
        ...env(s),
        revision: r.revision,
        ...(r.baseRevision && { baseRevision: r.baseRevision }),
      });
      domain.invalidate(s);
      event(s, "checkpoint.restored", { id: cp.id });
    });
    return c.json({ ok: true });
  });
}
