// The session tools an agent calls with its short-lived capability
// (docs/agent-interface.md). Each request is one shape of toolSchema; what a
// tool changes about the turn is saved in the turn's state at once.
import type { Runtime } from "./runtime.ts";
import type { AppCall } from "./app-client.ts";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import {
  flaggable,
  proofRefusal,
  proveDefinition,
  validationRecord,
  type Attempt,
  type Proof,
} from "./environment-proof.ts";
import {
  environmentReport,
  needsOwnerReasonLimit,
  type ToolRequest,
} from "./protocol.ts";
import { landedReport } from "./follow-main.ts";
import { artifactName } from "./artifact-names.ts";
import { saveProjectDefinition, type ActiveTurn } from "./turn.ts";

const firstLine = (text: string) => text.trim().split("\n", 1)[0].slice(0, 300);

export interface ToolResult {
  status?: 200 | 422;
  body: unknown;
}

export async function runTool(
  runtime: Runtime,
  app: AppCall,
  active: ActiveTurn,
  b: ToolRequest,
): Promise<ToolResult> {
  const { job, turn, record } = active;
  const e = job.execution,
    s = job.session,
    lease = e.leaseToken!;
  // Every call first confirms the turn still holds its lease.
  const state = await app("context", { leaseToken: lease }, e.id);
  switch (b.operation) {
    case "diagnostics":
      return { body: state };
    case "wait_preview":
      ensure(
        !s.orchestrate,
        "Orchestration sessions have no preview; use a sub-session",
        409,
      );
      return {
        body: environmentReport(await runtime.waitForPreview(s.id)),
      };
    case "logs":
      return { body: await runtime.logs(s.id) };
    case "diff":
      return { body: await runtime.diff(s.id) };
    case "artifact":
      return {
        body: await app(
          b.artifact.action === "list" || b.artifact.action === "read"
            ? "artifacts"
            : "evidence",
          { leaseToken: lease, artifact: b.artifact },
          e.id,
        ),
      };
    case "resolve_conflicts": {
      const integration =
        e.kind === "integration" && job.delivery?.mode === "merge_main";
      // A Build turn, a draft PR's resolving step, or a main integration
      // that owns a conflicted update to main (saved in its turn state when
      // its safe point found it).
      const update =
        (e.kind === "turn" ||
          (e.kind === "repair" && job.follow?.code === "resolve") ||
          integration) &&
        turn.state.update?.status === "conflicted"
          ? turn.state.update
          : undefined;
      ensure(
        (update || integration) &&
          e.editable &&
          !state.session.readOnly &&
          state.session.writer === "agent" &&
          state.session.activeExecutionId === e.id,
        "Only the active main integration, or a Build turn updating to main, can resolve conflicts",
        409,
      );
      const resolved = await runtime.resolveMergeConflicts(s.id, b.paths);
      if (!update || resolved.conflicts.length) return { body: resolved };
      // The update lands as its own checkpoint, apart from the owner's
      // request; changed dependencies rerun setup.
      const landed = await runtime.finishUpdate(
        s.id,
        update.branch,
        update,
        update.conflicts ?? b.paths,
      );
      if (!landed) return { body: resolved };
      await app(
        "evidence",
        {
          leaseToken: lease,
          environment: environmentReport(runtime.state(s.id)!),
          follow: landedReport(s.sourceId ?? "", landed),
        },
        e.id,
      );
      await turn.save({
        update: { ...update, status: "done", conflicts: [] },
      });
      record({ kind: "event", title: landed.label });
      const main = job.delivery?.mainRevision;
      if (!integration || !main)
        return { body: { ...resolved, committed: landed } };
      // The integration's own merge of the main it read follows the update.
      const branch = job.delivery!.baseBranch ?? update.branch;
      const merged = await runtime.mergeMain(s.id, main, branch);
      job.delivery = { ...job.delivery!, conflictPaths: merged.conflicts };
      await app(
        "evidence",
        {
          leaseToken: lease,
          integration: {
            mainRevision: merged.mainRevision,
            conflictPaths: merged.conflicts,
            ...(job.delivery!.baseBranch && {
              baseBranch: job.delivery!.baseBranch,
            }),
          },
        },
        e.id,
      );
      record({
        kind: "event",
        title: merged.conflicts.length
          ? `Merging ${branch} ${main.slice(0, 7)} conflicts in ${merged.conflicts.length} file${merged.conflicts.length === 1 ? "" : "s"}`
          : `Merged ${branch} ${main.slice(0, 7)}`,
      });
      return {
        body: {
          conflicts: merged.conflicts,
          committed: landed,
          integrated: {
            mainRevision: merged.mainRevision,
            conflicts: merged.conflicts,
          },
        },
      };
    }
    // Workspace sessions read and act on the owner's other projects; the
    // application checks the lease, the action and the turn's permissions.
    case "connection_catalogue":
    case "connection_read":
      return {
        body: await app("projectRead", { leaseToken: lease, tool: b }, e.id),
      };
    case "workspace":
      return {
        body: await app(
          "workspace",
          { leaseToken: lease, action: b.action, input: b.input },
          e.id,
        ),
      };
    // Sub-sessions of a project session; the application checks the lease,
    // the tree and the turn's permissions. Changes join the turn's activity.
    case "sessions": {
      const out = await app(
        "sessions",
        { leaseToken: lease, action: b.action, input: b.input },
        e.id,
      );
      if (out.title) record({ kind: "event", title: out.title });
      return { body: out.result };
    }
    case "operations_url":
      return {
        body: await app(
          "operationsUrl",
          { leaseToken: lease, url: b.url },
          e.id,
        ),
      };
    case "commit_message":
      ensure(e.editable, "Only a writable turn changes code", 409);
      await turn.save({ commitMessage: b.message.replace(/\s+/g, " ") });
      return { body: { ok: true } };
    case "summary":
      ensure(e.editable, "Only a writable turn changes code", 409);
      await turn.save({ summary: b.content });
      return { body: { ok: true } };
    case "needs_owner": {
      ensure(
        e.kind !== "review",
        "A review reports through its verdict; put owner questions in its notes",
        409,
      );
      // Masking can lengthen the text past what the saved state allows.
      const reason =
        b.reason && redact(b.reason).slice(0, needsOwnerReasonLimit);
      await turn.save({
        needsOwner: { needed: b.needed, ...(reason && { reason }) },
      });
      if (b.needed)
        record({
          kind: "event",
          title: `Needs the owner${reason ? `: ${firstLine(reason)}` : ""}`,
        });
      return { body: { ok: true } };
    }
    case "messages":
      return {
        body: await app(
          "messages",
          { leaseToken: lease, offset: b.offset, limit: b.limit },
          e.id,
        ),
      };
  }
  // The remaining tools change or run the environment.
  ensure(
    e.editable && !state.session.readOnly && state.session.writer === "agent",
    "This execution does not hold a writable session capability",
    409,
  );
  if (b.operation === "validate") {
    const run = await runtime.validate(s.id);
    record({
      kind:
        run.status === "failed" || run.status === "timed_out"
          ? "error"
          : "output",
      title: `Test command ${run.status.replace("_", " ")}${run.cached ? " (reused passing result)" : ""}`,
      detail:
        `$ ${runtime.state(s.id)?.definition.test ?? ""}\n${run.output}`.slice(
          -50_000,
        ),
    });
    return { body: run };
  }
  if (b.operation === "command") {
    const result = await runtime.exec(s.id, b.command);
    // Command output is part of the turn's work, not a result to keep.
    record({
      kind: result.code === 0 ? "output" : "error",
      title: `Command exited with code ${result.code}: ${firstLine(b.command)}`,
      detail: `$ ${b.command}\n${result.output}`.slice(-50_000),
    });
    return { body: result };
  }
  // The Workspace has no application; its environment changes only through
  // the owner, never from its own agent.
  ensure(
    !state.project.scope,
    "Workspace sessions have no environment to change; act on other sessions with the workspace operation",
    409,
  );
  ensure(!b.flag || b.definition, "Flag a definition: pass it with flag", 400);
  const attempts = turn.attempts;
  if (b.definition) {
    const refusal = proofRefusal(attempts, !!b.flag);
    ensure(!refusal, refusal!, 409);
  }
  const target = {
    session: state.session,
    environment: state.environment,
    project: state.project,
  };
  // A retry without a definition prepares again; saving one also proves its test.
  const { state: result, proof } = b.definition
    ? await proveDefinition(runtime, target, b.definition, {
        phase: (title, detail) => record({ kind: "event", title, detail }),
      })
    : await runtime
        .configure(
          s.id,
          runtime.state(s.id)?.definition ?? state.environment.definition,
        )
        .then(async () => {
          const prepared = await runtime.prepareChecked(
            target,
            undefined,
            undefined,
            // An explicit retry gets the full wait even after an earlier timeout.
            { fullPreviewWait: true },
          );
          return {
            state: prepared.state,
            proof: { passed: !prepared.error, error: prepared.error } as Proof,
          };
        });
  const error = result.status === "failed" ? proof.error : undefined;
  await app(
    "evidence",
    { leaseToken: lease, environment: { ...environmentReport(result), error } },
    e.id,
  );
  if (!b.definition) {
    if (proof.error)
      return { status: 422, body: { ...environmentReport(result), error } };
    return { body: { ...environmentReport(result), savedToProject: false } };
  }
  const attempt: Attempt = { definition: result.definition, proof };
  attempts.push(attempt);
  await turn.saveAttempts(attempts);
  const proved =
    (proof.step === "testBeforeMerge" && result.definition.testBeforeMerge) ||
    result.definition.test;
  if (proof.validation && proof.validation.status !== "skipped")
    await app(
      "evidence",
      {
        leaseToken: lease,
        systemArtifact: {
          stream: `environment-validation:${proved.slice(0, 200 - "Environment validation: ".length)}`,
          kind: "test",
          name: artifactName(proved, {
            prefix: "Environment validation: ",
            fallback: "test command",
          }),
          mime: "text/plain",
          content: `Exit code: ${proof.validation.code}${proof.validation.cached ? " (reused passing result)" : ""}\n${proof.validation.output}`,
        },
      },
      e.id,
    );
  const flagged = !proof.passed && !!b.flag && flaggable(proof);
  if (!proof.passed && !flagged)
    return {
      status: 422,
      body: {
        ...environmentReport(result),
        error: proof.error,
        step: proof.step,
        exitCode: proof.exitCode,
        savedToProject: false,
        next:
          b.flag && !flaggable(proof)
            ? "Only a definition whose setup and start succeed can be flagged. The project keeps its definition; fix setup or start, or explain what is needed."
            : "Not saved. The definition stays applied to this session. Fix the cause and call environment again; if only the test command fails and you cannot fix it, call environment with the definition and flag:{reason}.",
      },
    };
  // Only a definition that prepared and passed its test, or that the agent
  // flagged after trying to fix it, becomes the project default.
  attempt.saved = await saveProjectDefinition(
    app,
    job,
    result,
    validationRecord(proof, "agent", result.revision, b.flag?.reason),
  );
  await turn.saveAttempts(attempts);
  return {
    body: {
      ...environmentReport(result),
      savedToProject: !attempt.saved?.proposal,
      ...(attempt.saved?.proposal && { proposal: attempt.saved.proposal }),
      validation: attempt.saved,
    },
  };
}
