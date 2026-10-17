// The owner's actions, shared by the owner routes and the Workspace agent's
// tools so both pass exactly the same checks.
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Store, entity, now } from "./store.ts";
import { Domain, DomainError, ensure, redact } from "./domain.ts";
import type { Gateway } from "./gateway.ts";
import type { GitHubConnection } from "./github.ts";
import {
  canonicalJson,
  idSchema,
  modelSchema,
  projectPatch,
} from "./validation.ts";
import type {
  DefinitionValidation,
  EnvironmentDefinition,
  Session,
  Settings,
} from "../shared/types.ts";
/** Asks the session's agent to fix a definition the owner could not save. */
export function ownerProofFailure(
  definition: EnvironmentDefinition,
  validation: DefinitionValidation,
) {
  return `The owner saved this session's environment definition to the project, but its validation failed${validation.step ? ` at ${validation.step}` : ""}${validation.exitCode !== undefined ? ` (exit code ${validation.exitCode})` : ""}, so the project keeps its previous definition.\n\nDefinition:\n${JSON.stringify(definition, null, 2)}\n\nFailure:\n${validation.output ?? "No output was recorded."}\n\nFix it now: repair the code, or adjust the definition and save it with operation environment, which saves it to the project only when setup, start and the test command pass. If only the test command still fails and you cannot fix it, call environment with the definition and flag:{reason}. If you cannot fix it, say what is needed and end with a concise question for the owner.`;
}
export const sessionPatch = z.object({
  title: z.string().trim().min(1).max(100).optional(),
  model: modelSchema.optional(),
  readOnly: z.boolean().optional(),
  contextDocumentIds: z.array(idSchema).max(100).optional(),
});
export const settingsPatch = z.object({
  providers: z.object({ codex: modelSchema, claude: modelSchema }),
  review: modelSchema,
  defaultProvider: z.enum(["codex", "claude"]).optional(),
  capacity: z.number().int().min(1).max(16),
});
export type Actions = ReturnType<typeof createActions>;
export function createActions(
  store: Store,
  domain: Domain,
  gateway: Gateway,
  github?: GitHubConnection,
) {
  const env = (s: Session) => store.require("environments", s.id);
  async function call(s: Session, op: string, input: unknown = {}) {
    return gateway.call(op, s, env(s), input);
  }
  function event(s: Session, type: string, data: unknown) {
    store.event(type, data, s.projectId, s.id);
  }
  async function updateEnvironment(
    s: Session,
    op: string,
    input: unknown = {},
  ) {
    const current = env(s);
    if (op === "prepare")
      store.transaction(() => {
        store.put("environments", {
          ...current,
          status: "preparing",
          error: undefined,
        });
        event(s, "environment.preparing", { id: s.id });
      });
    try {
      const value = await call(s, op, input);
      store.transaction(() => {
        store.put("environments", {
          ...env(s),
          ...value,
          id: s.id,
          sessionId: s.id,
          projectId: s.projectId,
          lastUsedAt: now(),
          error: value.error ? redact(String(value.error)) : undefined,
        });
        event(s, "environment.updated", { id: s.id, status: value.status });
      });
      return env(s);
    } catch (e) {
      store.transaction(() => {
        store.put("environments", {
          ...env(s),
          status: "failed",
          error: redact(String(e)),
        });
        event(s, "environment.failed", { id: s.id });
      });
      throw e;
    }
  }
  /**
   * The owner's save of a session's definition to the project gets the same
   * proof as an agent's: setup, start and the test command, in the background.
   * Only a passing definition is saved; a failing one starts a Build turn in
   * the session whose agent fixes it, or flags it if it cannot.
   */
  function proveForProject(s: Session) {
    domain.ensureNotProving(s);
    const id = randomUUID();
    const definition = env(s).definition;
    // The default this proof may replace: a newer save to the project wins.
    const base = canonicalJson(
      store.require("projects", s.projectId).definition,
    );
    // Turns wait and environment changes are refused until it finishes.
    domain.proving.set(s.id, id);
    store.transaction(() => {
      store.put("environments", {
        ...env(s),
        status: "preparing",
        error: undefined,
        validation: { status: "running", id, by: "owner", at: now() },
      });
      event(s, "environment.preparing", { id: s.id });
    });
    // Only the latest proof of the session's current definition may finish.
    const current = () =>
      env(s).validation?.id === id &&
      canonicalJson(env(s).definition) === canonicalJson(definition);
    const finish = (validation: DefinitionValidation, fields: object = {}) => {
      store.put("environments", {
        ...env(s),
        ...fields,
        id: s.id,
        sessionId: s.id,
        projectId: s.projectId,
        lastUsedAt: now(),
        validation: { ...validation, id },
      });
      event(s, "environment.updated", { id: s.id });
    };
    return (async () => {
      let value: any;
      try {
        value = await call(s, "prove", { definition });
      } catch (e) {
        store.transaction(() => {
          if (!current()) return;
          const error = redact(String(e));
          finish(
            {
              status: "failed",
              output: error.slice(-2000),
              by: "owner",
              at: now(),
            },
            { status: "failed", error },
          );
        });
        return;
      } finally {
        if (domain.proving.get(s.id) === id) domain.proving.delete(s.id);
      }
      const { proof, ...environment } = value as {
        proof: {
          definition?: EnvironmentDefinition;
          superseded?: boolean;
          passed: boolean;
          step?: DefinitionValidation["step"];
          exitCode?: number;
          error?: string;
        };
        definition?: EnvironmentDefinition;
        revision?: string;
        error?: string;
      };
      store.transaction(() => {
        // A stale completion changes nothing: no default, no repair turn.
        if (!current()) return;
        const fields = {
          ...environment,
          error: environment.error ? redact(environment.error) : undefined,
        };
        if (
          proof.superseded ||
          !proof.definition ||
          canonicalJson(proof.definition) !== canonicalJson(definition)
        )
          return finish(
            {
              status: "failed",
              output: redact(
                proof.error ??
                  "The session's definition changed while it was being validated, so nothing was saved. Save it again.",
              ).slice(-2000),
              by: "owner",
              at: now(),
            },
            fields,
          );
        const validation: DefinitionValidation = {
          status: proof.passed ? "passed" : "failed",
          ...(proof.step && { step: proof.step }),
          ...(proof.exitCode !== undefined && { exitCode: proof.exitCode }),
          ...(proof.error && { output: redact(proof.error).slice(-2000) }),
          by: "owner",
          ...(environment.revision && { revision: environment.revision }),
          at: now(),
        };
        const p = store.require("projects", s.projectId);
        if (proof.passed && canonicalJson(p.definition) !== base)
          return finish(
            {
              ...validation,
              status: "failed",
              output:
                "It passed, but the project's definition changed while it was being validated, so it was not saved over the newer one. Save it again to replace it.",
            },
            fields,
          );
        finish(validation, fields);
        const session = store.require("sessions", s.id);
        if (proof.passed) {
          store.put("projects", {
            ...p,
            definition,
            tuned: {
              by: "owner",
              at: now(),
              sessionId: s.id,
              ...(environment.revision && { revision: environment.revision }),
              validation: { ...validation, id },
            },
          });
          store.event("project.updated", { id: p.id }, p.id);
        } else if (!session.readOnly && !session.archivedAt)
          domain.enqueue(
            session,
            domain.systemMessage(
              session,
              ownerProofFailure(definition, validation),
              "edit",
            ),
            "turn",
          );
      });
    })();
  }
  /** Saves the owner's definition although nothing proved it passes. */
  function flagForProject(s: Session, reason?: string) {
    domain.ensureNotProving(s);
    return store.transaction(() => {
      const validation: DefinitionValidation = {
        status: "flagged",
        reason: reason || "Saved by the owner without a passing validation.",
        by: "owner",
        at: now(),
      };
      const p = store.require("projects", s.projectId);
      store.put("projects", {
        ...p,
        definition: env(s).definition,
        tuned: { by: "owner", at: now(), sessionId: s.id, validation },
      });
      store.event("project.updated", { id: p.id }, p.id);
      const value = store.put("environments", { ...env(s), validation });
      event(s, "environment.updated", { id: s.id });
      return value;
    });
  }
  function state(owner: string) {
    // The Workspace exists from the owner's first look at the workbench.
    domain.workspace(owner);
    const worker = domain.workerStatus();
    const failed = store
      .list("executions", { status: "failed", limit: 500 })
      .filter((e) => store.get("projects", e.projectId)?.ownerId === owner);
    const succeeded = store.list("executions", {
      status: "succeeded",
      limit: 500,
    });
    const authNotices = [
      ...new Set(
        failed
          .filter(
            (e) =>
              /authenticat|unauthoriz|expired.*token|refresh.*token/i.test(
                e.error || "",
              ) &&
              !succeeded.some(
                (ok) => ok.harness === e.harness && ok.updatedAt > e.updatedAt,
              ),
          )
          .map((e) => e.harness),
      ),
    ].map((provider) => ({
      provider,
      message: `${provider} authentication failed in a session. Check its diagnostics and retry; sign in again if the login cannot be renewed.`,
    }));
    return {
      projects: store.list("projects", {
        ownerId: owner,
        archived: false,
        limit: 100,
      }),
      sessions: store.list("sessions", {
        ownerId: owner,
        archived: false,
        projectArchived: false,
        limit: 100,
      }),
      cursor: store.cursor(),
      settings: store.require("settings", "settings"),
      harnesses: store.list("harnesses"),
      quotas: store.list("quotas"),
      github: github?.status() ?? { status: "disconnected" },
      worker,
      authNotices,
      hostUpdate: store.get("meta", "host:update")
        ? JSON.parse(store.require("meta", "host:update").value)
        : undefined,
    };
  }
  function updateProject(
    owner: string,
    id: string,
    patch: z.infer<typeof projectPatch>,
  ) {
    const p = domain.project(id, owner);
    // An absent field leaves the project's value; it never erases it.
    const b = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined),
    ) as typeof patch;
    // The Workspace has no repository, application or data of its own.
    if (p.scope) {
      ensure(!b.repositories?.length, "The Workspace holds no repositories");
      ensure(
        b.allowContainerEngine === undefined && b.data === undefined,
        "The Workspace has no container engine or project data",
      );
      ensure(
        !b.definition ||
          (!b.definition.ports.length &&
            !b.definition.services.length &&
            !b.definition.engine),
        "The Workspace has no preview ports, services or container engine",
      );
    }
    return store.transaction(() => {
      if (b.documents) {
        ensure(
          new Set(b.documents.map((d) => d.id)).size === b.documents.length,
          "Document identifiers must be unique",
        );
        b.documents = b.documents.map((d) => {
          const previous = p.documents.find((x) => x.id === d.id);
          const changed =
            !previous ||
            previous.content !== d.content ||
            previous.name !== d.name;
          const version = changed
            ? (previous?.version ?? 0) + 1
            : previous!.version;
          if (changed)
            store.put("documentRevisions", {
              ...entity(),
              projectId: p.id,
              documentId: d.id,
              name: d.name,
              content: d.content,
              version,
            });
          return { ...d, version };
        });
      }
      // A definition the owner edits is theirs; turns no longer re-tune it.
      const edited =
        !!b.definition &&
        canonicalJson(b.definition) !== canonicalJson(p.definition);
      const value = store.put("projects", {
        ...p,
        ...b,
        data: b.data ? { ...p.data, ...b.data } : p.data,
        ...(edited && !p.scope && { tuned: { by: "owner", at: now() } }),
        lastInteractionAt: now(),
      });
      store.event("project.updated", { id: p.id }, p.id);
      return value;
    });
  }
  // Hands the definition back to the next Build turn, which tunes it again.
  function retuneProject(owner: string, id: string) {
    const p = domain.project(id, owner);
    ensure(!p.scope, "The Workspace has no environment to tune");
    return store.transaction(() => {
      const value = store.put("projects", { ...p, tuned: undefined });
      store.event("project.updated", { id: p.id }, p.id);
      return value;
    });
  }
  function updateSession(
    owner: string,
    id: string,
    b: z.infer<typeof sessionPatch>,
  ) {
    const s = domain.session(id, owner);
    ensure(
      !s.activeExecutionId && s.writer !== "delivery",
      "Interrupt the current turn before changing session permissions or model",
      409,
    );
    // The terminal stays open only while the session is unlocked.
    ensure(
      !(b.readOnly && !s.readOnly && s.writer === "owner"),
      "Release manual control before enabling the read-only lock",
      409,
    );
    if (b.contextDocumentIds) {
      const p = domain.project(s.projectId, owner);
      ensure(
        b.contextDocumentIds.every((id) =>
          p.documents.some((d) => d.id === id),
        ),
        "Document does not belong to this project",
      );
    }
    return store.transaction(() => {
      const value = store.put("sessions", {
        ...s,
        ...b,
        // The owner's name is final; a title still being generated is dropped.
        ...(b.title && { titlePending: undefined }),
        lastInteractionAt: now(),
      });
      event(s, "session.updated", { id: s.id });
      return value;
    });
  }
  function updateSettings(b: z.infer<typeof settingsPatch>): Settings {
    ensure(
      b.providers.codex.harness === "codex" &&
        b.providers.claude.harness === "claude",
      "Provider models must match their provider",
    );
    return store.transaction(() => {
      const value = store.put("settings", {
        ...store.require("settings", "settings"),
        ...b,
      });
      store.event("settings.updated", { id: "settings" });
      return value;
    });
  }
  // Checks throw before any work starts, so a caller that lets the work run
  // in the background still gets the refusal.
  function environmentAction(
    owner: string,
    id: string,
    action: "prepare" | "sleep" | "reset-data",
  ) {
    const s = domain.session(id, owner);
    domain.ensureNotProving(s);
    if (action === "prepare")
      ensure(
        !s.activeExecutionId && s.writer !== "agent" && s.writer !== "delivery",
        "Stop active work before preparing the environment",
        409,
      );
    else
      ensure(
        !s.activeExecutionId && !s.writer,
        "Pause active work and release manual control first",
        409,
      );
    return updateEnvironment(
      s,
      action,
      action === "prepare"
        ? { project: domain.project(s.projectId, owner) }
        : {},
    );
  }
  function refreshPreview(owner: string, id: string) {
    const s = domain.session(id, owner);
    domain.ensureNotProving(s);
    ensure(
      !s.activeExecutionId && (!s.writer || s.writer === "owner"),
      "Stop active work before rebuilding preview",
      409,
    );
    return call(s, "refresh", { force: true }).then((value) =>
      store.transaction(() => {
        const updated = store.put("environments", {
          ...env(s),
          ...value,
          lastUsedAt: now(),
        });
        event(s, "environment.preview.updated", { id: s.id });
        return updated;
      }),
    );
  }
  // The connected GitHub account's repositories, for adding projects.
  async function githubRepositories() {
    ensure(github, "GitHub connection is unavailable", 503);
    const connection = github.status();
    ensure(
      connection.status === "connected",
      "Connect GitHub in Settings to list your repositories.",
      409,
    );
    try {
      return {
        login: connection.login!,
        repositories: await github.repositories(),
      };
    } catch (error) {
      throw new DomainError((error as Error).message, 502);
    }
  }
  return {
    env,
    call,
    proveForProject,
    flagForProject,
    event,
    updateEnvironment,
    state,
    updateProject,
    retuneProject,
    updateSession,
    updateSettings,
    environmentAction,
    refreshPreview,
    githubRepositories,
  };
}
