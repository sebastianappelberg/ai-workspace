import { z } from "zod";
import { ensure, redact } from "../domain.ts";
import { canonicalJson } from "../../contract/approvals.ts";
import {
  repositoryPrepareSchema,
  codeToolSchema,
  type repositoryInspectSchema,
  type RepositoryReadSnapshot,
} from "../protocol.ts";
import { idSchema, type Execution, type Session } from "../../shared/types.ts";
import { digest, redactDeep, type WorkspaceHelpers } from "./shared.ts";

export const repositoryActions = [
  "repo_prepare",
  "repo_status",
  "repo_tree",
  "repo_read",
  "repo_search",
  "repo_diff",
] as const;

export function createWorkspaceRepository(helpers: WorkspaceHelpers) {
  const { store, domain, actions } = helpers;

  const connectionKey = () =>
    digest(store.get("meta", "github:credential")?.value ?? "anonymous");

  function readOperation(ws: Session, id: string) {
    const op = store.get("operations", id);
    ensure(
      op && op.kind === "repository-read" && op.sessionId === ws.id,
      "Repository read not found in this Workspace session",
      404,
    );
    const p = domain.project(op.input.projectId as string, ws.ownerId);
    ensure(
      p.sources.some(
        (r) => r.id === op.input.sourceId && r.remote === op.input.remote,
      ) && op.input.connectionKey === connectionKey(),
      "Source configuration or GitHub connection changed; prepare a new read",
      409,
    );
    return { op, p };
  }

  async function repositoryTool(
    ws: Session,
    e: Execution,
    lease: string,
    action: string,
    raw: unknown,
  ) {
    let result: Record<string, unknown>;
    let title = action;
    if (action === "repo_prepare") {
      const b = repositoryPrepareSchema.parse(raw),
        p = domain.project(b.source.projectId, ws.ownerId);
      const r = p.sources.find((r) => r.id === b.source.sourceId);
      ensure(r, "Repository does not belong to this project", 404);
      const input = {
          ...b.source,
          remote: r.remote,
          connectionKey: connectionKey(),
        },
        fingerprint = digest(input);
      result = store.transaction(() => {
        const saved = store.dedupe(
          `repository-read:${ws.id}`,
          b.requestId,
          () => {
            ensure(
              store
                .all("operations", {
                  sessionId: ws.id,
                  status: ["queued", "running"],
                })
                .filter((o) => o.kind === "repository-read").length < 8,
              "Too many pending repository reads",
              429,
            );
            const op = domain.operations.request(ws, "repository-read", input);
            return { fingerprint, operationId: op.id };
          },
        );
        ensure(
          saved.fingerprint === fingerprint,
          "Read requestId already used for a different source",
          409,
        );
        return {
          operationId: saved.operationId,
          status: store.require("operations", saved.operationId).status,
        };
      });
      title = `repo_prepare ${p.name} / ${r.name}`;
    } else if (action === "repo_status") {
      const b = z.object({ operationId: idSchema }).strict().parse(raw),
        { op } = readOperation(ws, b.operationId);
      const snapshot = op.result as RepositoryReadSnapshot | undefined;
      result = {
        operationId: op.id,
        status: op.status,
        ...(op.error && { error: op.error }),
        ...(op.status === "succeeded" &&
          snapshot && {
            status: "ready",
            readId: op.id,
            provenance: {
              projectId: snapshot.projectId,
              sourceId: snapshot.sourceId,
              commitSha: snapshot.commitSha,
              rootTreeSha: snapshot.rootTreeSha,
              fetchedAt: snapshot.fetchedAt,
              immutable: true,
            },
          }),
      };
    } else {
      const b = codeToolSchema.parse({
        ...z.record(z.string(), z.unknown()).parse(raw),
        action: action.replace("repo_", ""),
      });
      const { source, ...query } = b;
      let target: Session,
        workerSource: z.input<typeof repositoryInspectSchema>["source"],
        identity: Record<string, unknown>;
      if (source.kind === "session") {
        target = domain.session(source.sessionId, ws.ownerId);
        if (source.revision)
          ensure(
            source.revision ===
              store.require("environments", target.id).baseRevision ||
              store
                .all("checkpoints", { sessionId: target.id })
                .some((c) => c.revision === source.revision),
            "Select a recorded revision in this session",
            403,
          );
        workerSource = { kind: "session", revision: source.revision };
        identity = {
          projectId: target.projectId,
          sessionId: target.id,
          sourceId: target.sourceId,
        };
      } else {
        const { op, p } = readOperation(ws, source.readId);
        ensure(
          op.status === "succeeded" && op.result,
          "Repository read is not ready",
          409,
        );
        const snapshot = op.result as RepositoryReadSnapshot;
        target = ws;
        workerSource = {
          kind: "repository",
          remote: snapshot.remote,
          commitSha: snapshot.commitSha,
          rootTreeSha: snapshot.rootTreeSha,
          fetchedAt: snapshot.fetchedAt,
          readId: op.id,
        };
        identity = { projectId: p.id, sourceId: snapshot.sourceId };
      }
      const value = await actions.call(target, "repositoryInspect", {
        source: workerSource,
        query,
      });
      domain.leased(e.id, lease);
      if (source.kind === "repository") readOperation(ws, source.readId);
      else domain.session(source.sessionId, ws.ownerId);
      result = {
        ...value,
        provenance: { ...(value.provenance as object), ...identity },
      };
      title = `${action} ${String(identity.sessionId ?? identity.sourceId)} ${query.path}`;
    }
    const safe = redactDeep(result) as Record<string, unknown>;
    if (canonicalJson(safe) !== canonicalJson(result)) safe.redacted = true;
    domain.heartbeat(e.id, lease, undefined, undefined, [
      { kind: "tool", title: redact(title).slice(0, 500) },
    ]);
    return safe;
  }

  return { repositoryTool };
}
