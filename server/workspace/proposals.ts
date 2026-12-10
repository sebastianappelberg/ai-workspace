import { z } from "zod";
import { randomUUID } from "node:crypto";
import { entity, now } from "../store.ts";
import { ensure } from "../domain.ts";
import { definitionSchema } from "../validation.ts";
import {
  canonicalJson,
  approvalHistoryMs,
  approvalPage,
  proposalLifetimeMs,
  type ApprovalProvider,
  type ApprovalView,
} from "../../contract/approvals.ts";
import {
  proposalActions,
  proposalFormat,
  proposalMime,
} from "../../shared/workspace.ts";
import { workspaceProposalSchema, proposalApplySchema } from "../protocol.ts";
import { DomainError } from "../../contract/errors.ts";
import {
  idSchema,
  defaultDefinition,
  grants,
  workspaceVia,
  type Execution,
  type Grant,
  type Project,
  type Tables,
} from "../../shared/types.ts";
import {
  asRec,
  automationActions,
  automationFields,
  digest,
  document,
  projectCreate,
  projectUpdate,
  redactDeep,
  snippetActions,
  snippetFields,
  sourceFields,
  type Applied,
  type Outcome,
  type WorkspaceHelpers,
} from "./shared.ts";
import { createProposalParts } from "./proposal-parts.ts";
import type { WorkspaceWrites } from "./writes.ts";

const unread = new Set(["projectId", "sessionId", "automationId", "snippetId"]);

const ownerSchemas: Record<string, z.ZodType> = {
  allow_container_engine: z
    .object({ projectId: idSchema, allow: z.boolean() })
    .strict(),
  promote_data_on_merge: z
    .object({ projectId: idSchema, promote: z.boolean() })
    .strict(),
  save_project_data: z.object({ sessionId: idSchema }).strict(),
  reset_session_data: z.object({ sessionId: idSchema }).strict(),
};

/** When a proposal version stops being applicable, unapplied. */
const proposalExpiry = (p: Tables["proposals"]) =>
  new Date(Date.parse(p.createdAt) + proposalLifetimeMs).toISOString();

