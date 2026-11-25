import type { ReviewFinding } from "./types.ts";

export const severities = ["P0", "P1", "P2", "P3"] as const;
/**
 * Bounds a verdict must fit, shared by the parser and the worker protocol so a
 * parsed verdict is never refused on its way to the application: a rendered
 * finding line stays within the protocol's 5,000 characters.
 */
export const reviewLimits = { items: 100, id: 20, text: 4800 };
/** The review bar: P0 always blocks, P1 when the change introduced or worsened it. */
export const blocks = (f: ReviewFinding) =>
  f.severity === "P0" || (f.severity === "P1" && f.introduced);
/** A finding as repairs, the delivery and the owner read it. */
export const findingLine = (f: ReviewFinding) =>
  `${f.id} (${f.severity}${f.introduced ? "" : ", pre-existing"}): ${f.text}`;
