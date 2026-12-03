import type { ReviewFinding } from "./types.ts";

export const severities = ["P0", "P1", "P2", "P3"] as const;
/**
 * Bounds a verdict must fit, shared by the parser and the worker protocol so a
 * parsed verdict is never refused on its way to the application: a rendered
 * finding line stays within the protocol's 5,000 characters.
 */
export const reviewLimits = { items: 100, id: 20, text: 4800 };
/**
 * The review bar: only what the change introduced or worsened blocks, at P0 or
 * P1. A pre-existing item never blocks, P0 included; it stays for the owner.
 */
export const blocks = (f: ReviewFinding) =>
  f.introduced && (f.severity === "P0" || f.severity === "P1");
/** A finding as repairs, the delivery and the owner read it. */
export const findingLine = (f: ReviewFinding) =>
  `${f.id} (${f.severity}${f.introduced ? "" : ", pre-existing"}): ${f.text}`;
/**
 * The rated items a saved verdict recorded without blocking. The verdict's own
 * findings decide, not today's bar, so a review saved under an earlier bar
 * shows each item once and agrees with the verdict it reached.
 */
export const recordedLines = (findings: string[], items: ReviewFinding[]) => {
  const blocking = new Set(findings);
  return items.map(findingLine).filter((line) => !blocking.has(line));
};
