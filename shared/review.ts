import type {
  Delivery,
  PriorFinding,
  ReviewFinding,
  ReviewRound,
  ReviewVerdict,
} from "./types.ts";

export const severities = ["P0", "P1", "P2", "P3"] as const;
/** What a re-review says about each item that blocked in the round before. */
export const priorStatuses = ["fixed", "not-fixed", "withdrawn"] as const;
/** How a late P1's reproduction was obtained; claiming one makes it block (`blocks`). */
export const reproductions = ["failed", "steps"] as const;
/**
 * Bounds a verdict must fit, shared by the parser and the worker protocol so a
 * parsed verdict is never refused on its way to the application: a rendered
 * finding line stays within the protocol's 5,000 characters. A delivery keeps
 * its last `rounds` reviews.
 */
export const reviewLimits = {
  items: 100,
  id: 20,
  text: 4800,
  evidence: 2000,
  line: 5000,
  rounds: 12,
};
/**
 * A finding or prior id: `F`, `P` or `L` and 1–3 digits (`F1`, `P12`). A
 * closed format, never free text, that can't hold a credential, so masking
 * never changes it: ids are stored in rounds and published in follow-ups.
 */
export const reviewId = /^[FPL]\d{1,3}$/;
/**
 * The review bar, decided from structured fields only, never from text, so
 * masking or clipping text can't change it. Only what the change
 * introduced, worsened or made reachable blocks: a P0 always, a P1 unless
 * it is late (in code earlier rounds reviewed and the repair didn't touch)
 * without a `reproduction` claim (a check the reviewer ran failed, or exact
 * steps it couldn't run here). A pre-existing item never blocks, whatever
 * its rating: it is a follow-up.
 */
export const blocks = (
  f: Pick<ReviewFinding, "severity" | "introduced" | "late" | "reproduction">,
) =>
  f.introduced &&
  (f.severity === "P0" ||
    (f.severity === "P1" && (!f.late || !!f.reproduction)));
/** A finding as repairs, the delivery and the owner read it. */
export const findingLine = (f: ReviewFinding) => {
  const line = `${f.id} (${[f.severity, ...(f.introduced ? [] : ["pre-existing"]), ...(f.late ? ["late"] : [])].join(", ")}): ${f.text}${f.evidence ? ` Evidence (${f.reproduction ?? "none"}): ${f.evidence}` : ""}`;
  // Bounded like any protocol finding, so a valid verdict is never refused.
  return line.length > reviewLimits.line
    ? `${line.slice(0, reviewLimits.line - 1)}…`
    : line;
};
/**
 * What a verdict rated. A verdict without items (an older reply format)
 * lists only blockers: each becomes an introduced P1 under a positional id.
 */
export const ratedItems = (v: ReviewVerdict): ReviewFinding[] =>
  v.items ??
  v.findings.map((text, i) => ({
    id: `L${i + 1}`,
    severity: "P1",
    introduced: true,
    text,
  }));
const followUp = "Follow-up: ";
/**
 * Non-blocking items the owner should still weigh: pre-existing items of
 * any rating and late items below the bar. They are recorded as follow-ups in
 * the delivery's notes, which its PR and merge commit list.
 */
export const followUps = (items: readonly ReviewFinding[]) =>
  items
    .filter((f) => !blocks(f) && (!f.introduced || !!f.late))
    .map((f) => `${followUp}${findingLine(f)}`);
/**
 * A delivery's notes after a review, retry or reuse: the new notes, keeping
 * every follow-up recorded earlier, so the owner gets them all at the end.
 */
export const withFollowUps = (
  earlier: readonly string[] = [],
  notes: readonly string[] = [],
) => [
  ...notes,
  ...earlier.filter((n) => n.startsWith(followUp) && !notes.includes(n)),
];
/**
 * The ids a re-review must account for in `prior`: every item that blocks in
 * the last round, by its stored rating. A stored round keeps `late` only on
 * items that don't block (`withRound`), so a late P0 or a late P1 with a
 * reproduction is listed like any blocker. The validator (`settleVerdict`)
 * and the reviewer's instructions both read this list, so they can't differ.
 */
export const requiredPrior = (rounds: readonly ReviewRound[] = []) =>
  (rounds.at(-1)?.items ?? []).filter(blocks).map((f) => f.id);
