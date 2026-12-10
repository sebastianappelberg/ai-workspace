import { createHash } from "node:crypto";
import { canonicalJson } from "../../contract/approvals.ts";
import { ensure } from "../../contract/errors.ts";
import {
  artifactWriteSchema,
  type ArtifactContent,
  type ArtifactWrite,
} from "../../shared/artifacts.ts";
import type { Artifact, Session } from "../../shared/types.ts";
import { entity, type Store } from "../store.ts";
import { leased, redactArtifact } from "./helpers.ts";
import type { ArtifactInput, CheckpointInput } from "./types.ts";

export interface ArtifactsHost {
  registerProposal(artifact: Artifact, raw: string): string | void;
}

export function createArtifacts(store: Store, host: ArtifactsHost) {
  // A checkpoint marks a distinct code state. Recording the revision the
  // latest checkpoint already marks would only repeat it in the history.
  function checkpoint(s: Session, input: CheckpointInput) {
    return store.transaction(() => {
      const latest = store.recent("checkpoints", s.id, 1)[0];
      if (latest?.revision === input.revision) return latest;
      const cp = store.put("checkpoints", {
        ...entity(),
        ...input,
        projectId: s.projectId,
        sessionId: s.id,
      });
      store.event("checkpoint.created", cp, s.projectId, s.id);
      return cp;
    });
  }

  /** Trusted producer: omit artifactId to create, pass it explicitly to append. */
  function artifact(s: Session, input: ArtifactInput) {
    return store.transaction(() => {
      const previous =
        input.artifactId && store.latestArtifactVersion(s.id, input.artifactId);
      ensure(
        !input.artifactId || previous,
        "Artifact not found in this session",
        404,
      );
      ensure(
        !previous || previous.kind === input.kind,
        "An artifact's kind cannot change",
        409,
      );
      const identity = entity();
      let a = store.put("artifacts", {
        ...identity,
        ...input,
        artifactId: previous ? previous.artifactId : identity.id,
        content:
          input.kind === "attachment" ? input.content : redactArtifact(input),
        projectId: s.projectId,
        sessionId: s.id,
        version: previous ? previous.version + 1 : 1,
      });
      const publicContent = host.registerProposal(a, input.content);
      if (publicContent !== undefined)
        a = store.put("artifacts", { ...a, content: publicContent });
      const current = store.require("sessions", s.id);
      store.put("sessions", {
        ...current,
        panelRevision: current.panelRevision + 1,
      });
      store.event(
        "artifact.created",
        {
          id: a.id,
          artifactId: a.artifactId,
          kind: a.kind,
          name: a.name,
          version: a.version,
          revision: a.revision,
        },
        s.projectId,
        s.id,
      );
      return a;
    });
  }

  /** System producers own explicit streams independent of display titles. */
  function systemArtifact(
    s: Session,
    stream: string,
    input: ArtifactContent & { executionId?: string },
  ) {
    return store.transaction(() =>
      artifact(s, {
        ...input,
        stream,
        artifactId: store.latestArtifactStream(s.id, stream)?.artifactId,
      }),
    );
  }

  function publishArtifact(
    executionId: string,
    leaseToken: string,
    raw: ArtifactWrite,
  ) {
    const input = artifactWriteSchema.parse(raw);
    const fingerprint = createHash("sha256")
      .update(canonicalJson(input))
      .digest("hex");
    return store.transaction(() => {
      const e = leased(store, executionId, leaseToken);
      const s = store.require("sessions", e.sessionId);
      ensure(
        s.activeExecutionId === e.id && s.writer === "agent",
        "Only the active session writer can publish artifacts",
        409,
      );
      const saved = store.dedupe(`artifact:${e.id}`, input.requestId, () => {
        const { action, requestId, ...body } = input;
        const previous =
          input.action === "update" &&
          store.latestArtifactVersion(s.id, input.artifactId);
        if (input.action === "update") {
          ensure(previous, "Artifact not found in this session", 404);
          ensure(
            previous.id === input.expectedVersionId,
            "Artifact changed; read the latest version and reconcile before updating",
            409,
          );
          ensure(
            !previous.stream &&
              !["attachment", "review", "summary", "diff"].includes(
                previous.kind,
              ),
            "Trusted evidence cannot be revised by the agent",
            403,
          );
        }
        const a = artifact(s, {
          kind: body.kind,
          name: body.name ?? (previous ? previous.name : ""),
          content: body.content,
          mime: body.mime,
          revision: body.revision,
          ...(input.action === "update" && { artifactId: input.artifactId }),
          executionId: e.id,
        });
        return {
          fingerprint,
          result: {
            artifactId: a.artifactId,
            id: a.id,
            version: a.version,
            name: a.name,
          },
        };
      });
      ensure(
        saved.fingerprint === fingerprint,
        "Publication requestId was already used for different content",
        409,
      );
      return saved.result;
    });
  }

  return { checkpoint, artifact, systemArtifact, publishArtifact };
}

export type Artifacts = ReturnType<typeof createArtifacts>;
