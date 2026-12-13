import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFollowUps,
  blocks,
  findingLine,
  followUps,
  requiredPrior,
  reviewLimits,
  settleVerdict,
  withFollowUps,
  withRound,
} from "../shared/review.ts";
import { description } from "../server/delivery.ts";
import { reviewVerdict } from "../server/providers.ts";
import { appCalls } from "../server/protocol.ts";
import { redact, redactJson } from "../contract/redact.ts";
import type {
  Delivery,
  PriorFinding,
  ReviewFinding,
  ReviewRound,
  ReviewVerdict,
  Session,
} from "../shared/types.ts";

const item = (
  id: string,
  severity: ReviewFinding["severity"],
  introduced = true,
  extra: Partial<ReviewFinding> = {},
): ReviewFinding => ({
  id,
  severity,
  introduced,
  text: `server/x.ts:1 ${id}`,
  ...extra,
});

test("only introduced items block; a pre-existing P0 is a follow-up", () => {
  assert.equal(blocks(item("F1", "P0")), true);
  assert.equal(blocks(item("F1", "P1")), true);
  assert.equal(blocks(item("F1", "P0", false)), false);
  assert.equal(blocks(item("F1", "P1", false)), false);
  assert.equal(blocks(item("F1", "P2")), false);
  // A late P1 needs a reproduction claim; a late P0 always blocks.
  assert.equal(blocks(item("F1", "P1", true, { late: true })), false);
  assert.equal(
    blocks(
      item("F1", "P1", true, {
        late: true,
        reproduction: "failed",
        evidence: "npm test tests/x.test.ts failed with a 500",
      }),
    ),
    true,
  );
  // The claim decides, whatever the evidence text says.
  assert.equal(
    blocks(
      item("F1", "P1", true, {
        late: true,
        reproduction: "steps",
        evidence: "unknown",
      }),
    ),
    true,
  );
  assert.equal(blocks(item("F1", "P0", true, { late: true })), true);
  assert.deepEqual(
    followUps([
      item("F1", "P0", false),
      item("F2", "P1", true, { late: true }),
      item("F3", "P2"),
      item("F4", "P1"),
      // Pre-existing items of any rating are follow-ups.
      item("F5", "P3", false),
    ]),
    [
      "Follow-up: F1 (P0, pre-existing): server/x.ts:1 F1",
      "Follow-up: F2 (P1, late): server/x.ts:1 F2",
      "Follow-up: F5 (P3, pre-existing): server/x.ts:1 F5",
    ],
  );
});

test("a re-review accounts once for each blocker of the last round", () => {
  const rounds = withRound(
    [],
    { reviewExecutionId: "r1", revision: "a".repeat(40) },
    {
      passed: false,
      findings: [],
      items: [item("F1", "P1"), item("F2", "P0"), item("F3", "P2")],
    },
  );
  const v = (prior: object[], items: ReviewFinding[] = []) =>
    settleVerdict(
      { passed: true, findings: [], items, prior: prior as never },
      rounds,
    );
  // Every blocker needs exactly one account.
  assert.ok("incomplete" in v([{ id: "F1", status: "fixed" }]));
  // A not-fixed blocker is rated again and still blocks.
  assert.ok(
    "incomplete" in
      v([
        { id: "F1", status: "not-fixed" },
        { id: "F2", status: "fixed" },
      ]),
  );
  // A withdrawal says why: any text.
  assert.ok(
    "incomplete" in
      v([
        { id: "F1", status: "withdrawn", why: "  " },
        { id: "F2", status: "fixed" },
      ]),
  );
  assert.ok(
    "incomplete" in
      v([
        { id: "F1", status: "withdrawn" },
        { id: "F2", status: "fixed" },
      ]),
  );
  const settled = v(
    [
      { id: "F1", status: "not-fixed" },
      {
        id: "F2",
        status: "withdrawn",
        why: "the repairer showed it unreachable",
      },
      { id: "F3", status: "fixed" },
    ],
    [item("F1", "P1"), item("F4", "P1", true, { late: true })],
  );
  assert.ok(!("incomplete" in settled));
  if ("incomplete" in settled) return;
  // F3 wasn't a blocker, so its account is dropped; F4 is late without
  // evidence, so it doesn't block.
  assert.deepEqual(
    settled.prior?.map((p) => p.id),
    ["F1", "F2"],
  );
  assert.equal(settled.passed, false);
  assert.deepEqual(settled.findings, ["F1 (P1): server/x.ts:1 F1"]);
  // A first review's late is ignored, so it blocks.
  const first = settleVerdict({
    passed: true,
    findings: [],
    items: [item("F1", "P1", true, { late: true })],
  });
  assert.ok(!("incomplete" in first) && !first.passed);
});