/**
 * A verdict judged against the delivery's earlier rounds, or why it is
 * incomplete. A re-review accounts in `prior`, exactly once each, for every
 * required id (`requiredPrior`): a not-fixed one is rated again and
 * still blocks, a fixed or withdrawn one is not rated again, and a
 * withdrawal says why. Accounts for other ids are dropped. `late` counts
 * only in a re-review and never for an item still open. Blocking is derived
 * again from the settled items.
 */
export function settleVerdict(
  v: ReviewVerdict,
  rounds: readonly ReviewRound[] = [],
): ReviewVerdict | { incomplete: string } {
  const open = requiredPrior(rounds);
  // A verdict without rated items (the older reply format) states its own
  // result whole, as before rounds, unless blockers are open: those need
  // rated items and an account in prior.
  if (!v.items)
    return open.length
      ? {
          incomplete: `${open.join(", ")} must be accounted for in prior, with rated items`,
        }
      : v;
  const ids = v.items.map((f) => f.id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) return { incomplete: `${twice} names more than one item` };
  const items = ratedItems(v).map(({ late, ...f }) =>
    late && rounds.length && !open.includes(f.id) ? { ...f, late } : f,
  );
  const prior = (v.prior ?? []).filter((p) => open.includes(p.id));
  const reason = incompleteAccount(open, items, prior);
  if (reason) return { incomplete: reason };
  const findings = items.filter(blocks).map(findingLine);
  return {
    ...v,
    passed: !findings.length,
    findings,
    items,
    ...(rounds.length && { prior }),
  };
}
/** Why a re-review's account of the last round's blockers is incomplete, if it is. */
function incompleteAccount(
  open: readonly string[],
  items: readonly ReviewFinding[],
  prior: readonly PriorFinding[],
) {
  for (const id of open) {
    const accounts = prior.filter((p) => p.id === id);
    if (accounts.length !== 1)
      return `${id} needs exactly one account in prior, found ${accounts.length}`;
    const [p] = accounts;
    const rated = items.filter((f) => f.id === id);
    if (p.status === "not-fixed" && !rated.some(blocks))
      return `${id} is not fixed, so it must be rated again and still block`;
    if (p.status !== "not-fixed" && rated.length)
      return `${id} is ${p.status}, so it can't be rated again`;
    if (p.status === "withdrawn" && !p.why?.trim())
      return `${id} is withdrawn without saying why`;
  }
}
/**
 * A delivery's rounds with this review appended, keeping the last
 * `reviewLimits.rounds`. A round copies no review text: ids, ratings, the
 * account of the round before, the revision and base it judged, and the
 * exact review artifact version holding the items whole. A late item keeps
 * `late` only while it doesn't block, so the stored rating says whether it
 * blocks.
 */
export function withRound(
  rounds: readonly ReviewRound[] = [],
  round: Omit<ReviewRound, "items" | "prior">,
  v: ReviewVerdict,
): ReviewRound[] {
  const items = ratedItems(v).map((f) => ({
    id: f.id,
    severity: f.severity,
    introduced: f.introduced,
    ...(f.late && !blocks(f) && { late: true }),
  }));
  const prior = v.prior?.map(({ id, status }) => ({ id, status }));
  return [
    ...rounds,
    { ...round, items, ...(prior?.length && { prior }) },
  ].slice(-reviewLimits.rounds);
}
/**
 * Text followed by the delivery's follow-ups (`followUps`) under "Known
 * follow-ups", within `limit` characters: they keep a quarter of it, the
 * text is cut to the rest, so neither displaces the other.
 */
export function appendFollowUps(
  text: string,
  d: Pick<Delivery, "notes">,
  limit: number,
) {
  const lines = (d.notes ?? [])
    .filter((note) => note.startsWith(followUp))
    .map((note) => `- ${note.slice(followUp.length)}`);
  if (!lines.length) return text.slice(0, limit);
  const budget = Math.min(6000, Math.floor(limit / 4));
  const more = "…\n- More are listed in the delivery's review artifacts.";
  let known = `## Known follow-ups\n\n${lines.join("\n")}`;
  if (known.length > budget)
    known = `${known.slice(0, budget - more.length)}${more}`;
  return `${text.slice(0, limit - known.length - 2)}\n\n${known}`;
}
/**
 * The rated items a saved verdict recorded without blocking. The verdict's own
 * findings decide, not today's bar, so a review saved under an earlier bar
 * shows each item once and agrees with the verdict it reached.
 */
export const recordedLines = (findings: string[], items: ReviewFinding[]) => {
  const blocking = new Set(findings);
  return items.map(findingLine).filter((line) => !blocking.has(line));
};
