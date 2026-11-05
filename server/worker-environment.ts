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
  type Output,
  type Parsed,
  type WorkerCallName,
  type WorkerCalls,
} from "./protocol.ts";
import type { Runtime } from "./runtime.ts";
import type { Terminals } from "./terminal.ts";
import type { AppCall } from "./app-client.ts";
import type { Environment, Project, Session } from "../shared/types.ts";
import type { OperationOutcome } from "./operations.ts";
import {
  inspectRepository,
  prepareRepositoryRead,
} from "./repository-reader.ts";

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

type Handlers = {
  [K in WorkerCallName]: (
    deps: EnvironmentDeps,
    target: Snapshot,
    input: Parsed<WorkerCalls[K]>,
  ) => Promise<Output<WorkerCalls[K]>>;
};
/** Each short call, compiled against the result the application expects. */
const handlers: Handlers = {
  repositoryInspect: ({ runtime }, { session }, input) =>
    inspectRepository(runtime, session.id, input),
  async configure({ runtime, terminals }, { session }, { definition }) {
    await terminals.close(session.id);
    return environmentReport(await runtime.configure(session.id, definition));
  },
  async prepareManual({ runtime, githubToken }, target) {
    const { state, error } = await runtime.prepareManual(
      target,
      await githubToken(),
    );
    return { ...environmentReport(state), error };
  },
  files: ({ runtime }, { session }, { includeIgnored }) =>
    runtime.files(session.id, includeIgnored ?? false),
  refresh: async ({ runtime }, { session }, { force }) =>
    environmentReport(await runtime.refreshPreview(session.id, force === true)),
  read: ({ runtime }, { session }, { path }) => runtime.read(session.id, path),
  write: ({ runtime }, { session }, { path, content, version }) =>
    runtime.write(session.id, path, content, version),
  diff: ({ runtime }, { session }) => runtime.diff(session.id),
  logs: ({ runtime }, { session }) => runtime.logs(session.id),
  checkpoint: ({ runtime }, { session }, { label }) =>
    runtime.checkpoint(session.id, label),
  restore: async ({ runtime }, { session }, { revision }) =>
    environmentReport(await runtime.restore(session.id, revision)),
  command: ({ runtime }, { session }, { script }) =>
    runtime.exec(session.id, script),
  async interrupt({ interruptSession }, { session }) {
    await interruptSession(session.id);
    return { ok: true };
  },
  async terminalClose({ terminals }, { session }) {
    await terminals.close(session.id);
    return { ok: true };
  },
  async sleep({ runtime }, { session }) {
    const state = await runtime.sleep(session.id);
    return state ? environmentReport(state) : {};
  },
};
const byPath = new Map(
  (Object.keys(workerCalls) as WorkerCallName[]).map((name) => [
    workerCalls[name].path as string,
    name,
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
  const handler = handlers[name] as (
    deps: EnvironmentDeps,
    target: Snapshot,
    input: unknown,
  ) => Promise<unknown>;
  return handler(deps, target, workerCalls[name].input.parse(raw));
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
  await app(
    "operationComplete",
    { leaseToken: lease, ...outcome },
    op.id,
  ).catch((error) =>
    console.error(
      `Could not record operation ${op.id}: ${redact(String(error))}`,
    ),
  );

  async function perform(): Promise<OperationOutcome> {
    const token = await deps.githubToken();
    switch (op.kind) {
      case "repository-read":
        return {
          status: "succeeded",
          result: await prepareRepositoryRead(runtime, op.input, token, op.id),
        };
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