test("rounds copy no review text and keep the last twelve", () => {
  let rounds: ReviewRound[] = [];
  for (let i = 0; i < 14; i++)
    rounds = withRound(
      rounds,
      {
        reviewExecutionId: `r${i}`,
        revision: "a".repeat(40),
        baseRevision: "b".repeat(40),
        artifactVersion: `v${i}`,
      },
      {
        passed: false,
        findings: [],
        items: [
          item("F1", "P1", true, {
            text: "password=hunter2 leaks",
            evidence: "token=abc",
          }),
          item("F2", "P1", true, { late: true }),
        ],
        prior: [{ id: "F1", status: "not-fixed", why: "still secret=xyz" }],
      },
    );
  assert.equal(rounds.length, 12);
  assert.equal(rounds[0].reviewExecutionId, "r2");
  assert.doesNotMatch(JSON.stringify(rounds), /hunter2|abc|xyz|leaks/);
  assert.deepEqual(rounds.at(-1), {
    reviewExecutionId: "r13",
    revision: "a".repeat(40),
    baseRevision: "b".repeat(40),
    artifactVersion: "v13",
    items: [
      { id: "F1", severity: "P1", introduced: true },
      { id: "F2", severity: "P1", introduced: true, late: true },
    ],
    prior: [{ id: "F1", status: "not-fixed" }],
  });
});

test("the draft PR lists the review's follow-ups", () => {
  const d = {
    summary: "Adds X",
    validation: ["npm test passed"],
    reviewedRevision: "a".repeat(40),
    notes: [
      "Owner question",
      "Follow-up: F1 (P0, pre-existing): x.ts:1 old bug",
    ],
  } as Delivery;
  assert.equal(
    appendFollowUps("S", d, 1000),
    "S\n\n## Known follow-ups\n\n- F1 (P0, pre-existing): x.ts:1 old bug",
  );
  assert.match(
    description(d, { title: "T" } as Session),
    /## Known follow-ups\n\n- F1 \(P0, pre-existing\)/,
  );
  assert.equal(appendFollowUps("S", { notes: ["Owner question"] }, 1000), "S");
});

test("once blockers are open, a re-review must rate items and give each id once", () => {
  const rounds = withRound(
    [],
    { reviewExecutionId: "r1", revision: "a".repeat(40) },
    {
      passed: false,
      findings: [],
      items: [item("F1", "P1"), item("F2", "P1")],
    },
  );
  const legacy = { passed: true, findings: [] };
  // Older-format verdicts still settle as stated without open blockers.
  assert.deepEqual(settleVerdict(legacy), legacy);
  assert.deepEqual(
    settleVerdict(
      legacy,
      withRound(
        [],
        { reviewExecutionId: "r0", revision: "a".repeat(40) },
        legacy,
      ),
    ),
    legacy,
  );
  assert.match(
    (settleVerdict(legacy, rounds) as { incomplete: string }).incomplete,
    /F1, F2 must be accounted for in prior/,
  );
  // Two items under one id would let one account clear both.
  assert.match(
    (
      settleVerdict({
        passed: false,
        findings: [],
        items: [item("F1", "P1"), item("F1", "P0")],
      }) as { incomplete: string }
    ).incomplete,
    /F1 names more than one item/,
  );
  const both = settleVerdict(
    {
      passed: true,
      findings: [],
      items: [],
      prior: [{ id: "F1", status: "fixed" }],
    },
    rounds,
  ) as { incomplete: string };
  assert.match(both.incomplete, /F2 needs exactly one account/);
  // Ids are a closed format; the worker's parser and the application's
  // schema refuse any other, such as one masking would change.
  const verdict = (items: unknown[], prior?: unknown[]) =>
    reviewVerdict(JSON.stringify({ items, ...(prior && { prior }) }));
  const rated = (id: string) => ({
    id,
    severity: "P1",
    introduced: true,
    text: "x.ts:1 bug",
  });
  assert.ok(verdict([rated("F1"), rated("P12"), rated("L999")]));
  for (const id of [
    "F1 password=x",
    "-1",
    "F1000",
    "f1",
    "Q1",
    "F",
    "P0-3",
    "ghp_1",
    "sk-abcdefghijklmnopq",
  ]) {
    assert.equal(verdict([rated(id)]), undefined, id);
    assert.equal(verdict([], [{ id, status: "fixed" }]), undefined, id);
    const app = (review: unknown) =>
      appCalls.complete.input.safeParse({
        leaseToken: "lease",
        status: "succeeded",
        output: "Reviewed",
        review,
      }).success;
    assert.equal(
      app({ passed: false, findings: ["x"], items: [rated(id)] }),
      false,
      id,
    );
    assert.equal(
      app({ passed: true, findings: [], prior: [{ id, status: "fixed" }] }),
      false,
      id,
    );
  }
});

