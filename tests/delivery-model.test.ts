// A model-based test of the delivery state machine: random reviews, repairs,
// integrations, crashes and owner retries, applied as the domain applies
// them, checked against three invariants after every step.
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  afterStep,
  automaticRetry,
  repairBudget,
  retryDelivery,
  testFirst,
  type PreMergeTests,
  type StepOutcome,
} from "../server/delivery-machine.ts";
import { blocks, settleVerdict } from "../shared/review.ts";
import type { Delivery, ReviewRound } from "../shared/types.ts";

type Kind = "integration" | "review" | "repair" | "test";
/** What the model tracks apart from the machine. */
interface Model {
  next?: Kind;
  /** Repairs a review queued by itself since the owner's last request. */
  repairs: number;
  /** The blockers of the last settled review, tracked apart from the delivery. */
  open: string[];
}
interface Real {
  d: Delivery;
  /** The checkout's current revision, changed by repairs and integrations. */
  code: number;
  /** The project's pre-merge tests, and the code they last passed on. */
  tests?: PreMergeTests;
  passed?: string;
  /** The code a passing review last judged. */
  approved?: string;
  ids: number;
  steps: number;
}
const rev = (n: number) => n.toString(16).padStart(40, "0");
const open = (r?: ReviewRound) =>
  r?.items.filter(blocks).map((f) => f.id) ?? [];

/** Records a step's outcome as the domain does, then checks the invariants. */
function apply(m: Model, r: Real, step: StepOutcome) {
  if (step.tests?.status === "passed") r.passed = step.revision;
  const t = afterStep(r.d, step, "Title", r.tests);
  const retry = automaticRetry(t.delivery, step, "main");
  if (["review", "test"].includes(step.kind) && t.next?.kind === "repair")
    m.repairs++;
  r.d = retry?.delivery ?? t.delivery;
  m.next = retry?.kind ?? t.next?.kind;
  // Repairs, integrations and retries keep the last settled review's blockers.
  if (!step.review) assert.deepEqual(open(r.d.rounds?.at(-1)), m.open);
  // A ready delivery authorizes exactly the code its review judged.
  if (r.d.status === "ready") {
    assert.equal(r.d.reviewedRevision, r.d.revision);
    assert.equal(r.d.revision, rev(r.code));
    // Only a main merge without the landing slot is ready before its tests.
    const waits = r.d.mode === "merge_main" && !r.d.landing;
    // With pre-merge tests, only code they passed on is ready.
    if (r.tests?.command && !waits) assert.equal(r.passed, rev(r.code));
    // Reviewed as it is, or a carried review whose tests passed on it.
    if (!r.d.unreviewed && r.approved !== rev(r.code)) {
      assert.ok(r.d.reviewCarried && r.tests?.proveKeptReview);
      assert.equal(r.d.reviewCarried.revision, r.approved);
      if (!waits) assert.equal(r.passed, rev(r.code));
    }
  }
  // A repair, a question and an owner's retry give the slot up.
  if (["repairing", "awaiting_input"].includes(r.d.status))
    assert.ok(!r.d.landing);
  // At most the budget of automatic repairs per owner request.
  assert.ok(m.repairs <= repairBudget, `${m.repairs} automatic repairs`);
  // No blocker is lost: a new round accounts once for each blocker of the
  // round before, a not-fixed one blocks again, and blockers left open go
  // to the repair or stay on the stopped delivery for the owner's retry.
  if (!step.review) return;
  // Every settled review records its round.
  const last = r.d.rounds?.at(-1);
  assert.ok(last && last.reviewExecutionId === step.executionId);
  const prior = last.prior ?? [];
  for (const id of m.open) {
    const accounts = prior.filter((p) => p.id === id);
    assert.equal(accounts.length, 1, `${id} accounted once`);
    if (accounts[0].status === "not-fixed") assert.ok(open(last).includes(id));
  }
  if (r.d.status !== "ready")
    assert.deepEqual(
      r.d.findings.map((f) => f.split(" ")[0]),
      open(last),
    );
  m.open = open(last);
}

