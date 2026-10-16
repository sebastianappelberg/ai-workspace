import test from "node:test";
import assert from "node:assert/strict";
import {
  failureLine,
  fixPrompt,
  flaggable,
  flagsUnsaved,
  knownFailure,
  maxFailedProofs,
  maxFixRounds,
  pendingAttempt,
  preparationStep,
  proofRefusal,
  proveDefinition,
  validationRecord,
  type Attempt,
  type ProofRuntime,
} from "../server/environment-proof.ts";
import type { ValidationRun } from "../server/runtime.ts";
import { defaultDefinition, type Project } from "../shared/types.ts";

const target = {
  session: { id: "one" },
  environment: {},
  project: { id: "project" },
} as unknown as Parameters<ProofRuntime["prepareChecked"]>[0];

function fakeRuntime(prepareError?: string, run?: Partial<ValidationRun>) {
  const calls: string[] = [];
  let definition = { ...defaultDefinition(), test: "go test ./..." };
  const runtime: ProofRuntime = {
    async configure(_id, d) {
      calls.push("configure");
      definition = d;
    },
    async prepareChecked(_target, _token, _phase, options) {
      calls.push(`prepare:${options?.fullPreviewWait}`);
      return {
        state: {
          definition,
          status: prepareError ? "failed" : "ready",
        } as never,
        error: prepareError,
      };
    },
    async validate() {
      calls.push("validate");
      return {
        status: "passed",
        code: 0,
        output: "ok",
        durationMs: 1,
        ...run,
      };
    },
  };
  return { runtime, calls };
}

test("a proof prepares the definition and then runs its test the way post-turn validation does", async () => {
  const passing = fakeRuntime();
  const definition = { ...defaultDefinition(), test: "go test ./..." };
  const passed = await proveDefinition(passing.runtime, target, definition);
  assert.equal(passed.proof.passed, true);
  // The full preview wait applies, as for an explicit environment retry.
  assert.deepEqual(passing.calls, ["configure", "prepare:true", "validate"]);

  const failing = fakeRuntime(undefined, {
    status: "failed",
    code: 1,
    output: "fork/exec /tmp/go-build1/a.test: permission denied",
  });
  const failed = await proveDefinition(failing.runtime, target, definition);
  assert.equal(failed.proof.passed, false);
  assert.equal(failed.proof.step, "test");
  assert.equal(failed.proof.exitCode, 1);
  assert.match(failed.proof.error!, /exit code 1: go test/);
  assert.match(failed.proof.error!, /permission denied/);

  const timedOut = fakeRuntime(undefined, { status: "timed_out", code: 124 });
  assert.match(
    (await proveDefinition(timedOut.runtime, target, definition)).proof.error!,
    /timed out/,
  );

  // Setup and start failures stop before the test command.
  for (const [error, step] of [
    ["Environment setup failed:\nnpm ERR!", "setup"],
    ["Data seed failed:\nmissing table", "setup"],
    ["Preview exited before listening on 5173", "start"],
  ] as const) {
    const broken = fakeRuntime(error);
    const result = await proveDefinition(broken.runtime, target, definition);
    assert.equal(result.proof.step, step);
    assert.equal(preparationStep(error), step);
    assert.ok(!broken.calls.includes("validate"));
  }

  // The owner's save proves the definition already configured in the session.
  const configured = fakeRuntime();
  await proveDefinition(configured.runtime, target, undefined);
  assert.deepEqual(configured.calls, ["prepare:true", "validate"]);
  // A definition without a test command passes once it sets up and starts.
  const untested = fakeRuntime(undefined, { status: "skipped" });
  assert.equal(
    (await proveDefinition(untested.runtime, target, undefined)).proof.passed,
    true,
  );
});

test("the agent fixes before it flags, stops after repeated failures and flags only test failures", () => {
  const definition = defaultDefinition();
  const failed = (step: "setup" | "start" | "test"): Attempt => ({
    definition,
    proof: { passed: false, step, error: `${step} failed` },
  });
  // Flagging needs a failed attempt in the turn first.
  assert.match(proofRefusal([], true)!, /Try to fix the failure first/);
  assert.equal(proofRefusal([], false), undefined);
  assert.equal(proofRefusal([failed("test")], true), undefined);
  const many = Array.from({ length: maxFailedProofs }, () => failed("test"));
  assert.match(proofRefusal(many, false)!, /flag:\{reason\}/);
  // After the limit, flagging stays possible.
  assert.equal(proofRefusal(many, true), undefined);

  assert.equal(flaggable(failed("test").proof), true);
  assert.equal(flaggable(failed("setup").proof), false);
  assert.equal(flaggable(failed("start").proof), false);

  // The latest attempt decides whether the turn left something unsaved.
  assert.equal(pendingAttempt([]), undefined);
  const last = failed("test");
  assert.equal(pendingAttempt([failed("setup"), last]), last);
  const passed: Attempt = { definition, proof: { passed: true } };
  assert.equal(pendingAttempt([last, passed]), undefined);
  last.saved = validationRecord(last.proof, "agent", undefined, "Flaky");
  assert.equal(pendingAttempt([last]), undefined);
});

