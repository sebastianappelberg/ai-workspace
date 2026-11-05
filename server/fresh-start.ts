// When a continuing session starts a new native conversation between turns.
// Every rule is an event in the session's work: there is no size limit by
// itself, and a conversation that fits no rule resumes however large it is.
import type { FreshReason, Provider } from "../shared/types.ts";

/**
 * Claude's prompt cache lasts an hour from the start of the last request that
 * used it. A turn's end comes after that request, so this allows a margin.
 */
export const coldAfterMs = 55 * 60_000;
/**
 * Below this, resuming costs about what a fresh agent spends rebuilding its
 * context (one measured rebuild reached 143k), so the conversation stays.
 */
export const fullContext = 200_000;

export function freshReason(c: {
  harness: Provider;
  editable: boolean;
  workspace: boolean;
  /** When the session's work last merged. */
  mergedAt?: string;
  /** The conversation's latest turn. */
  lastRunAt: string;
  lastRunEditable: boolean;
  contextTokens: number;
  /** Another provider has worked in this session since that turn. */
  otherProviderSince: boolean;
  now: number;
}): FreshReason | undefined {
  if (c.mergedAt && c.lastRunAt < c.mergedAt) return "merged";
  if (c.otherProviderSince) return "provider";
  if (c.contextTokens < fullContext) return;
  // Codex's cache lifetime and pricing are unknown, so its turns only record it.
  if (c.harness === "claude" && c.now - Date.parse(c.lastRunAt) >= coldAfterMs)
    return "cold";
  // In a Workspace session Build only allows writes; it follows no approved plan.
  if (c.editable && !c.lastRunEditable && !c.workspace) return "build";
}
