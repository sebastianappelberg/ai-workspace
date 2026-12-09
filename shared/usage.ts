import type {
  Execution,
  ExecutionContext,
  FreshReason,
  TokenUsage,
} from "./types.ts";

/** Why a continuing session began a new conversation, for the owner. */
export const freshStartLabels: Record<FreshReason, string> = {
  merged: "after merge",
  provider: "on this provider",
  cold: "cache expired",
  build: "for the build",
  recovered: "after a failure",
  repair: "for the repair",
  missing: "earlier one removed",
};
/** The quiet activity line for a new conversation in a continuing session. */
export const freshStartLine = (reason: FreshReason) =>
  `Started a new conversation ${
    {
      merged: "after the merge",
      provider: "on this provider",
      cold: "because the cache expired on a long one",
      build: "for the build",
      recovered: "after a failure",
      repair: "for the repair, from the findings and the change",
      missing: "because the earlier one was no longer stored",
    }[reason]
  }; history and plan carried over`;

/** Every prompt token, whether the cache served it, stored it or neither. */
export const promptTokens = (u: TokenUsage) =>
  u.input + u.cacheRead + u.cacheWrite;

/** Share of prompt tokens read from the cache, or undefined without prompts. */
export function cacheHitRate(u: TokenUsage): number | undefined {
  const prompt = promptTokens(u);
  return prompt ? u.cacheRead / prompt : undefined;
}

/** Totals of several runs. The opening request stays the earliest one. */
export function addUsage(
  a: TokenUsage | undefined,
  b: TokenUsage | undefined,
): TokenUsage | undefined {
  if (!a || !b) return a ?? b;
  const optional = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const calls = optional(a.calls, b.calls),
    peakContext =
      a.peakContext === undefined && b.peakContext === undefined
        ? undefined
        : Math.max(a.peakContext ?? 0, b.peakContext ?? 0),
    closing = b.closing ?? a.closing,
    opening = a.opening ?? b.opening;
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    ...(calls === undefined ? {} : { calls }),
    ...(peakContext === undefined ? {} : { peakContext }),
    ...(closing === undefined ? {} : { closing }),
    ...(opening ? { opening } : {}),
  };
}

/** Compact token count, e.g. 950, 8.1k, 412k or 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** One line such as "412k in · 94% cached · 8.1k out · 23 calls · peak 96k". */
export function usageLine(u: TokenUsage): string {
  const rate = cacheHitRate(u);
  return [
    `${formatTokens(promptTokens(u))} in`,
    rate === undefined ? undefined : `${Math.round(rate * 100)}% cached`,
    `${formatTokens(u.output)} out`,
    u.calls === undefined
      ? undefined
      : `${u.calls} ${u.calls === 1 ? "call" : "calls"}`,
    u.peakContext === undefined
      ? undefined
      : `peak ${formatTokens(u.peakContext)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What an execution was given, without its breakdown, for compact reads. */
export const contextSummary = (context?: ExecutionContext) =>
  context && {
    bytes: context.bytes,
    promptBytes: context.promptBytes,
    resumed: context.resumed,
    ...(context.freshStart && { freshStart: context.freshStart }),
    ...(context.conversation?.compaction && {
      compaction: context.conversation.compaction,
    }),
    messages: context.messages,
    artifacts: context.artifacts,
  };

/** Rough token count of text: about four bytes per token for English, code and JSON. */
export const estimateTokens = (bytes: number) => Math.round(bytes / 4);

export interface BreakdownPart {
  /** Sent with every request, from an earlier turn, from this turn, or unexplained. */
  group: "harness" | "earlier" | "current" | "rest";
  name: string;
  tokens: number;
  /** Items behind the part, such as tool calls; absent for single amounts. */
  items?: number;
  /** Sized from bytes rather than reported by the provider. */
  estimated: boolean;
}
/**
 * What a turn's largest request held, from the conversation log the harness
 * keeps: its system prompt, then everything earlier turns and this turn added
 * to the conversation, by source. The log has no tool definitions, so they
 * remain with the estimates' error in the rest.
 */
export function conversationBreakdown(
  e: Pick<Execution, "usage" | "context">,
): BreakdownPart[] | undefined {
  const log = e.context?.conversation;
  const total = e.usage?.peakContext;
  if (!log || !total) return;
  const parts: BreakdownPart[] = [
    ...(log.system
      ? [
          {
            group: "harness" as const,
            name: "Harness system prompt",
            tokens: log.system,
            estimated: true,
          },
        ]
      : []),
    ...log.parts.map((p) => ({
      group: p.when,
      name: p.name,
      tokens: p.tokens,
      items: p.items,
      estimated: true,
    })),
  ];
  const rest = total - parts.reduce((sum, p) => sum + p.tokens, 0);
  if (rest > 0)
    parts.push({
      group: "rest",
      name: "Tool definitions and estimate error",
      tokens: rest,
      estimated: true,
    });
  return parts;
}
