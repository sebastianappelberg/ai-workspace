import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFollowUps,
  blocks,
  findingLine,
  followUps,
  recordedLines,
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
  assert.deepEqual(
    followUps([
      item("F1", "P0", false),
      item("F3", "P2"),
      item("F4", "P1"),
      // Pre-existing items of any rating are follow-ups.
      item("F5", "P3", false),
    ]),
    [
      "Follow-up: F1 (P0, pre-existing): server/x.ts:1 F1",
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
    [item("F1", "P1"), item("F4", "P2")],
  );
  assert.ok(!("incomplete" in settled));
  if ("incomplete" in settled) return;
  // F3 wasn't a blocker, so its account is dropped.
  assert.deepEqual(
    settled.prior?.map((p) => p.id),
    ["F1", "F2"],
  );
  assert.equal(settled.passed, false);
  assert.deepEqual(settled.findings, ["F1 (P1): server/x.ts:1 F1"]);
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
          item("F2", "P1", false),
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
      { id: "F2", severity: "P1", introduced: false },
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

test("a verdict must rate items, and give each id once", () => {
  const rounds = withRound(
    [],
    { reviewExecutionId: "r1", revision: "a".repeat(40) },
    {
      passed: false,
      findings: [],
      items: [item("F1", "P1"), item("F2", "P1")],
    },
  );
  // An unrated verdict proves nothing, with or without open blockers.
  for (const r of [[], rounds])
    assert.deepEqual(settleVerdict({ passed: true, findings: [] }, r), {
      incomplete: "it has no rated items",
    });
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

test("rated review items decide what blocks, and a derived verdict parses to itself", () => {
  const item = (id: string, severity: string, introduced: boolean) => ({
    id,
    severity,
    introduced,
    text: `server/x.ts:1: ${id}`,
  });
  const output = JSON.stringify({
    // The reviewer's own passed/findings are ignored: the bar derives them.
    passed: true,
    findings: [],
    items: [
      item("F1", "P0", false),
      item("F2", "P1", true),
      item("F3", "P1", false),
      item("F4", "P2", true),
      item("F5", "P3", true),
      item("F6", "P0", true),
      item("F7", "P2", false),
      item("F8", "P3", false),
    ],
    notes: ["Owner question"],
  });
  const verdict = reviewVerdict(output);
  assert.equal(verdict?.passed, false);
  // Only introduced P0 and P1 block; pre-existing items never do, P0 included.
  assert.deepEqual(verdict?.findings, [
    "F2 (P1): server/x.ts:1: F2",
    "F6 (P0): server/x.ts:1: F6",
  ]);
  assert.equal(verdict?.items?.length, 8);
  assert.deepEqual(verdict?.notes, ["Owner question"]);
  // Stored verdicts are parsed again to reuse a passing review.
  assert.deepEqual(reviewVerdict(JSON.stringify(verdict)), verdict);
  // Only items below the bar, a pre-existing P0 among them: the review passes
  // and keeps them for the owner.
  const below = reviewVerdict(
    JSON.stringify({
      passed: false,
      items: [
        item("F1", "P0", false),
        item("F2", "P1", false),
        item("F3", "P2", true),
        item("F4", "P3", true),
      ],
    }),
  );
  assert.equal(below?.passed, true);
  assert.deepEqual(below?.findings, []);
  assert.equal(below?.items?.length, 4);
  assert.deepEqual(reviewVerdict('{"items":[]}'), {
    passed: true,
    findings: [],
    items: [],
  });
  // A malformed item makes the whole verdict malformed.
  for (const bad of [
    item("F1", "P4", true),
    { ...item("F1", "P1", true), introduced: "yes" },
    { ...item("F1", "P1", true), text: " " },
    { ...item("F1", "P1", true), id: "" },
    { ...item("F1", "P1", true), evidence: 1 },
  ])
    assert.equal(reviewVerdict(JSON.stringify({ items: [bad] })), undefined);
  assert.equal(reviewVerdict('{"items":{}}'), undefined);
});

test("a verdict that ends the reviewer's text counts after interim prose; earlier JSON never does", () => {
  const verdict = {
    items: [
      { id: "F1", severity: "P2", introduced: true, text: "a.ts:1: nit" },
    ],
  };
  const json = JSON.stringify(verdict);
  const expected = reviewVerdict(json);
  assert.equal(expected?.passed, true);
  // Antigravity's result joins every reply of the run.
  for (const output of [
    `I'll wait for the type check to finish.\n${json}`,
    `[Waiting for the verify run to finish.]\n${json}\n`,
    `Checked.\n\n${JSON.stringify(verdict, null, 2)}`,
    // Brackets and braces inside prose strings or closed fences are skipped.
    `The "}" and "[" keys are fine.\n\`\`\`ts\nif (x) {\n\`\`\`\n${json}`,
    `Example:\n\`\`\`\n{"draft":true}\n\`\`\`\nFinal:\n\`\`\`json\n${json}\n\`\`\``,
    `Checked; see {this}.\n\`\`\`json\n${JSON.stringify(verdict, null, 2)}\n\`\`\``,
  ])
    assert.deepEqual(reviewVerdict(output), expected, output);
  // Three backticks inside a finding don't open the fence.
  const ticks = {
    items: [
      {
        id: "F1",
        severity: "P2",
        introduced: true,
        text: "a.ts:1: strips ``` and ```json fences",
      },
    ],
  };
  assert.equal(
    reviewVerdict(
      `I'll wait for the type check to finish.\n\`\`\`json\n${JSON.stringify(ticks, null, 2)}\n\`\`\``,
    )?.items?.[0]?.text,
    "a.ts:1: strips ``` and ```json fences",
  );
  // An example quoted within a line, or an object nested inside unfinished
  // JSON, is not a top-level verdict.
  for (const output of [
    `Verdict: ${json}`,
    'If nothing blocks, the reply is {"items":[]}',
    '> {"items":[]}',
    'Draft: {"items":[\n{"items":[]}',
    '{"items":[\n{"items":[]}',
    'Draft:\n{\n  "items": [],\n  "extra":\n{"items":[]}',
    `Earlier:\n{"status":"waiting"}\n${json}`,
    // A closing brace inside a string doesn't close the draft.
    'Draft: {"summary":"The parser printed }","review":\n{"items":[]}',
    'Draft: {"summary":"a \\" }","review":\n{"items":[]}',
    // Bare JSON inside an unclosed fence, or a closed one, isn't a verdict.
    'I have not finished. The example response is:\n```json\n{"items":[]}',
    'Example:\n```\n{"items":[]}\n```\nStill checking.',
    // A fence opened inside an unfinished draft doesn't end it.
    'Draft: {"review":\n```json\n{"items":[]}\n```',
  ])
    assert.equal(reviewVerdict(output), undefined, output);
  // The last text is prose, or JSON that isn't a verdict: no verdict.
  for (const output of [
    `${json}\nI'll wait for the type check to finish.`,
    `\`\`\`json\n${json}\n\`\`\`\nStill checking.`,
    `${json}\n{"items":{}}`,
    `${json}\n{"status":"waiting"}`,
    `${json}\nAll done {}`,
  ])
    assert.equal(reviewVerdict(output), undefined, output);
});

test("a saved review shows each item once, as blocking or recorded, by its own findings", () => {
  const items = [
    { id: "F1", severity: "P0", introduced: false, text: "a.ts:1: old leak" },
    { id: "F2", severity: "P1", introduced: true, text: "a.ts:2: new bug" },
    { id: "F3", severity: "P2", introduced: true, text: "a.ts:3: nit" },
  ] as const;
  // Saved before only introduced items blocked: its pre-existing P0 blocked.
  const saved = {
    passed: false,
    findings: [
      "F1 (P0, pre-existing): a.ts:1: old leak",
      "F2 (P1): a.ts:2: new bug",
    ],
    items: [...items],
  };
  assert.deepEqual(recordedLines(saved.findings, saved.items), [
    "F3 (P2): a.ts:3: nit",
  ]);
  // Matched by id: an earlier wording of a finding isn't listed twice.
  assert.deepEqual(
    recordedLines(
      ["F2 (P1, late): a.ts:2: new bug Evidence (failed): npm test"],
      [{ ...items[1], evidence: "npm test" }],
    ),
    [],
  );
  // A verdict derived under today's bar records the pre-existing P0 instead.
  const current = reviewVerdict(JSON.stringify({ items }))!;
  assert.deepEqual(recordedLines(current.findings, current.items!), [
    "F1 (P0, pre-existing): a.ts:1: old leak",
    "F3 (P2): a.ts:3: nit",
  ]);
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
  // Down to a placeholder, the item still blocks and the withdrawal stands.
  assert.deepEqual(outcome(verdict("[redacted]", "[redacted]")), [
    false,
    ["F2"],
  ]);
});

test("the reviewer is asked for exactly the prior ids the validator requires", async () => {
  const { promptFor } = await import("../server/turn-context.ts");
  const round = (items: ReviewRound["items"]): ReviewRound[] => [
    { reviewExecutionId: "r1", revision: "a".repeat(40), items },
  ];
  const p1 = { severity: "P1" as const, introduced: true };
  // A round stored under the earlier protocol marks the late items that
  // didn't block; they still don't.
  const rounds = round([
    { ...p1, id: "F7" },
    { ...p1, id: "F13", severity: "P0" },
    { ...p1, id: "F14", severity: "P2" },
    { ...p1, id: "F15", introduced: false },
    { ...p1, id: "F18", late: true },
  ]);
  assert.deepEqual(requiredPrior(rounds), ["F7", "F13"]);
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
    /exactly one entry for each of these ids, and no others: F7, F13\./,
  );
  const clean = round([{ ...p1, id: "F18", late: true }]);
  assert.deepEqual(requiredPrior(clean), []);
  assert.match(prompt(clean), /left no blockers, so add no "prior"/);
});
