import test from "node:test";
import assert from "node:assert/strict";
import {
  failureLine,
  fixPrompt,
  flaggable,
  flagsUnsaved,
  maxFailedProofs,
  maxFixRounds,
  pendingAttempt,
  preparationStep,
  proofRefusal,
  proveDefinition,
  proveUnchanged,
  validationRecord,
  type Attempt,
  type Proof,
  type ProofRuntime,
} from "../server/environment-proof.ts";
import { flaggedDefinition, knownFailure } from "../server/follow-machine.ts";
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
  await proveDefinition(configured.runtime, target, definition, {
    apply: false,
  });
  assert.deepEqual(configured.calls, ["prepare:true", "validate"]);
  // A definition without a test command passes once it sets up and starts.
  const untested = fakeRuntime(undefined, { status: "skipped" });
  assert.equal(
    (
      await proveDefinition(untested.runtime, target, definition, {
        apply: false,
      })
    ).proof.passed,
    true,
  );
});

test("a definition's pre-merge tests are proven after its test command, and both must pass", async () => {
  const definition = {
    ...defaultDefinition(),
    test: "quick",
    testBeforeMerge: "slow",
  };
  const prove = async (failing?: string) => {
    const { runtime } = fakeRuntime();
    const ran: string[] = [];
    runtime.validate = async (_id, options) => {
      const run = options?.run ?? "test";
      ran.push(run);
      return run === failing
        ? { status: "failed", code: 3, output: "broken", durationMs: 1 }
        : { status: "passed", code: 0, output: "ok", durationMs: 1 };
    };
    const { proof } = await proveDefinition(runtime, target, definition);
    return { ran, proof };
  };
  // Any end but a pass leaves the environment asleep: the proof wakes it.
  for (const cut of ["timed_out", "failed", "killed", "no result"] as const) {
    const { runtime, calls } = fakeRuntime();
    runtime.validate = async (_id, options) => {
      if (options?.run !== "testBeforeMerge")
        return { status: "passed", code: 0, output: "", durationMs: 1 };
      if (cut === "no result") throw new Error(cut);
      return { status: cut, code: 1, output: "", durationMs: 1 };
    };
    const proven = proveDefinition(runtime, target, definition);
    if (cut === "no result") await assert.rejects(proven, /no result/);
    else assert.equal((await proven).proof.step, "testBeforeMerge");
    assert.equal(calls.filter((c) => c.startsWith("prepare")).length, 2);
  }
  const both = await prove();
  assert.deepEqual(both.ran, ["test", "testBeforeMerge"]);
  assert.equal(both.proof.passed, true);
  // A failing test command says enough: the slower tests don't run.
  assert.deepEqual((await prove("test")).ran, ["test"]);
  const broken = (await prove("testBeforeMerge")).proof;
  assert.equal(broken.passed, false);
  assert.equal(broken.step, "testBeforeMerge");
  assert.equal(broken.exitCode, 3);
  assert.match(broken.error!, /pre-merge test command failed.*slow/);
  assert.ok(flaggable(broken));
  // That flag excuses no failure of the test command, which passed.
  const tuned = {
    by: "agent",
    at: "",
    validation: validationRecord(broken, "agent", undefined, "Needs a fix"),
  } as Project["tuned"];
  assert.equal(knownFailure(tuned, definition, definition), false);
  assert.equal(flaggedDefinition(tuned, definition, definition), true);
});

test("a proof belongs to the definition it was asked about: a session configured differently meanwhile supersedes it", async () => {
  const asked = { ...defaultDefinition(), test: "false" };
  // Another definition was configured before preparation ran.
  const replaced = fakeRuntime();
  const before = await proveDefinition(replaced.runtime, target, asked, {
    apply: false,
  });
  assert.equal(before.proof.passed, false);
  assert.equal(before.proof.superseded, true);
  assert.equal(before.proof.step, undefined);
  assert.ok(!replaced.calls.includes("validate"));
  // ...or between preparation and the test: validate checks under its lock.
  let expected: unknown;
  const late = fakeRuntime(undefined, {
    status: "superseded",
    code: -1,
    output: "changed before its test command ran",
  });
  const validate = late.runtime.validate;
  late.runtime.validate = (id, options) => {
    expected = options?.definition;
    return validate(id, options);
  };
  const after = await proveDefinition(late.runtime, target, asked);
  assert.deepEqual(expected, asked);
  assert.equal(after.proof.passed, false);
  assert.equal(after.proof.superseded, true);
  assert.match(after.proof.error!, /changed before its test command ran/);
  // A superseded proof can never be flagged into the project.
  assert.equal(flaggable(after.proof), false);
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

test("a proof whose checkout changed while it ran is superseded, whatever changed it", async () => {
  const passed: { state: object; proof: Proof } = {
    state: {},
    proof: { passed: true },
  };
  let tree = "one";
  const unchanged = await proveUnchanged(
    async () => tree,
    async () => passed,
  );
  assert.equal(unchanged.proof.passed, true);
  const changed = await proveUnchanged(
    async () => tree,
    async () => {
      tree = "two";
      return passed;
    },
  );
  assert.equal(changed.proof.passed, false);
  assert.equal(changed.proof.superseded, true);
  assert.match(changed.proof.error!, /code changed while its definition/);
  // An unreadable checkout before but not after is a change too.
  let readable = false;
  const unreadable = await proveUnchanged(
    async () => {
      if (!readable) throw new Error("merge in progress");
      return "one";
    },
    async () => {
      readable = true;
      return passed;
    },
  );
  assert.equal(unreadable.proof.superseded, true);
});
