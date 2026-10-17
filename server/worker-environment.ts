// The worker's side of environment work: short calls the application makes
// for the owner (server/protocol.ts workerCalls), and the long operations it
// claims (operationInputs). The application has already checked who may make
// a call and holds the session for an operation; the worker acts on the
// records it was sent.
import { saveProjectData } from "./data-snapshots.ts";
import { DomainError, redact } from "./domain-error.ts";
import { proveDefinition, proveUnchanged } from "./environment-proof.ts";
import {
  environmentReport,
  operationInputs,
  workerCalls,
  type OperationJob,
  type WorkerCallName,
} from "./protocol.ts";
import type { Runtime } from "./runtime.ts";
import type { Terminals } from "./terminal.ts";
import type { AppCall } from "./app-client.ts";
import type { Environment, Project, Session } from "../shared/types.ts";
import type { OperationOutcome } from "./operations.ts";

export interface EnvironmentDeps {
  runtime: Runtime;
  terminals: Terminals;
  app: AppCall;
  githubToken: () => Promise<string | undefined>;
  /** Stops the session's running agents and waits for them to finish. */
  interruptSession: (id: string) => Promise<void>;
}
export interface Snapshot {
  session: Session;
  environment: Environment;
  project: Project;
}

const byPath = new Map(
  Object.entries(workerCalls).map(([name, c]) => [
    c.path,
    name as WorkerCallName,
  ]),
);

/** A short call from the application. */
export async function operate(
  deps: EnvironmentDeps,
  path: string,
  target: Snapshot,
  raw: unknown,
): Promise<unknown> {
  const name = byPath.get(path);
  if (!name) throw new DomainError("Unsupported environment operation");
  const { runtime, terminals } = deps;
  const id = target.session.id;
  switch (name) {
    case "configure": {
      const input = workerCalls.configure.input.parse(raw);
      await terminals.close(id);
      return environmentReport(await runtime.configure(id, input.definition));
    }
    case "prepareManual": {
      const { state, error } = await runtime.prepareManual(
        target,
        await deps.githubToken(),
      );
      return { ...environmentReport(state), error };
    }
    case "files": {
      const input = workerCalls.files.input.parse(raw);
      return runtime.files(id, input.includeIgnored ?? false);
    }
    case "refresh": {
      const input = workerCalls.refresh.input.parse(raw);
      return environmentReport(
        await runtime.refreshPreview(id, input.force === true),
      );
    }
    case "read":
      return runtime.read(id, workerCalls.read.input.parse(raw).path);
    case "write": {
      const input = workerCalls.write.input.parse(raw);
      return runtime.write(id, input.path, input.content, input.version);
    }
    case "diff":
      return runtime.diff(id);
    case "logs":
      return runtime.logs(id);
    case "checkpoint":
      return runtime.checkpoint(
        id,
        workerCalls.checkpoint.input.parse(raw).label,
      );
    case "restore":
      return runtime.restore(id, workerCalls.restore.input.parse(raw).revision);
    case "command":
      return runtime.exec(id, workerCalls.command.input.parse(raw).script);
    case "interrupt":
      await deps.interruptSession(id);
      return { ok: true };
    case "terminalClose":
      await terminals.close(id);
      return { ok: true };
    case "sleep": {
      const state = await runtime.sleep(id);
      return state ? environmentReport(state) : {};
    }
  }
}

/**
 * Runs a claimed operation, renewing its lease meanwhile, and reports how it
 * went. A lost lease (409) means the application has already given up on it.
 */
export async function runOperation(deps: EnvironmentDeps, job: OperationJob) {
  const { runtime, terminals, app } = deps;
  const op = job.operation;
  const id = job.session.id;
  const lease = op.leaseToken!;
  const renew = setInterval(
    () =>
      void app("operationHeartbeat", { leaseToken: lease }, op.id).catch(
        () => {},
      ),
    20_000,
  );
  let outcome: OperationOutcome;
  try {
    outcome = await perform();
  } catch (error) {
    const state = runtime.state(id);
    outcome = {
      status: "failed",
      error: redact(String(error)).slice(-5000),
      ...(state && { environment: environmentReport(state) }),
    };
  } finally {
    clearInterval(renew);
  }
  await app("operationComplete", { leaseToken: lease, ...outcome }, op.id).catch(
    (error) =>
      console.error(
        `Could not record operation ${op.id}: ${redact(String(error))}`,
      ),
  );

  async function perform(): Promise<OperationOutcome> {
    const token = await deps.githubToken();
    switch (op.kind) {
      case "prepare": {
        const { state, error } = await runtime.prepareChecked(job, token);
        return error
          ? { status: "failed", error, environment: environmentReport(state) }
          : { status: "succeeded", environment: environmentReport(state) };
      }
      // The owner's save: the same proof an agent's save gets, of the
      // definition already configured in the session.
      case "prove": {
        const { definition } = operationInputs.prove.parse(op.input);
        // No shell runs beside the proof, and the code it proves stays as it
        // was asked for: a checkout that changed meanwhile proves nothing.
        await terminals.close(id);
        const { state, proof } = await proveUnchanged(
          () => runtime.workTree(id),
          () =>
            proveDefinition(runtime, job, definition, { apply: false, token }),
        );
        return {
          status: "succeeded",
          environment: {
            ...environmentReport(state),
            error: state.status === "failed" ? proof.error : undefined,
          },
          result: {
            definition,
            superseded: proof.superseded,
            passed: proof.passed,
            step: proof.step,
            exitCode: proof.exitCode,
            error: proof.error,
          },
        };
      }
      case "refresh": {
        const { force } = operationInputs.refresh.parse(op.input);
        return {
          status: "succeeded",
          environment: environmentReport(
            await runtime.refreshPreview(id, force === true),
          ),
        };
      }
      // New volumes take the project's data or seed, then the runtime starts.
      case "reset-data": {
        await terminals.close(id);
        await runtime.sleep(id);
        await runtime.resetData(id);
        const { state, error } = await runtime.prepareChecked(job, token);
        return error
          ? { status: "failed", error, environment: environmentReport(state) }
          : { status: "succeeded", environment: environmentReport(state) };
      }
      case "save-data":
        return {
          status: "succeeded",
          result: await saveProjectData(runtime, id, job.project),
        };
    }
  }
}