type Account = "fixed" | "not-fixed" | "withdrawn" | "omit";
/** Runs the queued step: it crashes, or succeeds as these choices say. */
class Next implements fc.Command<Model, Real> {
  readonly crash: boolean;
  readonly accounts: Account[];
  readonly found: number;
  constructor(crash: boolean, accounts: Account[], found: number) {
    this.crash = crash;
    this.accounts = accounts;
    this.found = found;
  }
  check = (m: Readonly<Model>) => !!m.next;
  run(m: Model, r: Real) {
    const kind = m.next!;
    const executionId = `${kind}-${++r.steps}`;
    if (this.crash) return apply(m, r, { executionId, kind, status: "failed" });
    if (kind === "test")
      return apply(m, r, {
        executionId,
        kind,
        status: "succeeded",
        revision: rev(r.code),
        tests: this.found
          ? { status: "failed", failure: "Exit code: 1" }
          : { status: "passed" },
      });
    if (kind !== "review") {
      r.code++;
      const mainRevision = "c".repeat(40);
      // As the domain finds one: the last round, when it passed.
      const last = r.d.rounds?.at(-1);
      const carries =
        kind === "integration" &&
        last &&
        !open(last).length &&
        this.found !== 1;
      const revision = rev(r.code);
      return apply(m, r, {
        executionId,
        kind,
        status: "succeeded",
        revision,
        mainRevision,
        ...(carries && {
          reusableReview: {
            executionId: last.reviewExecutionId,
            verdict: { passed: true, findings: [], items: [] },
            carried: { revision: last.revision, mainRevision },
          },
        }),
      });
    }
    // A reviewer accounts for each open blocker as chosen ("omit" leaves an
    // account out), rates not-fixed ones again and finds `found` new ones.
    const prior = m.open.map((id, i) => ({
      id,
      status: this.accounts[i] ?? "fixed",
      why: "Disputed",
    }));
    const ids = [
      ...prior.filter((p) => p.status === "not-fixed").map((p) => p.id),
      ...Array.from({ length: this.found }, () => `F${++r.ids}`),
    ];
    const v = settleVerdict(
      {
        passed: false,
        findings: [],
        items: ids.map((id) => ({
          id,
          severity: "P1",
          introduced: true,
          text: "bug",
        })),
        prior: prior.flatMap(({ status, ...p }) =>
          status === "omit" ? [] : [{ ...p, status }],
        ),
      },
      r.d.rounds,
    );
    if (!("incomplete" in v)) r.approved = v.passed ? rev(r.code) : undefined;
    // An account of every open blocker always settles.
    if (!this.accounts.slice(0, prior.length).includes("omit"))
      assert.ok(!("incomplete" in v), JSON.stringify(v));
    apply(m, r, {
      executionId,
      kind,
      status: "succeeded",
      revision: rev(r.code),
      ...("incomplete" in v ? { incomplete: v.incomplete } : { review: v }),
    });
  }
  toString = () =>
    this.crash
      ? "crash"
      : `next(${this.accounts.join(",")}; ${this.found} new)`;
}
class OwnerRetry implements fc.Command<Model, Real> {
  check = (m: Readonly<Model>) => !m.next;
  run(m: Model, r: Real) {
    if (r.d.status !== "blocked") return;
    const retry = retryDelivery(r.d, "main");
    r.d = retry.delivery;
    m.next = retry.kind;
    m.repairs = 0;
  }
  toString = () => "ownerRetry";
}

/** A ready merge takes the landing slot, which queues its tests. */
class TakesSlot implements fc.Command<Model, Real> {
  check = (m: Readonly<Model>) => !m.next;
  run(m: Model, r: Real) {
    if (r.d.status !== "ready" || r.d.mode !== "merge_main") return;
    r.d = { ...r.d, landing: true };
    const t = testFirst(r.d, r.tests);
    if (!t) return;
    r.d = t.delivery;
    m.next = t.next?.kind;
  }
  toString = () => "takesSlot";
}

/** Main moved before a ready merge was pushed: it integrates again. */
class MainMoves implements fc.Command<Model, Real> {
  check = (m: Readonly<Model>) => !m.next;
  run(m: Model, r: Real) {
    if (r.d.status !== "ready" || r.d.mode !== "merge_main") return;
    r.d = {
      ...r.d,
      status: "integrating",
      reviewedRevision: undefined,
      reviewReused: false,
    };
    m.next = "integration";
  }
  toString = () => "mainMoves";
}

test("deliveries authorize only reviewed code, bound automatic repairs and lose no blocker", () => {
  const account = fc.constantFrom<Account>(
    "fixed",
    "fixed",
    "fixed",
    "not-fixed",
    "withdrawn",
    "omit",
  );
  const next = fc
    .tuple(
      fc.nat(9),
      fc.array(account, { maxLength: 8 }),
      // Often nothing, so that cycles also get as far as a push.
      fc.oneof(fc.constant(0), fc.nat(5)),
    )
    .map(([n, accounts, found]) => new Next(n === 0, accounts, found));
  const commands = fc.commands(
    [
      next,
      fc.constant(new OwnerRetry()),
      fc.constant(new TakesSlot()),
      fc.constant(new MainMoves()),
    ],
    {
      size: "max",
      maxCommands: 40,
    },
  );
  fc.assert(
    fc.property(
      fc.constantFrom("draft_pr", "merge_main" as const),
      fc.constantFrom<PreMergeTests | undefined>(
        undefined,
        { command: "slow", definition: "hash" },
        { command: "slow", definition: "hash", proveKeptReview: true },
        { command: "", definition: "hash", proveKeptReview: true },
      ),
      fc.boolean(),
      commands,
      (mode, tests, unreviewed, cmds) => {
        const d: Delivery = {
          id: "d",
          createdAt: "",
          updatedAt: "",
          projectId: "p",
          sessionId: "s",
          requestedBy: "owner",
          mode,
          status: mode === "merge_main" ? "integrating" : "reviewing",
          findings: [],
          repairs: 0,
          maxRepairs: repairBudget,
          ...(mode === "merge_main" && unreviewed && { unreviewed }),
        };
        fc.modelRun(
          () => ({
            model: {
              next: (mode === "merge_main" ? "integration" : "review") as Kind,
              repairs: 0,
              open: [],
            },
            real: {
              d,
              code: 1,
              ids: 0,
              steps: 0,
              tests,
            },
          }),
          cmds,
        );
      },
    ),
    { numRuns: 1000 },
  );
});
