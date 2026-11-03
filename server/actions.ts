// The owner's actions, shared by the owner routes and the Workspace agent's
// tools so both pass exactly the same checks.
import { z } from "zod";
import { Store, entity, now } from "./store.ts";
import { Domain, DomainError, ensure, redact } from "./domain.ts";
import type { Gateway } from "./gateway.ts";
import {
  workerCalls,
  type EnvironmentReport,
  type Input,
  type Output,
  type WorkerCallName,
  type WorkerCalls,
  newRepositorySchema,
  repositoryRetrySchema,
} from "./protocol.ts";
import type { GitHubConnection } from "./github.ts";
import {
  canonicalJson,
  idSchema,
  modelSchema,
  projectPatch,
} from "./validation.ts";
import type {
  DefinitionValidation,
  Environment,
  Session,
  Settings,
  Skill,
} from "../shared/types.ts";
import {
  skillFileProblem,
  skillLimits,
  skillName,
  skillSummary,
} from "../shared/skills.ts";
export const sessionPatch = z.object({
  title: z.string().trim().min(1).max(100).optional(),
  model: modelSchema.optional(),
  readOnly: z.boolean().optional(),
  contextDocumentIds: z.array(idSchema).max(100).optional(),
  activeSkillIds: z.array(idSchema).max(skillLimits.active).optional(),
});
const skillFileSchema = z
  .object({
    path: z.string().trim(),
    content: z.string().max(skillLimits.fileContent),
  })
  .strict()
  .superRefine((f, ctx) => {
    const problem = skillFileProblem(f.path);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });
const skillFields = {
  // Any text becomes a valid name: lowercase words joined by hyphens.
  name: z
    .string()
    .max(200)
    .transform(skillName)
    .refine((v) => v, {
      message: "Give the skill a name with letters or digits",
    }),
  content: z
    .string()
    .max(skillLimits.content)
    .refine((v) => v.trim(), {
      message: "Write the skill's instructions",
    }),
  files: z
    .array(skillFileSchema)
    .max(skillLimits.files)
    .refine(
      (files) => new Set(files.map((f) => f.path)).size === files.length,
      { message: "Each supporting file needs its own path" },
    )
    // A file can't also be a folder of another, such as `a` beside `a/b`.
    .refine(
      (files) =>
        !files.some((a) => files.some((b) => b.path.startsWith(`${a.path}/`))),
      { message: "A supporting file's path can't be another file's folder" },
    ),
};
export const skillCreate = z
  .object({ ...skillFields, files: skillFields.files.optional() })
  .strict();
export const skillPatch = z
  .object({
    name: skillFields.name.optional(),
    content: skillFields.content.optional(),
    files: skillFields.files.optional(),
  })
  .strict();
export const settingsPatch = z.object({
  providers: z.object({ codex: modelSchema, claude: modelSchema }),
  review: modelSchema,
  defaultProvider: z.enum(["codex", "claude"]).optional(),
  capacity: z.number().int().min(1).max(16),
  fixFailedUpdates: z.boolean().optional(),
});
export type Actions = ReturnType<typeof createActions>;
export const projectCreateSchema = projectPatch
  .extend({
    name: z.string().trim().min(1).max(100),
    requestId: idSchema.optional(),
    newRepository: newRepositorySchema.optional(),
  })
  .refine(
    (b) => !b.newRepository || (!!b.requestId && !b.repositories?.length),
    "Creating a repository needs a requestId and cannot also select existing repositories",
  );
