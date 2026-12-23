// The worker's side of environment work: short calls the application makes
// for the owner (server/protocol.ts workerCalls), and the long operations it
// claims (operationInputs). The application has already checked who may make
// a call and holds the session for an operation; the worker acts on the
// records it was sent.
import { setTimeout as delay } from "node:timers/promises";
import { saveProjectData } from "./data-snapshots.ts";
import { DomainError } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import { proveDefinition, proveUnchanged } from "./environment-proof.ts";
import { followMain, recoveryFollow } from "./follow-main.ts";
import {
  environmentReport,
  type FollowReport,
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
import {
  sessionSource,
  type AccessProvider,
  type SourceTransport,
} from "./sources.ts";

export interface EnvironmentDeps {
  runtime: Runtime;
  terminals: Terminals;
  app: AppCall;
  /** Access to a project's source, which the application answers. */
  access: AccessProvider;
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
  async prepareManual({ runtime, access }, target) {
    const source = sessionSource(
      runtime,
      target.project,
      target.session.sourceId,
      access,
    );
    // Manual control is granted only after this returns. An update an
    // interruption left unfinished is recovered now, before the owner
    // edits: under manual control nothing may reset the checkout.
    const recovery = recoveryFollow(
      runtime,
      { ...target.session, writer: null },
      undefined,
    );
    const follow = recovery
      ? (
          await followMain(runtime, { ...target, follow: recovery }, source, {
            point: "wake",
          })
        ).report
      : undefined;
    // An update still waiting on its conflicts is stable: nothing finishing
    // it later resets the checkout, so the owner may edit (and resolve)
    // them. Anything else left over could not be settled.
    const id = target.session.id;
    if (
      runtime.savedUpdate(id) &&
      !((await runtime.pendingFollow(id)) && (await runtime.merging(id)))
    )
      throw new DomainError(
        "An interrupted update to main could not be finished; retry manual control",
        409,
      );
    const { state, error } = await runtime.prepareManual(target, source);
    // What the recovery did (a landed update's checkpoint, the moved base)
    // is recorded like any safe point's report.
    return { ...environmentReport(state), error, ...(follow && { follow }) };
  },
  files: ({ runtime }, { session }, { includeIgnored }) =>
    runtime.files(session.id, includeIgnored ?? false),
  refresh: async ({ runtime }, { session }, { force }) =>
    environmentReport(await runtime.refreshPreview(session.id, force === true)),
  read: ({ runtime }, { session }, { path }) => runtime.read(session.id, path),
  write: ({ runtime }, { session }, { path, content, version }) =>
    runtime.write(session.id, path, content, version),
  diff: ({ runtime }, { session }, { delivered }) =>
    runtime.diff(session.id, delivered),
  logs: ({ runtime }, { session }) => runtime.logs(session.id),
  checkpoint: ({ runtime }, { session }, { label }) =>
    runtime.checkpoint(session.id, label),
  restore: async ({ runtime }, { session }, { revision, baseRevision }) =>
    environmentReport(
      await runtime.restore(session.id, revision, baseRevision),
    ),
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
  async startPreview({ runtime }, { session }, { retry }) {
    return {
      waiting: await Promise.race([
        runtime.openPreview(session.id, retry === true).then(() => false),
        delay(1000, true),
      ]),
    };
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
  let follow: FollowReport | undefined;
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
    { leaseToken: lease, ...outcome, ...(follow && { follow }) },
    op.id,
  ).catch((error) =>
    console.error(
      `Could not record operation ${op.id}: ${redact(String(error))}`,
    ),
  );

  /** A wake follows the default branch first; conflicts wait for a Build turn. */
  async function wake(source: SourceTransport | undefined) {
    const policy =
      job.follow && job.follow.code !== "skip"
        ? job.follow
        : recoveryFollow(runtime, job.session, job.follow);
    if (!policy) return;
    const target = { ...job, follow: policy };
    const followed = await followMain(runtime, target, source, {
      point: "wake",
    });
    job.environment = target.environment;
    follow = followed.report;
  }
  async function perform(): Promise<OperationOutcome> {
    const source = sessionSource(
      runtime,
      job.project,
      job.session.sourceId,
      deps.access,
    );
    switch (op.kind) {
      case "repository-read":
        return {
          status: "succeeded",
          result: await prepareRepositoryRead(
            runtime,
            op.input,
            deps.access,
            op.id,
          ),
        };
      case "prepare": {
        await wake(source);
        const { state, error } = await runtime.prepareChecked(job, source);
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
            proveDefinition(runtime, job, definition, {
              apply: false,
              source,
            }),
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
        await wake(source);
        const { state, error } = await runtime.prepareChecked(job, source);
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