test("masking never changes a valid review id", () => {
  for (const letter of ["F", "P", "L"])
    for (let n = 0; n <= 999; n++)
      for (const id of [
        `${letter}${n}`,
        `${letter}${String(n).padStart(3, "0")}`,
      ]) {
        assert.equal(redact(id), id);
        const json = JSON.stringify({ items: [{ id }], prior: [{ id }] });
        assert.equal(redactJson(json), json);
        assert.equal(redactJson(json, true), json);
      }
});

test("a verdict of maximal items still fits the worker's completion schema", () => {
  const verdict = reviewVerdict(
    JSON.stringify({
      items: [
        {
          id: "F1",
          severity: "P0",
          introduced: true,
          late: true,
          reproduction: "failed",
          text: "t".repeat(reviewLimits.text + 100),
          evidence: "e".repeat(reviewLimits.evidence + 100),
        },
      ],
    }),
  )!;
  assert.equal(verdict.findings[0].length, reviewLimits.line);
  assert.ok(findingLine(verdict.items![0]).length <= reviewLimits.line);
  const parsed = appCalls.complete.input.safeParse({
    leaseToken: "lease",
    status: "succeeded",
    output: "Reviewed",
    review: verdict,
  });
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
});

test("redacting a JSON verdict keeps it valid JSON", () => {
  const content = JSON.stringify({
    passed: true,
    findings: [],
    prior: [
      { id: "F1", status: "withdrawn", why: "it was only password=hunter2" },
    ],
  });
  const redacted = redactJson(content);
  const parsed = JSON.parse(redacted);
  assert.equal(parsed.prior[0].why, "it was only password=[redacted]");
  assert.equal(
    redactJson("not json password=abc"),
    "not json password=[redacted]",
  );
});

