// Proving environment definitions before they become a project's default, and
// the post-turn checks that send failures back to the agent to fix.
import type {
  DefinitionValidation,
  EnvironmentDefinition,
  Environment,
  Project,
  Session,
} from "../shared/types.ts";
import type { RuntimeState, ValidationRun } from "./runtime.ts";
import { definitionSchema } from "./validation.ts";
import { canonicalJson } from "../contract/approvals.ts";
import type { SourceTransport } from "./sources.ts";
/** Fix rounds after the agent finishes, before the turn ends asking the owner. */
export const maxFixRounds = 2;
/** Failed definition proofs per turn before the agent must flag or stop. */
export const maxFailedProofs = 3;
type ProofStep = "setup" | "start" | "test" | "testBeforeMerge";
export interface Proof {
  passed: boolean;
  /** The session was configured differently meanwhile; nothing was proven. */
  superseded?: boolean;
  step?: ProofStep;
  exitCode?: number;
  /** What failed, with the end of its output. */
  error?: string;
  validation?: ValidationRun;
}
/** A definition the agent tried to save during its turn. */
export interface Attempt {
  definition: EnvironmentDefinition;
  proof: Proof;
  /** Saved to the project, passing or flagged. */
  saved?: DefinitionValidation;
}
export interface ProofRuntime {
  configure(id: string, definition: EnvironmentDefinition): Promise<unknown>;
  prepareChecked(
    target: { session: Session; environment: Environment; project: Project },
    source?: SourceTransport,
    phase?: (title: string, detail?: string) => void,
    options?: { fullPreviewWait?: boolean; deferPreview?: boolean },
  ): Promise<{ state: RuntimeState; error?: string }>;
  validate(
    id: string,
    options?: {
      definition?: EnvironmentDefinition;
      run?: "test" | "testBeforeMerge";
    },
  ): Promise<ValidationRun>;
}
const tail = (text: string, length = 4000) =>
  text.length > length ? `…${text.slice(-length)}` : text;
/** Preparation errors name their step; anything after setup is the start. */
export function preparationStep(error: string): "setup" | "start" {
  return /Environment setup failed|Data seed failed/.test(error)
    ? "setup"
    : "start";
}
/**
 * Prepares a definition in the session (setup, services, start, preview) and
 * runs its test command, then its pre-merge tests, through the same `validate`
 * that post-turn validation and deliveries use. Both must pass: a broken
 * pre-merge command would otherwise first show at a delivery. The result belongs to exactly this definition: if the session was
 * configured differently meanwhile, the proof is superseded rather than
 * passed. With `apply`, the definition is configured first; without it, it
 * must already be the session's.
 */
export async function proveDefinition(
  runtime: ProofRuntime,
  target: { session: Session; environment: Environment; project: Project },
  definition: EnvironmentDefinition,
  options: {
    apply?: boolean;
    /** The session's source, for a checkout that doesn't exist yet. */
    source?: SourceTransport;
    phase?: (title: string, detail?: string) => void;
  } = {},
): Promise<{ state: RuntimeState; proof: Proof }> {
  if (options.apply !== false)
    await runtime.configure(target.session.id, definition);
  const { state, error } = await runtime.prepareChecked(
    target,
    options.source,
    options.phase,
    { fullPreviewWait: true },
  );
  const superseded = (validation?: ValidationRun) => ({
    state,
    proof: {
      passed: false,
      superseded: true,
      error:
        validation?.output ??
        "The session's environment definition changed while it was being prepared; nothing was validated.",
    },
  });
  if (
    canonicalJson(definitionSchema.parse(definition)) !==
    canonicalJson(state.definition)
  )
    return superseded();
  if (error)
    return {
      state,
      proof: { passed: false, step: preparationStep(error), error },
    };
  const prove = async (
    run: "test" | "testBeforeMerge",
    name: string,
  ): Promise<{ state: RuntimeState; proof: Proof }> => {
    const test = state.definition[run] ?? "";
    if (test.trim()) options.phase?.(`Running the ${name}`, test);
    const validation = await runtime.validate(target.session.id, {
      definition,
      run,
    });
    if (validation.status === "superseded") return superseded(validation);
    if (validation.status === "passed" || validation.status === "skipped")
      return { state, proof: { passed: true, validation } };
    return {
      state,
      proof: {
        passed: false,
        step: run,
        exitCode: validation.code,
        validation,
        error:
          validation.status === "timed_out"
            ? `The ${name} timed out: ${test}\n${tail(validation.output)}`
            : `The ${name} failed with exit code ${validation.code}: ${test}\n${tail(validation.output)}`,
      },
    };
  };
  const tested = await prove("test", "test command");
  if (!tested.proof.passed || !state.definition.testBeforeMerge?.trim())
    return tested;
  // Tests that didn't pass left the environment asleep; what follows needs it.
  const wake = () =>
    runtime.prepareChecked(target, options.source, options.phase, {
      deferPreview: true,
    });
  const beforeMerge = await prove(
    "testBeforeMerge",
    "pre-merge test command",
  ).catch(async (error) => {
    await wake();
    throw error;
  });
  if (beforeMerge.proof.passed) return tested;
  if (beforeMerge.proof.superseded) return beforeMerge;
  return { ...beforeMerge, state: (await wake()).state };
}
/**
 * A proof of code the session no longer holds proves nothing: when the
 * checkout's content differs after the proof from before it, the result is
 * superseded, whatever changed it.
 */
