// Long environment operations the owner requests (prepare, prove, rebuild,
// reset and save data). The application records the request and answers at
// once; the worker claims it under a lease like a turn and reports the result,
// which is applied here. While one is open, its session takes no other work.
import { Store, entity, now } from "./store.ts";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import { canonicalJson } from "../contract/approvals.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  requireLease,
  renewLease,
} from "./leases.ts";
import type { EnvironmentReport } from "./protocol.ts";
import { repositoryReadSnapshotSchema } from "./protocol.ts";
import type {
  DefinitionValidation,
  Environment,
  EnvironmentDefinition,
  Execution,
  FollowJob,
  Message,
  Operation,
  ProjectData,
  Session,
} from "../shared/types.ts";

/** The narrow host operations this module delegates to Domain. */
export interface OperationsHost {
  followFor(s: Session, point: "turn" | "wake", e?: Execution): FollowJob;
  markDefinition(
    s: Session,
    definition: unknown,
    by: "owner" | "agent",
    also?: Partial<Environment>,
  ): void;
  systemMessage(
    s: Session,
    content: string,
    intent: Message["intent"],
  ): Message;
  enqueue(s: Session, m: Message, kind: Execution["kind"]): unknown;
}

/** Asks the session's agent to fix a definition the owner could not save. */
function ownerProofFailure(
  definition: EnvironmentDefinition,
  validation: DefinitionValidation,
) {
  return `The owner saved this session's environment definition to the project, but its validation failed${validation.step ? ` at ${validation.step}` : ""}${validation.exitCode !== undefined ? ` (exit code ${validation.exitCode})` : ""}, so the project keeps its previous definition.\n\nDefinition:\n${JSON.stringify(definition, null, 2)}\n\nFailure:\n${validation.output ?? "No output was recorded."}\n\nFix it now: repair the code, or adjust the definition and save it with operation environment, which saves it to the project only when setup, start and the test command pass. If only the test command still fails and you cannot fix it, call environment with the definition and flag:{reason}. If you cannot fix it, say what is needed and end with a concise question for the owner.`;
}

/** What a proof reports, beside the environment it left. */
interface ProofReport {
  definition?: EnvironmentDefinition;
  superseded?: boolean;
  passed: boolean;
  step?: DefinitionValidation["step"];
  exitCode?: number;
  error?: string;
}
export interface OperationOutcome {
  status: "succeeded" | "failed";
  environment?: EnvironmentReport;
  result?: unknown;
  error?: string;
}

const busy: Record<Operation["kind"], string> = {
  "repository-read": "The repository is being fetched",
  prove: "The environment definition is being validated; wait for it to finish",
  prepare: "The environment is being prepared; wait for it to finish",
  refresh: "The preview is being rebuilt; wait for it to finish",
  "reset-data": "The session's data is being reset; wait for it to finish",
  "save-data": "The session's data is being saved; wait for it to finish",
};
/** Whether the session's writer allows the operation to run now. */
function allowed(kind: Operation["kind"], s: Session) {
  switch (kind) {
    case "repository-read":
      return true;
    case "prepare":
    case "prove":
      return (
        !s.activeExecutionId && s.writer !== "agent" && s.writer !== "delivery"
      );
    case "refresh":
      return !s.activeExecutionId && (!s.writer || s.writer === "owner");
    case "reset-data":
      return !s.activeExecutionId && !s.writer;
    // Data is copied during a brief pause, beside a running turn too.
    case "save-data":
      return s.writer !== "delivery";
  }
}