test("follow-ups survive later reviews and keep their place beside a long summary", () => {
  const earlier = ["Follow-up: F1 (P0, pre-existing): old bug", "Old note"];
  assert.deepEqual(withFollowUps(earlier, ["New note"]), [
    "New note",
    "Follow-up: F1 (P0, pre-existing): old bug",
  ]);
  assert.deepEqual(withFollowUps(earlier, [earlier[0]]), [earlier[0]]);
  const notes = Array.from(
    { length: 40 },
    (_, i) => `Follow-up: F${i} (P1, pre-existing): ${"x".repeat(300)}`,
  );
  const body = appendFollowUps("s".repeat(20_000), { notes }, 20_000);
  assert.ok(body.length <= 20_000);
  assert.match(body, /## Known follow-ups\n\n- F0 /);
  assert.match(
    body,
    /…\n- More are listed in the delivery's review artifacts\.$/,
  );
  const pr = description(
    {
      summary: "s".repeat(70_000),
      reviewedRevision: "a".repeat(40),
      notes,
    } as Delivery,
    { title: "T" } as Session,
  );
  assert.ok(pr.length <= 60_000);
  assert.match(pr, /## Known follow-ups/);
  assert.match(pr, /remain with the owner\.$/);
});

test("masking or clipping evidence and why text never changes what blocks", () => {
  const rounds = withRound(
    [],
    { reviewExecutionId: "r1", revision: "a".repeat(40) },
    { passed: false, findings: [], items: [item("F1", "P1")] },
  );
  const verdict = (evidence: string, why: string) =>
    reviewVerdict(
      JSON.stringify({
        items: [
          {
            id: "F2",
            severity: "P1",
            introduced: true,
            late: true,
            reproduction: "failed",
            text: "x.ts:1 wrong",
            evidence,
          },
        ],
        prior: [{ id: "F1", status: "withdrawn", why }],
      }),
    )!;
  const outcome = (v: ReviewVerdict) => {
    const settled = settleVerdict(v, rounds);
    return "incomplete" in settled
      ? settled.incomplete
      : [settled.passed, settled.findings.map((f) => f.split(" ")[0])];
  };
  const original = verdict(
    "Bearer abc123 failed " + "x".repeat(reviewLimits.evidence),
    "password=abc",
  );
  // Clipped by the parser, then masked as the application stores it.
  assert.ok(original.items![0].evidence!.length <= reviewLimits.evidence);
  const masked: ReviewVerdict = JSON.parse(
    redactJson(JSON.stringify(original)),
  );
  assert.equal(masked.items![0].evidence!.split(/\s+/)[0], "[redacted]");
  assert.equal(masked.prior![0].why, "password=[redacted]");
  assert.deepEqual(outcome(masked), outcome(original));
  assert.deepEqual(outcome(original), [false, ["F2"]]);
  // Down to a placeholder, the claim still blocks and the withdrawal stands.
  assert.deepEqual(outcome(verdict("[redacted]", "[redacted]")), [
    false,
    ["F2"],
  ]);
});

// A delivery whose last round blocked on F7, F13 and F14, and on three late
// items that still blocked: F15 and F16 late P1s with a claimed reproduction,
// F17 a late P0. F18 is a late P1 without one, which doesn't block.
const lateBlockers = () =>
  withRound(
    [],
    { reviewExecutionId: "r2", revision: "b".repeat(40) },
    {
      passed: false,
      findings: [],
      items: [
        item("F7", "P1"),
        item("F13", "P1"),
        item("F14", "P0"),
        item("F15", "P1", true, {
          late: true,
          reproduction: "failed",
          evidence: "npm test fails",
        }),
        item("F16", "P1", true, { late: true, reproduction: "steps" }),
        item("F17", "P0", true, { late: true }),
        item("F18", "P1", true, { late: true }),
      ],
    },
  );
const allRequired = ["F7", "F13", "F14", "F15", "F16", "F17"];

test("blockers an earlier review marked late are listed for the reviewer by the validator's own rule", async () => {
  const { promptFor } = await import("../server/turn-context.ts");
  const rounds = lateBlockers();
  assert.deepEqual(requiredPrior(rounds), allRequired);
  // The stored round keeps late only on F18, which doesn't block.
  assert.deepEqual(
    rounds[0].items.filter((f) => f.late).map((f) => f.id),
    ["F18"],
  );
  const prompt = (r: ReviewRound[]) =>
    promptFor({
      execution: { kind: "review", editable: false },
      session: { title: "Meetup" },
      project: { definition: {} },
      delivery: { rounds: r },
      messages: [],
      artifacts: [],
    } as never);
  assert.match(
    prompt(rounds),
    /exactly one entry for each of these ids, and no others: F7, F13, F14, F15, F16, F17\./,
  );
  assert.doesNotMatch(prompt(rounds), /not marked late/);
  // A last round without blockers asks for no prior.
  const clean = withRound(
    [],
    { reviewExecutionId: "r1", revision: "a".repeat(40) },
    {
      passed: true,
      findings: [],
      items: [item("F18", "P1", true, { late: true })],
    },
  );
  assert.deepEqual(requiredPrior(clean), []);
  assert.match(prompt(clean), /left no blockers, so add no "prior"/);
  // The Stockholm re-review: F7, F13 and F14 accounted for, F15 rated again,
  // F15, F16 and F17 missing from prior. It is incomplete, as before.
  const settled = settleVerdict(
    {
      passed: false,
      findings: [],
      items: [item("F7", "P1"), item("F15", "P1")],
      prior: [
        { id: "F7", status: "not-fixed" },
        { id: "F13", status: "fixed" },
        { id: "F14", status: "fixed" },
      ],
    },
    rounds,
  );
  assert.match(
    (settled as { incomplete: string }).incomplete,
    /F15 needs exactly one account in prior, found 0/,
  );
});

test("late items below the bar are follow-ups no re-review must account for", () => {
  const rounds = lateBlockers();
  const prior: PriorFinding[] = allRequired.map((id) => ({
    id,
    status: "fixed",
  }));
  // An account for the non-blocking F18 is dropped, and a new late P1
  // without a reproduction doesn't block.
  const settled = settleVerdict(
    {
      passed: false,
      findings: [],
      items: [item("F19", "P1", true, { late: true })],
      prior: [...prior, { id: "F18", status: "fixed" }],
    },
    rounds,
  );
  assert.ok(!("incomplete" in settled));
  assert.equal(settled.passed, true);
  assert.deepEqual(
    settled.prior?.map((p) => p.id),
    allRequired,
  );
  assert.deepEqual(
    followUps(settled.items!).map((n) => n.split(":")[1].trim()),
    ["F19 (P1, late)"],
  );
});