export async function proveUnchanged<T extends { proof: Proof }>(
  workTree: () => Promise<string | undefined>,
  prove: () => Promise<T>,
): Promise<T> {
  const before = await workTree().catch(() => undefined);
  const result = await prove();
  const after = await workTree().catch(() => undefined);
  if (before === after) return result;
  return {
    ...result,
    proof: {
      passed: false,
      superseded: true,
      error:
        "The session's code changed while its definition was being validated (by setup, the test command or another writer), so the result proves nothing. Make setup and tests leave tracked and unignored files unchanged, then save again.",
    },
  };
}
/** The record a project or environment keeps of a proof. */
export function validationRecord(
  proof: Proof,
  by: "agent" | "owner",
  revision?: string,
  reason?: string,
): DefinitionValidation {
  return {
    status: proof.passed ? "passed" : reason ? "flagged" : "failed",
    ...(proof.step && { step: proof.step }),
    ...(proof.exitCode !== undefined && { exitCode: proof.exitCode }),
    ...(proof.error && { output: tail(proof.error, 2000) }),
    ...(reason && { reason: reason.slice(0, 1000) }),
    by,
    ...(revision && { revision }),
    at: new Date().toISOString(),
  };
}
/**
 * Why the agent may not run this proof now, if it may not: it flags only after
 * trying to fix a failure in this turn, and stops after repeated failures.
 */
export function proofRefusal(attempts: Attempt[], flag: boolean) {
  const failed = attempts.filter((a) => !a.proof.passed).length;
  if (flag && !failed)
    return "Try to fix the failure first: flag is accepted only after a failed attempt in this turn. Call environment with the definition alone.";
  if (!flag && failed >= maxFailedProofs)
    return `This turn already had ${failed} failed environment attempts. If only the test command still fails, call environment with the definition and flag:{reason} to save it flagged for the owner; otherwise stop, keep the project's definition, and explain what is needed.`;
}
/** Only a definition that sets up and starts can be saved with a failing test. */
export const flaggable = (proof: Proof) =>
  proof.step === "test" || proof.step === "testBeforeMerge";
/** The latest attempt, when the agent left it neither fixed nor flagged. */
export function pendingAttempt(attempts: Attempt[]) {
  const last = attempts.at(-1);
  return last && !last.proof.passed && !last.saved ? last : undefined;
}
/**
 * At the end of a turn whose agent left a failing definition unsaved, it is
 * saved flagged when the project has no passing definition to keep instead.
 */
export function flagsUnsaved(project: Project, attempt: Attempt) {
  return (
    flaggable(attempt.proof) &&
    (!project.tuned || project.tuned.validation?.status === "flagged")
  );
}
/**
 * The project's flagged definition is still the session's: its failing test
 * is the known failure the flag records, not one this turn introduced. A flag
 * for failing pre-merge tests says the test command passed.
 */
export function knownFailure(
  tuned: Project["tuned"],
  definition: EnvironmentDefinition,
  projectDefinition: EnvironmentDefinition,
) {
  return (
    tuned?.validation?.status === "flagged" &&
    tuned.validation.step !== "testBeforeMerge" &&
    canonicalJson(definition) === canonicalJson(projectDefinition)
  );
}
/** A post-turn check that failed. */
export interface CheckFailure {
  step: "environment" | "definition" | "preview" | "test";
  detail: string;
}
const stepNames: Record<CheckFailure["step"], string> = {
  environment: "Environment preparation",
  definition: "Environment definition not saved",
  preview: "Preview",
  test: "Test command",
};
export const failureLine = (failures: CheckFailure[]) =>
  failures.map((f) => stepNames[f.step]).join(", ");
/** The follow-up that resumes the agent's own conversation to fix a failure. */
export function fixPrompt(failures: CheckFailure[], round: number) {
  return `Post-turn validation failed after you finished (fix round ${round} of ${maxFixRounds}). The worker ran these checks in the session runtime, exactly as it validates every turn:\n\n${failures
    .map((f) => `## ${stepNames[f.step]}\n${tail(f.detail)}`)
    .join(
      "\n\n",
    )}\n\nFix the cause now, within the owner's request: repair the code, or the environment with operation environment. Do not repeat work that already passed. For an unsaved definition, fix it and call environment again; if only its test command still fails and you cannot fix it, call environment with the definition and flag:{reason}. Update commit_message and summary if your changes evolved. If you cannot fix it, say what is needed, end with a concise question for the owner and call needs_owner with needed:true; an earlier needs_owner no longer counts.`;
}
