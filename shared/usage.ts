import type { ExecutionContext, TokenUsage } from "./types.ts";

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
    opening = a.opening ?? b.opening;
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    ...(calls === undefined ? {} : { calls }),
    ...(peakContext === undefined ? {} : { peakContext }),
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

/** Rough token count of text: about four bytes per token for English, code and JSON. */
export const estimateTokens = (bytes: number) => Math.round(bytes / 4);

export interface BreakdownPart {
  name: string;
  tokens: number;
  /** Sized from bytes rather than reported by the provider. */
  estimated: boolean;
}
/**
 * What a turn's largest request held. The harness's own part comes from the
 * measured first request; the workbench instructions and tool results are
 * estimated from their size; whatever the parts don't explain is left over.
 */
export function requestBreakdown(e: {
  usage?: TokenUsage;
  context?: ExecutionContext;
}): BreakdownPart[] | undefined {
  const { usage, context } = e;
  if (!usage?.peakContext || !context) return;
  const instructions = estimateTokens(context.promptBytes);
  const parts: BreakdownPart[] = [];
  if (usage.opening)
    parts.push({
      name: context.resumed
        ? "Harness and earlier conversation"
        : "Harness system prompt and tools",
      tokens: Math.max(0, usage.opening.prompt - instructions),
      estimated: false,
    });
  parts.push({
    name: "Workbench instructions",
    tokens: instructions,
    estimated: true,
  });
  const tools = context.tools ?? [];
  for (const tool of tools.slice(0, 6))
    parts.push({
      name: `${tool.name} results${tool.calls ? ` (${tool.calls})` : ""}`,
      tokens: estimateTokens(tool.bytes),
      estimated: true,
    });
  const otherTools = tools.slice(6).reduce((sum, t) => sum + t.bytes, 0);
  if (otherTools)
    parts.push({
      name: "Other tool results",
      tokens: estimateTokens(otherTools),
      estimated: true,
    });
  parts.push({
    name: "Agent output and reasoning",
    tokens: usage.output,
    estimated: false,
  });
  const rest =
    usage.peakContext - parts.reduce((sum, part) => sum + part.tokens, 0);
  if (rest > 0)
    parts.push({ name: "Not attributed", tokens: rest, estimated: true });
  return parts;
}