test("an unsaved failing definition is flagged only when no passing definition would be replaced", () => {
  const definition = defaultDefinition();
  const attempt: Attempt = {
    definition,
    proof: { passed: false, step: "test", exitCode: 1, error: "failed" },
  };
  const project = (tuned?: Project["tuned"]) =>
    ({ definition, tuned }) as Project;
  assert.equal(flagsUnsaved(project(), attempt), true);
  assert.equal(
    flagsUnsaved(
      project({
        by: "agent",
        at: "2026-10-16T00:00:00.000Z",
        validation: { status: "flagged", at: "2026-10-16T00:00:00.000Z" },
      }),
      attempt,
    ),
    true,
  );
  // A passing (or merely edited) definition is kept.
  assert.equal(
    flagsUnsaved(
      project({
        by: "agent",
        at: "2026-10-16T00:00:00.000Z",
        validation: { status: "passed", at: "2026-10-16T00:00:00.000Z" },
      }),
      attempt,
    ),
    false,
  );
  assert.equal(
    flagsUnsaved(
      project({ by: "owner", at: "2026-10-16T00:00:00.000Z" }),
      attempt,
    ),
    false,
  );
  // A definition that cannot start is never saved.
  assert.equal(
    flagsUnsaved(project(), {
      definition,
      proof: { passed: false, step: "start" },
    }),
    false,
  );
});

test("a flagged project's own failing test is a known failure, a changed definition's is not", () => {
  const definition = { ...defaultDefinition(), test: "go test ./..." };
  const flagged = {
    by: "agent" as const,
    at: "2026-10-16T00:00:00.000Z",
    validation: { status: "flagged" as const, at: "2026-10-16T00:00:00.000Z" },
  };
  // Key order does not matter.
  const reordered = JSON.parse(
    JSON.stringify(Object.fromEntries(Object.entries(definition).reverse())),
  );
  assert.equal(knownFailure(flagged, reordered, definition), true);
  assert.equal(
    knownFailure(flagged, { ...definition, test: "go test ./pkg" }, definition),
    false,
  );
  assert.equal(
    knownFailure(
      { ...flagged, validation: { ...flagged.validation, status: "passed" } },
      definition,
      definition,
    ),
    false,
  );
  assert.equal(knownFailure(undefined, definition, definition), false);
});

test("fix rounds tell the agent what failed and how to finish, and records keep a bounded output", () => {
  const prompt = fixPrompt(
    [
      {
        step: "test",
        detail: "$ go test ./...\nExit code: 1\n" + "x".repeat(10_000),
      },
      { step: "preview", detail: "Preview exited" },
    ],
    1,
  );
  assert.match(prompt, new RegExp(`fix round 1 of ${maxFixRounds}`));
  assert.match(prompt, /## Test command\n…/);
  assert.match(prompt, /## Preview\nPreview exited/);
  assert.match(prompt, /flag:\{reason\}/);
  assert.match(prompt, /end with a concise question for the owner/);
  assert.ok(prompt.length < 10_000);
  assert.equal(
    failureLine([
      { step: "definition", detail: "" },
      { step: "test", detail: "" },
    ]),
    "Environment definition not saved, Test command",
  );

  const record = validationRecord(
    { passed: false, step: "test", exitCode: 2, error: "e".repeat(5000) },
    "agent",
    "a".repeat(40),
    "Upstream tests are red",
  );
  assert.equal(record.status, "flagged");
  assert.equal(record.step, "test");
  assert.equal(record.exitCode, 2);
  assert.equal(record.by, "agent");
  assert.equal(record.revision, "a".repeat(40));
  assert.ok(record.output!.length <= 2001);
  assert.equal(validationRecord({ passed: true }, "owner").status, "passed");
  assert.equal(
    validationRecord({ passed: false, step: "test" }, "owner").status,
    "failed",
  );
});