export function createOperations(store: Store, domain: OperationsHost) {
  const configuring = new Set<string>();
  const isConfiguring = (sessionId: string) => configuring.has(sessionId);
  function beginConfigure(sessionId: string) {
    ensure(
      !configuring.has(sessionId),
      "The environment is being configured; wait for it to finish",
      409,
    );
    configuring.add(sessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      configuring.delete(sessionId);
    };
  }
  const env = (id: string) => store.require("environments", id);
  function open(sessionId: string): Operation | undefined {
    for (const status of ["running", "queued"] as const) {
      const op = store
        .all("operations", { sessionId, status })
        .find((op) => op.kind !== "repository-read");
      if (op) return op;
    }
  }
  /** Refuses another change to the session while an operation is open. */
  function ensureIdle(s: Session) {
    ensure(
      !configuring.has(s.id),
      "The environment is being configured; wait for it to finish",
      409,
    );
    const op = open(s.id);
    ensure(!op, op ? busy[op.kind] : "", 409);
  }
  /**
   * Records the owner's request. The caller has checked who may ask; the
   * session's writer is checked again when the worker claims it.
   */
  function request(
    s: Session,
    kind: Operation["kind"],
    input: Record<string, unknown> = {},
    /** Chosen by a caller that must recognise it even if the answer is lost. */
    id?: string,
  ) {
    return store.transaction(() => {
      ensure(
        !id || !store.get("operations", id),
        "This operation was already requested",
        409,
      );
      const current = store.require("sessions", s.id);
      ensure(
        kind === "repository-read" || !current.orchestrate,
        "Orchestration sessions have no runtime, preview, or data; use a sub-session",
        409,
      );
      ensureIdle(current);
      ensure(
        allowed(kind, current),
        kind === "refresh"
          ? "Stop active work before rebuilding preview"
          : kind === "reset-data"
            ? "Pause active work and release manual control first"
            : "Stop active work before preparing the environment",
        409,
      );
      const op = store.put("operations", {
        ...entity(id),
        projectId: s.projectId,
        sessionId: s.id,
        kind,
        input,
        status: "queued",
      });
      if (kind === "repository-read") {
        store.event(
          "operation.requested",
          { id: op.id, kind },
          s.projectId,
          s.id,
        );
        return op;
      }
      const e = env(s.id);
      store.put("environments", {
        ...e,
        // Preparing and proving restart the runtime; the others keep it.
        ...((kind === "prepare" ||
          kind === "prove" ||
          kind === "reset-data") && {
          status: "preparing" as const,
          error: undefined,
        }),
        ...(kind === "prove" && {
          validation: {
            status: "running" as const,
            id: op.id,
            by: "owner" as const,
            at: now(),
          },
        }),
        operation: { id: op.id, kind, status: "queued" },
      });
      store.event(
        "operation.requested",
        { id: s.id, operation: op.id, kind },
        s.projectId,
        s.id,
      );
      return op;
    });
  }
  /** The oldest queued operation whose session is free to run it. */
  function claim() {
    for (const op of store.all("operations", { status: "queued" })) {
      const s = store.require("sessions", op.sessionId);
      if (op.kind === "repository-read") {
        if (
          store
            .all("operations", { status: "running" })
            .filter((x) => x.kind === "repository-read").length >= 2
        )
          continue;
        const p = store.get("projects", op.input.projectId as string);
        if (
          !p ||
          p.ownerId !== s.ownerId ||
          !p.sources.some(
            (r) => r.id === op.input.sourceId && r.remote === op.input.remote,
          )
        ) {
          finish(op, {
            status: "failed",
            error: "Repository configuration changed; prepare a new read",
          });
          continue;
        }
      }
      if (op.kind !== "repository-read" && configuring.has(op.sessionId))
        continue;
      if (op.kind !== "repository-read" && s.orchestrate) {
        finish(op, {
          status: "failed",
          error: "Orchestration sessions have no runtime, preview, or data",
        });
        continue;
      }
      if (!allowed(op.kind, s)) {
        // The session changed hands since the request: tell the owner.
        if (
          s.writer === "agent" ||
          s.writer === "delivery" ||
          s.activeExecutionId
        )
          continue;
        finish(op, {
          status: "failed",
          error: busy[op.kind].replace(
            /;.*/,
            " was refused: the session is busy",
          ),
        });
        continue;
      }
      const claimed = store.put("operations", {
        ...op,
        status: "running",
        ...grantLease(),
      });
      if (op.kind !== "repository-read")
        store.put("environments", {
          ...env(op.sessionId),
          operation: { id: op.id, kind: op.kind, status: "running" },
        });
      store.event(
        "operation.started",
        { id: op.id },
        op.projectId,
        op.sessionId,
      );
      // Waking the environment is a safe point to follow the default branch.
      const follow =
        op.kind === "prepare" || op.kind === "reset-data"
          ? domain.followFor(s, "wake")
          : undefined;
      return {
        operation: claimed,
        session: s,
        project: store.require("projects", op.projectId),
        environment: env(op.sessionId),
        ...(follow && { follow }),
      };
    }
  }
  function heartbeat(id: string, token: string) {
    return store.transaction(() => {
      const op = store.require("operations", id);
      requireLease(op, token, "Operation");
      store.put("operations", { ...op, ...renewLease() });
      return { ok: true as const };
    });
  }
  function complete(id: string, token: string, outcome: OperationOutcome) {
    return store.transaction(() => {
      const op = store.require("operations", id);
      ensure(
        op.status === "running",
        "Operation lease is no longer valid",
        409,
      );
      requireLease(op, token, "Operation");
      if (op.kind === "repository-read" && outcome.status === "succeeded") {
        const result = repositoryReadSnapshotSchema.parse(outcome.result);
        ensure(
          result.projectId === op.input.projectId &&
            result.sourceId === op.input.sourceId &&
            result.remote === op.input.remote,
          "Repository read result does not match its source",
          409,
        );
        outcome = { ...outcome, result };
      }
      finish(op, outcome);
      return { ok: true as const };
    });
  }
  /** Operations whose worker stopped renewing them fail; nothing retries them. */
  function recover() {
    for (const op of store.all("operations", { status: "running" }))
      if (leaseExpired(op))
        finish(op, {
          status: "failed",
          error:
            op.kind === "prove"
              ? "Validation was interrupted before it finished. Save the definition again."
              : "The worker stopped before the operation finished. Try again.",
        });
  }

  /** Applies an operation's outcome to the session, its environment and project. */
  function finish(op: Operation, outcome: OperationOutcome) {
    const error = outcome.error && redact(outcome.error).slice(-5000);
    store.put("operations", {
      ...op,
      ...releasedLease,
      status: outcome.status,
      error,
      result: outcome.result,
    });
    if (op.kind === "repository-read") {
      store.event(
        "operation.completed",
        { id: op.id, status: outcome.status },
        op.projectId,
        op.sessionId,
      );
      return;
    }
    const s = store.require("sessions", op.sessionId);
    const current = env(s.id);
    const reported: Partial<EnvironmentReport> = outcome.environment
      ? {
          ...outcome.environment,
          error: outcome.environment.error && redact(outcome.environment.error),
        }
      : {};
    // A failed rebuild or data save keeps the environment as it runs.
    const keeps = op.kind === "refresh" || op.kind === "save-data";
    store.put("environments", {
      ...current,
      ...reported,
      ...(outcome.status === "failed" && !keeps
        ? { status: "failed" as const, error: error ?? reported.error }
        : {}),
      id: s.id,
      sessionId: s.id,
      projectId: s.projectId,
      lastUsedAt: now(),
      operation: {
        id: op.id,
        kind: op.kind,
        status: outcome.status,
        ...(error && { error }),
      },
    });
    if (op.kind === "prove") finishProof(op, s, outcome);
    if (op.kind === "save-data" && outcome.status === "succeeded")
      saveData(
        s,
        outcome.result as Required<Omit<ProjectData, "promoteOnMerge">>,
      );
    store.event(
      outcome.status === "failed"
        ? "environment.failed"
        : "environment.updated",
      { id: s.id, operation: op.id, status: outcome.status },
      s.projectId,
      s.id,
    );
  }

  function saveData(
    s: Session,
    saved: Required<Omit<ProjectData, "promoteOnMerge">>,
  ) {
    const p = store.require("projects", s.projectId);
    store.put("projects", { ...p, data: { ...p.data, ...saved } });
    store.event("project.updated", { id: p.id }, p.id);
  }

  /**
   * The owner's save of a session's definition to the project. Only a passing
   * proof of the session's current definition replaces the project's default,
   * and only if nobody saved a newer default meanwhile; a failing one starts a
   * Build turn whose agent fixes it.
   */
  function finishProof(op: Operation, s: Session, outcome: OperationOutcome) {
    const definition = op.input.definition as EnvironmentDefinition;
    const base = op.input.base as string;
    const environment = env(s.id);
    // Only the latest proof of the session's current definition may finish.
    if (
      environment.validation?.id !== op.id ||
      canonicalJson(environment.definition) !== canonicalJson(definition)
    )
      return;
    const record = (validation: DefinitionValidation) =>
      store.put("environments", {
        ...env(s.id),
        validation: { ...validation, id: op.id },
      });
    const proof = outcome.result as ProofReport | undefined;
    if (outcome.status === "failed" || !proof)
      return record({
        status: "failed",
        output: (outcome.error ?? "Validation failed").slice(-2000),
        by: "owner",
        at: now(),
      });
    if (
      proof.superseded ||
      !proof.definition ||
      canonicalJson(proof.definition) !== canonicalJson(definition)
    )
      return record({
        status: "failed",
        output: redact(
          proof.error ??
            "The session's definition changed while it was being validated, so nothing was saved. Save it again.",
        ).slice(-2000),
        by: "owner",
        at: now(),
      });
    const revision = outcome.environment?.revision;
    const validation: DefinitionValidation = {
      status: proof.passed ? "passed" : "failed",
      ...(proof.step && { step: proof.step }),
      ...(proof.exitCode !== undefined && { exitCode: proof.exitCode }),
      ...(proof.error && { output: redact(proof.error).slice(-2000) }),
      by: "owner",
      ...(revision && { revision }),
      at: now(),
    };
    const p = store.require("projects", s.projectId);
    if (proof.passed && canonicalJson(p.definition) !== base)
      return record({
        ...validation,
        status: "failed",
        output:
          "It passed, but the project's definition changed while it was being validated, so it was not saved over the newer one. Save it again to replace it.",
      });
    record(validation);
    if (proof.passed) {
      store.put("projects", {
        ...p,
        definition,
        tuned: {
          by: "owner",
          at: now(),
          sessionId: s.id,
          ...(revision && { revision }),
          validation: { ...validation, id: op.id },
        },
      });
      store.event("project.updated", { id: p.id }, p.id);
      domain.markDefinition(s, definition, "owner");
      return;
    }
    const session = store.require("sessions", s.id);
    if (!session.readOnly && !session.archivedAt && !session.orchestrate)
      domain.enqueue(
        session,
        domain.systemMessage(
          session,
          ownerProofFailure(definition, validation),
          "edit",
        ),
        "turn",
      );
  }

  return {
    open,
    isConfiguring,
    beginConfigure,
    ensureIdle,
    request,
    claim,
    heartbeat,
    complete,
    recover,
  };
}
export type Operations = ReturnType<typeof createOperations>;