export function createWorkspaceProposals(
  helpers: WorkspaceHelpers,
  writes: WorkspaceWrites,
) {
  const {
    store,
    domain,
    actions,
    project,
    isWorkspace,
    automationProject,
    grantsNaming,
    session,
    current,
  } = helpers;

  const { projectParts, proposalWrite, projectPartsTarget } =
    createProposalParts(helpers);

  function proposalInput(
    owner: string,
    action: string,
    raw: Record<string, unknown>,
  ): Record<string, unknown> {
    if (action === "update_project") {
      const b = projectUpdate
        .extend({
          removeDefinitionFields: z
            .array(
              z.enum(
                Object.keys(definitionSchema.shape) as [string, ...string[]],
              ),
            )
            .max(30)
            .optional(),
          definition: z
            .object(definitionSchema.shape)
            .partial()
            .strict()
            .optional(),
        })
        .strict()
        .parse(raw);
      const p = project(owner, b.projectId);
      ensure(Object.keys(b).length > 1, "Nothing to update");
      const { removeDefinitionFields, ...fields } = b;
      const definition = { ...p.definition, ...b.definition } as Record<
        string,
        unknown
      >;
      for (const key of removeDefinitionFields ?? []) delete definition[key];
      return projectUpdate.parse({
        ...fields,
        ...(b.documents && {
          documents: b.documents.map((d) => {
            const { version, ...value } = document(p, d);
            return value;
          }),
        }),
        ...(b.sources && {
          sources: b.sources.map((r) => sourceFields(p, r)),
        }),
        ...((b.definition || removeDefinitionFields?.length) && {
          definition: definitionSchema.parse(definition),
        }),
      });
    }
    if (action === "create_project") {
      const b = projectCreate.parse(raw);
      return {
        ...b,
        instructions: b.instructions ?? "",
        documents: (b.documents ?? []).map((d) => {
          const { version, ...value } = document(
            { documents: [] } as unknown as Project,
            d,
          );
          return value;
        }),
        sources: (b.sources ?? []).map((r) => sourceFields(undefined, r)),
        definition: b.definition ?? defaultDefinition(),
      };
    }
    const schema = ownerSchemas[action] ?? writes[action]?.schema;
    ensure(schema, "Unsupported proposal action");
    const parsed = schema.parse(raw);
    const b =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (
      action === "update_settings" &&
      b.providers &&
      typeof b.providers === "object"
    )
      b.providers = {
        ...store.require("settings", "settings").providers,
        ...(b.providers as Record<string, unknown>),
      };
    // The Workspace's own automations are the owner's to apply here.
    if (typeof b.projectId === "string")
      if (action === "create_automation")
        automationProject(owner, b.projectId, undefined);
      else project(owner, b.projectId);
    if (typeof b.sessionId === "string") session(owner, b.sessionId);
    return b;
  }

  function proposalBefore(
    owner: string,
    action: string,
    b: Record<string, unknown>,
  ): Record<string, unknown> {
    if (
      action === "create_project" ||
      action === "create_automation" ||
      action === "create_snippet"
    )
      return {};
    if (automationActions.has(action))
      return automationFields(
        actions.automations.get(owner, String(b.automationId)),
      );
    if (action === "update_snippet")
      return snippetFields(actions.snippets.get(owner, String(b.snippetId)));
    if (action === "update_settings") {
      const stored = asRec(store.require("settings", "settings"));
      return Object.fromEntries(Object.keys(b).map((k) => [k, stored[k]]));
    }
    if (action === "update_project") {
      const p = asRec(
        current(owner, {
          kind: "project",
          id: String(b.projectId),
          fields: {},
        }),
      );
      return Object.fromEntries(
        Object.keys(b)
          .filter((k) => k !== "projectId")
          .map((k) => [k, p[k]]),
      );
    }
    if (action === "update_session") {
      const s = session(owner, String(b.sessionId)),
        sRec = asRec(s);
      return Object.fromEntries(
        Object.keys(b)
          .filter((k) => k !== "sessionId")
          .map((k) => [
            k,
            k === "reviewModel" ? domain.reviewModel(s) : sRec[k],
          ]),
      );
    }
    if (action === "allow_container_engine")
      return {
        allow: !!project(owner, String(b.projectId)).allowContainerEngine,
      };
    if (action === "promote_data_on_merge")
      return {
        promote: !!project(owner, String(b.projectId)).data?.promoteOnMerge,
      };
    const s = session(owner, String(b.sessionId)),
      p = project(owner, s.projectId),
      env = store.require("environments", s.id);
    return {
      sessionId: s.id,
      projectId: p.id,
      definition: env.definition,
      generation: env.generation,
      data: p.data ?? null,
    };
  }

  /**
   * Where a proposal's target stands: "pending" to apply, "stale" once what
   * it read changed, or "in_effect" when every part already holds its value.
   * A part changed only to its proposed value is not a conflict, but one
   * whose combined write is no longer valid is stale.
   */
  function proposalTarget(owner: string, p: Tables["proposals"]) {
    if (!p.parts)
      return digest(proposalBefore(owner, p.action, p.input)) === p.beforeHash
        ? "pending"
        : "stale";
    return projectPartsTarget(owner, p);
  }

  function registerProposal(
    a: Tables["artifacts"],
    raw: string,
  ): string | void {
    if (a.mime !== proposalMime) return;
    ensure(
      domain.inWorkspace(
        domain.session(
          a.sessionId,
          store.require("sessions", a.sessionId).ownerId,
        ),
      ),
      "Only Workspace publishes action proposals",
      403,
    );
    const body = workspaceProposalSchema.parse(JSON.parse(raw));
    const ws = store.require("sessions", a.sessionId);
    ensure(
      !store
        .all("proposals", { sessionId: ws.id })
        .some((p) => p.artifactId === a.artifactId && p.appliedAt),
      "This proposal was already applied; create a new proposal",
      409,
    );
    ensure(
      store.list("proposals", { executionId: a.executionId, limit: 500 })
        .length < 30,
      "Too many proposals in this turn",
      429,
    );
    ensure(
      !/\[redacted(?:\s[^\]]*)?\]/i.test(JSON.stringify(body.input)),
      "A proposal cannot replace configuration with redacted values; omit unchanged fields",
      400,
    );
    const b = proposalInput(ws.ownerId, body.action, body.input);
    const before = proposalBefore(ws.ownerId, body.action, b);
    store.put("proposals", {
      ...entity(a.id),
      ownerId: ws.ownerId,
      projectId: ws.projectId,
      sessionId: ws.id,
      executionId: a.executionId ?? "",
      artifactId: a.artifactId,
      action: body.action,
      input: b,
      beforeHash: digest(before),
      ...(body.action === "update_project" && {
        parts: projectParts(
          ws.ownerId,
          body.input,
          b as z.output<typeof projectUpdate>,
        ),
      }),
      before: redactDeep(before),
      after: redactDeep(b),
    });
    // Exact values stay in the private compiled proposal. Public evidence uses
    // structured redaction so secret-named fields are masked as well as text.
    return JSON.stringify(redactDeep(body));
  }

  /**
   * A snippet write that changes text already in use: a snippet created or
   * renamed under a name instructions already say, or one in use changed.
   * Those change project instructions, which are the owner's, or automation
   * instructions of any grant, so the Workspace proposes them.
   */
  function snippetInUse(owner: string, input: unknown) {
    const b = (input ?? {}) as Record<string, unknown>;
    const used = (name: unknown) =>
      typeof name === "string" &&
      !!name.trim() &&
      actions.snippets.inUse(actions.snippets.usedIn(owner, name));
    const known =
      typeof b.snippetId === "string"
        ? store.get("snippets", b.snippetId)
        : undefined;
    if (known && known.ownerId !== owner) return false;
    return used(b.name) || (!!known && used(known.name));
  }

  /**
   * Automation changes that would let runs go past build (a review, a PR or
   * a merge) are the owner's to apply: the Workspace proposes them. So is
   * every change to the Workspace's own automations, whatever their grant,
   * but turning one off or deleting one no access names: their runs are
   * Workspace sessions, which act across every project.
   */
  function needsOwner(owner: string, action: string, input: unknown) {
    if (snippetActions.has(action)) return snippetInUse(owner, input);
    if (!automationActions.has(action)) return false;
    const b = (input ?? {}) as Record<string, unknown>;
    const known =
      typeof b.automationId === "string"
        ? store.get("automations", b.automationId)
        : undefined;
    if (known && known.ownerId !== owner) return false;
    const where =
      action === "create_automation" ? b.projectId : known?.projectId;
    const own =
      typeof where === "string" &&
      store.get("projects", where)?.ownerId === owner &&
      !!store.get("projects", where)?.scope;
    if (own) {
      if (action === "enable_automation")
        return b.enabled !== false || !!known?.builtIn;
      if (action === "delete_automation")
        return !!known && grantsNaming(owner, known.id).length > 0;
      return true;
    }
    const grant: Grant =
      typeof b.grant === "string" &&
      (grants as readonly string[]).includes(b.grant)
        ? (b.grant as Grant)
        : (known?.grant ?? (action === "create_automation" ? "build" : "read"));
    if (action === "update_automation" || action === "create_automation")
      return grants.indexOf(grant) > grants.indexOf("build");
    if (action === "enable_automation")
      return !!b.enabled && grants.indexOf(grant) > grants.indexOf("build");
    if (action === "run_automation")
      return grants.indexOf(grant) > grants.indexOf("build");
    return false;
  }

  function propose(e: Execution, action: string, input: unknown) {
    const raw = z.record(z.string(), z.unknown()).parse(input);
    const { requestId, ...fields } = raw;
    return domain.publishArtifact(e.id, e.leaseToken!, {
      action: "create",
      requestId: idSchema.parse(requestId ?? randomUUID()),
      kind: "document",
      name: `Proposed ${action.replaceAll("_", " ")}`,
      mime: proposalMime,
      content: JSON.stringify({
        format: proposalFormat,
        action,
        input: fields,
      }),
    });
  }

  /** What a proposal does, in workbench wording, and what to know first. */
  function describe(owner: string, p: Tables["proposals"]) {
    const target = p.input.projectId
      ? domain.project(p.input.projectId as string, owner).name
      : undefined;
    const targetSession = p.input.sessionId
      ? domain.session(p.input.sessionId as string, owner)
      : undefined;
    const sessionLabel = targetSession
      ? `“${targetSession.title}” in ${domain.project(targetSession.projectId, owner).name}`
      : "";
    const newRepository =
      p.action === "create_project"
        ? (p.input.newRepository as
            { name: string; private: boolean } | undefined)
        : undefined;
    // An automation it names, and whether it's one of the Workspace's own.
    const automation =
      typeof p.input.automationId === "string"
        ? store.get("automations", p.input.automationId)
        : undefined;
    const automationProjectId =
      p.action === "create_automation"
        ? (p.input.projectId as string)
        : automation?.ownerId === owner
          ? automation.projectId
          : undefined;
    const ownAutomation =
      automationActions.has(p.action) &&
      !!automationProjectId &&
      isWorkspace(owner, automationProjectId);
    const title =
      p.action === "allow_container_engine"
        ? `${p.input.allow ? "Allow" : "Stop allowing"} a container engine in ${target}’s sessions`
        : p.action === "create_project"
          ? `Create project ${p.input.name}${
              newRepository
                ? ` with a new ${newRepository.private ? "private" : "public"} GitHub repository ${newRepository.name}`
                : ""
            }`
          : targetSession
            ? `${p.action.replaceAll("_", " ")} — ${sessionLabel}`
            : automation && automation.ownerId === owner
              ? `${p.action.replaceAll("_", " ")} — “${automation.name}” in ${domain.project(automation.projectId, owner).name}`
              : target
                ? `${p.action.replaceAll("_", " ")} — ${target}`
                : p.action.replaceAll("_", " ");
    const warning =
      p.action === "allow_container_engine" && p.input.allow
        ? "Locally the engine is a privileged container: code in those sessions effectively gets access to this computer."
        : p.action === "reset_session_data"
          ? "Its databases and file volumes are replaced. Code and checkpoints are kept."
          : newRepository
            ? `Applying creates the ${newRepository.private ? "private" : "public"} repository ${newRepository.name} on the connected GitHub account${newRepository.private ? "" : ", visible to everyone"}.`
            : p.action === "delete_automation" && automation
              ? `It leaves the access that names it (${
                  grantsNaming(owner, automation.id)
                    .map((g) => g.connectionName)
                    .join(", ") || "none now"
                }); undo creates it again without that access.`
              : ownAutomation &&
                  p.action !== "enable_automation" &&
                  p.action !== "delete_automation"
                ? "Its runs are Workspace sessions: within its grant they can read and propose operations on every project's connections, start and message sessions, and create automations up to build, without asking."
                : ownAutomation && p.input.enabled
                  ? "Once on, its runs are Workspace sessions that act across every project within its grant."
                  : undefined;
    return { title, warning };
  }

  /**
   * Where a proposal artifact stands, from all its versions: applied once any
   * version was; otherwise its latest version decides, and it expires a week
   * after it was published, as batches do.
   */
  function proposalStatus(
    owner: string,
    p: Tables["proposals"],
    versions: Tables["proposals"][],
    latestId: string | undefined,
  ) {
    if (versions.some((x) => x.appliedAt)) return "applied";
    if (latestId !== p.id) return "superseded";
    if (p.discardedAt) return "discarded";
    if (proposalExpiry(p) <= now()) return "expired";
    return proposalTarget(owner, p);
  }

  function proposalView(owner: string, id: string) {
    const a = store.require("artifacts", id);
    domain.session(a.sessionId, owner);
    const p = store.get("proposals", id);
    if (!p)
      return {
        status: a.appliedAt ? "applied" : "legacy",
        message: "This proposal needs a new version before it can be applied.",
      };
    const latest = store.latestArtifactVersion(a.sessionId, a.artifactId);
    const versions = store
      .all("proposals", { sessionId: a.sessionId })
      .filter((x) => x.artifactId === a.artifactId);
    // This route is owner-authenticated. Approval must show the same complete
    // input Apply uses, including values masked in agent-readable artifacts:
    // what it writes now, what it wrote, or else what was proposed.
    const status = proposalStatus(owner, p, versions, latest?.id);
    const record =
      p.parts && typeof p.result?.actionId === "string"
        ? store.get("actions", p.result.actionId)
        : undefined;
    const after =
      status === "pending"
        ? proposalWrite(owner, p)
        : record?.applied
          ? {
              projectId: p.input.projectId,
              ...(record.applied as Applied).fields,
            }
          : p.input;
    return {
      id: a.id,
      artifactId: a.artifactId,
      action: p.action,
      ...describe(owner, p),
      before: proposalBefore(owner, p.action, after),
      after,
      status,
    };
  }

  function applyProposal(owner: string, id: string, raw: unknown) {
    const b = proposalApplySchema.parse(raw);
    return store.transaction(() => {
      const a = store.require("artifacts", id);
      domain.session(a.sessionId, owner);
      ensure(b.expectedVersionId === id, "Proposal version changed", 409);
      const p = store.get("proposals", id);
      ensure(
        p && p.ownerId === owner,
        "This proposal needs a new validated version",
        409,
      );
      ensure(
        Object.hasOwn(proposalActions, p.action),
        "This action is no longer supported",
        409,
      );
      ensure(!p.discardedAt, "This proposal was discarded", 409);
      const fingerprint = digest({ id, ...b });
      const saved = store.dedupe(`proposal-apply:${owner}`, b.requestId, () => {
        const consumed = store
          .all("proposals", { sessionId: a.sessionId })
          .find((x) => x.artifactId === a.artifactId && x.appliedAt);
        ensure(!consumed, "This proposal was already applied", 409);
        ensure(
          store.latestArtifactVersion(a.sessionId, a.artifactId)?.id === id,
          "Proposal was superseded",
          409,
        );
        ensure(
          proposalExpiry(p) > now(),
          "This proposal expired; ask Workspace for a new one",
          409,
        );
        const target = proposalTarget(owner, p);
        ensure(
          target !== "stale",
          "Target changed since the proposal; request a new proposal",
          409,
        );
        ensure(
          target !== "in_effect",
          "This proposal is already in effect",
          409,
        );
        let out: Outcome;
        if (writes[p.action])
          out = writes[p.action].run(
            owner,
            writes[p.action].schema.parse(proposalWrite(owner, p)),
            undefined,
            id,
          );
        else if (
          p.action === "allow_container_engine" ||
          p.action === "promote_data_on_merge"
        ) {
          const input = p.input as {
            projectId: string;
            allow?: boolean;
            promote?: boolean;
          };
          actions.updateProject(
            owner,
            input.projectId,
            p.action === "allow_container_engine"
              ? { allowContainerEngine: !!input.allow }
              : { data: { promoteOnMerge: !!input.promote } },
          );
          out = {
            title: `Applied ${p.action.replaceAll("_", " ")}`,
            target: { projectId: input.projectId },
            result: { projectId: input.projectId },
          };
        } else {
          const s = session(owner, p.input.sessionId as string);
          const op = domain.operations.request(
            s,
            p.action === "save_project_data" ? "save-data" : "reset-data",
          );
          out = {
            title: `Requested ${p.action.replaceAll("_", " ")}`,
            target: { projectId: s.projectId, sessionId: s.id },
            result: { operationId: op.id },
          };
        }
        const record = store.put("actions", {
          ...entity(),
          projectId: p.projectId,
          sessionId: p.sessionId,
          executionId: p.executionId,
          action: p.action,
          title: out.title,
          target: out.target ?? {},
          ...(out.undo && { undo: out.undo }),
          ...(out.applied && { applied: out.applied }),
        });
        const result = {
          status: "applied",
          actionId: record.id,
          ...out.result,
        };
        store.put("proposals", { ...p, appliedAt: now(), result });
        store.put("artifacts", { ...a, appliedAt: now() });
        store.event("artifact.applied", { id: a.id }, a.projectId, a.sessionId);
        store.event(
          "workspace.action",
          { id: record.id },
          p.projectId,
          p.sessionId,
        );
        return { fingerprint, result };
      });
      ensure(
        saved.fingerprint === fingerprint,
        "Apply requestId was already used for a different proposal",
        409,
      );
      return saved.result;
    });
  }

  // Workspace proposals in the owner's inbox: each proposal artifact once,
  // under its artifact id, as its versions together stand. Applying stays
  // Owner Apply on the latest version, in the session that published it.
  const ownersProject = (owner: string, id: unknown) => {
    const p = typeof id === "string" ? store.get("projects", id) : undefined;
    return p?.ownerId === owner ? p.id : undefined;
  };

  function proposalApproval(
    owner: string,
    versions: Tables["proposals"][],
  ): ApprovalView | undefined {
    const { sessionId, artifactId } = versions[0];
    const latest = store.latestArtifactVersion(sessionId, artifactId);
    const applied = versions.find((x) => x.appliedAt);
    const p = applied ?? versions.find((x) => x.id === latest?.id);
    if (!p) return;
    // A target that's gone can't be applied any more, like one that changed.
    let status: string, title: string, warning: string | undefined;
    try {
      status = proposalStatus(owner, p, versions, latest?.id);
      ({ title, warning } = describe(owner, p));
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      status = applied ? "applied" : p.discardedAt ? "discarded" : "stale";
      title = p.action.replaceAll("_", " ");
    }
    const input = p.input;
    const automation =
      typeof input.automationId === "string"
        ? store.get("automations", input.automationId)
        : undefined;
    const target =
      ownersProject(owner, input.projectId) ??
      (typeof input.sessionId === "string"
        ? ownersProject(
            owner,
            store.get("sessions", input.sessionId)?.projectId,
          )
        : undefined) ??
      ownersProject(owner, automation?.projectId);
    const fields = Object.keys(input).filter((k) => !unread.has(k));
    const decidedAt =
      status === "applied"
        ? applied!.appliedAt
        : status === "discarded"
          ? p.discardedAt
          : status === "expired"
            ? proposalExpiry(p)
            : undefined;
    return {
      id: artifactId,
      provider: "workspace",
      kind: "action",
      title: title[0].toUpperCase() + title.slice(1),
      ...(target && { projectId: target }),
      proposedBy: {
        kind: "workspace",
        sessionId: p.sessionId,
        executionId: p.executionId,
      },
      status:
        status === "pending"
          ? "pending"
          : status === "applied" || status === "in_effect"
            ? "applied"
            : status === "discarded"
              ? "discarded"
              : "expired",
      needs: "apply",
      items: [
        {
          label: fields.length
            ? `Sets ${fields.join(", ")}`
            : title[0].toUpperCase() + title.slice(1),
          ...(warning && { detail: warning }),
          ...(p.action === "reset_session_data" && { destructive: true }),
        },
      ],
      opens: {
        kind: "artifact",
        sessionId: p.sessionId,
        artifactId,
        versionId: latest?.id ?? p.id,
      },
      createdAt: p.createdAt,
      ...(decidedAt && { decidedAt }),
      ...(status === "pending" && { expiresAt: proposalExpiry(p) }),
    };
  }

  const versionsOf = (owner: string, artifactId: string) =>
    store.all("proposals", { ownerId: owner, where: { artifactId } });

  const approvals: ApprovalProvider = {
    list(owner, filter = {}) {
      const byArtifact = new Map<string, Tables["proposals"][]>();
      for (const p of store.all("proposals", { ownerId: owner })) {
        const versions = byArtifact.get(p.artifactId);
        if (versions) versions.push(p);
        else byArtifact.set(p.artifactId, [p]);
      }
      // Applied ones are decided for good: the inbox's count, which every
      // state refresh reads, skips them, and history keeps only recent ones.
      const since = new Date(Date.now() - approvalHistoryMs).toISOString();
      const listed = [...byArtifact.values()].filter((versions) => {
        const applied = versions.find((x) => x.appliedAt)?.appliedAt;
        return !applied || (filter.status !== "open" && applied > since);
      });
      return approvalPage(
        listed.flatMap((versions) => proposalApproval(owner, versions) ?? []),
        filter,
      );
    },
    get(owner, id) {
      const versions = versionsOf(owner, id);
      return versions.length ? proposalApproval(owner, versions) : undefined;
    },
    discard(owner, id) {
      return store.transaction(() => {
        const a = approvals.get(owner, id);
        ensure(a, "Approval not found", 404);
        ensure(
          a.status === "pending",
          "Only a proposal not yet applied can be discarded",
          409,
        );
        const versionId = (a.opens as { versionId: string }).versionId;
        const p = store.require("proposals", versionId);
        store.put("proposals", { ...p, discardedAt: now() });
        store.event(
          "approval.discarded",
          { id: versionId },
          p.projectId,
          p.sessionId,
        );
        return approvals.get(owner, id)!;
      });
    },
  };

  function proposeDefinition(e: Execution, definition: Project["definition"]) {
    const via = workspaceVia(
      e.origin ?? store.get("messages", e.messageId)?.origin,
    );
    ensure(via, "Missing Workspace origin");
    const ws = domain.session(
      via.sessionId,
      store.require("sessions", e.sessionId).ownerId,
    );
    ensure(domain.inWorkspace(ws), "Invalid Workspace origin", 403);
    const previous = asRec(store.require("projects", e.projectId).definition);
    const changes = Object.fromEntries(
      Object.entries(definition).filter(
        ([k, v]) => canonicalJson(v) !== canonicalJson(previous[k]),
      ),
    );
    const removed = Object.keys(previous).filter((k) => !(k in definition));
    const key = digest(definition);
    return store.transaction(() =>
      store.dedupe(`workspace-definition:${e.id}`, key, () => {
        const a = domain.artifact(ws, {
          kind: "document",
          name: "Proposed project environment",
          executionId: e.id,
          mime: proposalMime,
          content: JSON.stringify({
            format: proposalFormat,
            action: "update_project",
            input: {
              projectId: e.projectId,
              definition: changes,
              ...(removed.length && { removeDefinitionFields: removed }),
            },
          }),
        });
        return { id: a.id, artifactId: a.artifactId };
      }),
    );
  }

  return {
    registerProposal,
    proposeDefinition,
    needsOwner,
    propose,
    proposalView,
    applyProposal,
    approvals,
  };
}