export function createActions(
  store: Store,
  domain: Domain,
  gateway: Gateway,
  github?: GitHubConnection,
) {
  const env = (s: Session) => store.require("environments", s.id);
  /** A short call to the worker, with the session's current records. */
  function call<K extends WorkerCallName>(
    s: Session,
    name: K,
    ...[input]: {} extends Input<WorkerCalls[K]>
      ? [input?: Input<WorkerCalls[K]>]
      : [input: Input<WorkerCalls[K]>]
  ): Promise<Output<WorkerCalls[K]>> {
    return gateway.call(
      workerCalls[name].path,
      s,
      env(s),
      input ?? {},
      store.require("projects", s.projectId),
    );
  }
  function event(s: Session, type: string, data: unknown) {
    store.event(type, data, s.projectId, s.id);
  }
  /** Applies what the worker reports of the session's environment. */
  function recordEnvironment(s: Session, value: Partial<EnvironmentReport>) {
    return store.transaction(() => {
      const updated = store.put("environments", {
        ...env(s),
        ...value,
        id: s.id,
        sessionId: s.id,
        projectId: s.projectId,
        lastUsedAt: now(),
        error: value.error ? redact(String(value.error)) : undefined,
      });
      event(s, "environment.updated", { id: s.id, status: updated.status });
      return updated;
    });
  }
  /** Prepares the runtime for the owner's manual editing. */
  async function prepareManual(s: Session) {
    store.transaction(() => {
      store.put("environments", {
        ...env(s),
        status: "preparing",
        error: undefined,
      });
      event(s, "environment.preparing", { id: s.id });
    });
    try {
      return recordEnvironment(s, await call(s, "prepareManual"));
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
   * proof as an agent's: setup, start and the test command, run by the worker
   * as an operation. Only a passing definition is saved; a failing one starts
   * a Build turn in the session whose agent fixes it (server/operations.ts).
   */
  function proveForProject(s: Session) {
    return domain.operations.request(s, "prove", {
      definition: env(s).definition,
      // The default this proof may replace: a newer save to the project wins.
      base: canonicalJson(store.require("projects", s.projectId).definition),
    });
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
    // A later success on the same provider shows its login works again.
    const authNotices = store
      .providersFailingSince(owner, [
        "%authenticat%",
        "%unauthoriz%",
        "%expired%token%",
        "%refresh%token%",
      ])
      .map((provider) => ({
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
      // Metadata only: pickers filter it without loading instructions.
      skills: store.all("skills", { ownerId: owner }).map(skillSummary),
      hostUpdate: store.get("meta", "host:update")
        ? JSON.parse(store.require("meta", "host:update").value)
        : undefined,
    };
  }
  function createProject(
    owner: string,
    input: z.input<typeof projectCreateSchema>,
  ) {
    const b = projectCreateSchema.parse(input);
    // Resolve a retried request before checking today's connection. A lost
    // response must still find the project after the owner disconnects.
    const fingerprint = canonicalJson(b);
    const create = () => {
      const connection = github?.status();
      if (b.newRepository)
        ensure(
          connection?.status === "connected" && connection.login,
          "Connect GitHub in Settings before creating a repository",
          409,
        );
      const p = domain.createProject(owner, b.name);
      const { requestId: _, newRepository, ...patch } = b;
      updateProject(owner, p.id, patch);
      if (newRepository)
        domain.repositoryCreations.request(
          store.require("projects", p.id),
          connection!.login!,
          newRepository,
        );
      return { fingerprint, projectId: p.id };
    };
    return store.transaction(() => {
      const saved = b.requestId
        ? store.dedupe(`new-project:${owner}`, b.requestId, create)
        : create();
      ensure(
        saved.fingerprint === fingerprint,
        "This project request was already used for different settings",
        409,
      );
      return domain.project(saved.projectId, owner);
    });
  }
  function retryRepository(
    owner: string,
    id: string,
    input: z.input<typeof repositoryRetrySchema>,
  ) {
    const p = domain.project(id, owner);
    const b = repositoryRetrySchema.parse(input);
    const connection = github?.status();
    ensure(
      connection?.status === "connected" &&
        connection.login === p.repositoryCreation?.owner,
      `Connect GitHub as ${p.repositoryCreation?.owner ?? "the original account"} before retrying`,
      409,
    );
    return domain.repositoryCreations.retry(p, b);
  }
  function cancelRepository(owner: string, id: string) {
    return domain.repositoryCreations.cancel(domain.project(id, owner));
  }
  function updateProject(
    owner: string,
    id: string,
    patch: z.infer<typeof projectPatch>,
  ) {
    const p = domain.project(id, owner);
    ensure(
      !patch.repositories ||
        !p.repositoryCreation ||
        p.repositoryCreation.status === "succeeded",
      "Finish repository setup before changing this project's repositories",
      409,
    );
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
      // A repository keeps the default branch a merge learned for its remote.
      if (b.repositories)
        b.repositories = b.repositories.map((r) => {
          const known = p.repositories.find(
            (x) => x.remote === r.remote,
          )?.defaultBranch;
          return known ? { ...r, defaultBranch: known } : r;
        });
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
    // Skills can change any time: the next turn claimed gets the new set,
    // while a running turn keeps what it was given.
    const onlySkills = Object.entries(b).every(
      ([k, v]) => k === "activeSkillIds" || v === undefined,
    );
    ensure(
      onlySkills || (!s.activeExecutionId && s.writer !== "delivery"),
      "Interrupt the current turn before changing session permissions or model",
      409,
    );
    if (b.activeSkillIds) domain.activeSkills(owner, b.activeSkillIds);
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
  /** Records a skill's version as an immutable revision. */
  function revise(k: Skill) {
    store.put("skillRevisions", {
      ...entity(),
      ownerId: k.ownerId,
      skillId: k.id,
      name: k.name,
      content: k.content,
      ...(k.files?.length && { files: k.files }),
      version: k.version,
    });
  }
  function ensureFreeName(owner: string, name: string, except?: string) {
    const taken = store
      .all("skills", { ownerId: owner })
      .some((k) => k.name === name && k.id !== except);
    ensure(
      !taken,
      `You already have a skill named ${name}; choose another name`,
      409,
    );
  }
  function createSkill(owner: string, input: z.input<typeof skillCreate>) {
    const b = skillCreate.parse(input);
    return store.transaction(() => {
      ensureFreeName(owner, b.name);
      const k = store.put("skills", {
        ...entity(),
        ownerId: owner,
        name: b.name,
        content: b.content,
        ...(b.files?.length && { files: b.files }),
        version: 1,
      });
      revise(k);
      store.event("skill.created", { id: k.id, version: k.version });
      return k;
    });
  }
  function updateSkill(
    owner: string,
    id: string,
    input: z.input<typeof skillPatch>,
  ) {
    const b = skillPatch.parse(input);
    const k = domain.skill(id, owner);
    const next: Skill = {
      ...k,
      ...(b.name !== undefined && { name: b.name }),
      ...(b.content !== undefined && { content: b.content }),
    };
    if (b.files) next.files = b.files.length ? b.files : undefined;
    const changed =
      next.name !== k.name ||
      next.content !== k.content ||
      JSON.stringify(next.files ?? []) !== JSON.stringify(k.files ?? []);
    if (!changed) return k;
    return store.transaction(() => {
      if (next.name !== k.name) ensureFreeName(owner, next.name, k.id);
      const value = store.put("skills", { ...next, version: k.version + 1 });
      revise(value);
      store.event("skill.updated", { id: k.id, version: value.version });
      return value;
    });
  }
  /**
   * Deletes a skill with its version history and turns it off in every
   * session. A running turn keeps the instructions it started with.
   */
  function deleteSkill(owner: string, id: string) {
    const k = domain.skill(id, owner);
    return store.transaction(() => {
      for (const s of store.all("sessions", { ownerId: owner }))
        if (s.activeSkillIds?.includes(k.id)) {
          store.put("sessions", {
            ...s,
            activeSkillIds: s.activeSkillIds.filter((x) => x !== k.id),
          });
          event(s, "session.updated", { id: s.id });
        }
      for (const r of store.all("skillRevisions", { skillId: k.id }))
        store.remove("skillRevisions", r.id);
      store.remove("skills", k.id);
      store.event("skill.deleted", { id: k.id });
      return k;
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
  // Preparing, resetting and rebuilding run as operations the worker claims;
  // the environment reports their progress. Sleeping is quick and runs now.
  // Checks throw before any work starts, so a caller that lets the work run
  // in the background still gets the refusal.
  function environmentAction(
    owner: string,
    id: string,
    action: "prepare" | "sleep" | "reset-data",
  ): Promise<Environment> {
    const s = domain.session(id, owner);
    domain.ensureNotProving(s);
    if (action !== "sleep") {
      domain.operations.request(s, action);
      return Promise.resolve(env(s));
    }
    ensure(
      !s.activeExecutionId && !s.writer,
      "Pause active work and release manual control first",
      409,
    );
    return call(s, "sleep").then((value) =>
      "status" in value ? recordEnvironment(s, value) : env(s),
    );
  }
  function refreshPreview(owner: string, id: string): Promise<Environment> {
    const s = domain.session(id, owner);
    domain.operations.request(s, "refresh", { force: true });
    return Promise.resolve(env(s));
  }
  function saveData(owner: string, id: string): Promise<Environment> {
    const s = domain.session(id, owner);
    domain.project(s.projectId, owner);
    domain.operations.request(s, "save-data");
    return Promise.resolve(env(s));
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
    recordEnvironment,
    prepareManual,
    saveData,
    state,
    createProject,
    retryRepository,
    cancelRepository,
    updateProject,
    retuneProject,
    updateSession,
    createSkill,
    updateSkill,
    deleteSkill,
    updateSettings,
    environmentAction,
    refreshPreview,
    githubRepositories,
  };
}
