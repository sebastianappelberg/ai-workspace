import type { Execution, TokenUsage } from "./types.ts";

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
  /** Sent with every request, from an earlier turn, from this turn, or unexplained. */
  group: "harness" | "earlier" | "current" | "rest";
  name: string;
  tokens: number;
  /** Sized from bytes rather than reported by the provider. */
  estimated: boolean;
}
export interface ConversationBreakdown {
  /** The turn's largest request, as the provider reported it. */
  total: number;
  parts: BreakdownPart[];
  /** Earlier turns of the native conversation, and how many have figures. */
  earlierTurns: number;
  measuredTurns: number;
  /** Earlier parts exceeded the measured earlier conversation and were scaled
   * down to it: the harness compacted or dropped some of it. */
  compacted: boolean;
}
type Turn = Pick<
  Execution,
  "id" | "harness" | "sessionIdNative" | "usage" | "context"
>;
const largestFirst = (parts: Map<string, number>, limit: number) => {
  const sorted = [...parts].sort((a, b) => b[1] - a[1]);
  const rest = sorted.slice(limit).reduce((sum, [, n]) => sum + n, 0);
  return [
    ...sorted.slice(0, limit),
    ...(rest ? [["Other tool results", rest] as [string, number]] : []),
  ];
};
/** Estimated tokens of one turn's own contributions, by source. */
function turnParts(turn: Turn, current: boolean) {
  const context = turn.context!;
  const tools = new Map<string, number>();
  for (const tool of context.tools ?? [])
    tools.set(`${tool.name} results`, estimateTokens(tool.bytes));
  const parts: [string, number, boolean][] = largestFirst(tools, 6).map(
    ([name, tokens]) => [name, tokens, true],
  );
  const written = new Map(
    (context.output ?? []).map((p) => [p.name, estimateTokens(p.bytes)]),
  );
  if (context.output) {
    parts.push(["Agent tool calls", written.get("Tool calls") ?? 0, true]);
    parts.push(["Agent messages", written.get("Messages") ?? 0, true]);
    // Reasoning stays in context within its own turn only.
    if (current && turn.usage?.reasoning)
      parts.push(["Reasoning", turn.usage.reasoning, false]);
  } else if (turn.usage)
    parts.push([
      "Agent output",
      current ? turn.usage.output : turn.usage.output - turn.usage.reasoning,
      false,
    ]);
  return { instructions: estimateTokens(context.promptBytes), parts };
}
/**
 * What a turn's largest request held. A resumed turn carries its native
 * conversation, so the earlier turns of that conversation are broken down by
 * the same sources as the turn itself: workbench instructions, what each tool
 * returned, and what the agent wrote. The harness's own system prompt and
 * tools come from the conversation's first measured request; byte sizes are
 * estimates; whatever the parts don't explain is left over.
 */
export function conversationBreakdown(
  executions: Turn[],
  id: string,
): ConversationBreakdown | undefined {
  const index = executions.findIndex((x) => x.id === id);
  const turn = executions[index];
  if (!turn?.usage?.peakContext || !turn.context) return;
  const earlier =
    turn.context.resumed && turn.sessionIdNative
      ? executions
          .slice(0, index)
          .filter(
            (x) =>
              x.harness === turn.harness &&
              x.sessionIdNative === turn.sessionIdNative,
          )
      : [];
  const measured = earlier.filter((x) => x.context);
  const parts: BreakdownPart[] = [];
  const first = [...measured, turn].find(
    (x) => !x.context!.resumed && x.usage?.opening,
  );
  const harness =
    first &&
    Math.max(
      0,
      first.usage!.opening!.prompt - estimateTokens(first.context!.promptBytes),
    );
  if (harness !== undefined)
    parts.push({
      group: "harness",
      name: "Harness system prompt and tools",
      tokens: harness,
      estimated: false,
    });
  const before = new Map<string, number>();
  let instructions = 0;
  for (const x of measured) {
    const own = turnParts(x, false);
    instructions += own.instructions;
    for (const [name, tokens] of own.parts)
      before.set(name, (before.get(name) ?? 0) + tokens);
  }
  let earlierParts: BreakdownPart[] = [
    ...(measured.length
      ? [
          {
            group: "earlier" as const,
            name: `Workbench instructions (×${measured.length})`,
            tokens: instructions,
            estimated: true,
          },
        ]
      : []),
    ...[...before]
      .sort((a, b) => b[1] - a[1])
      .map(([name, tokens]) => ({
        group: "earlier" as const,
        name,
        tokens,
        estimated: true,
      })),
  ];
  const own = turnParts(turn, true);
  // The first request of a resumed turn is the harness, the earlier
  // conversation and this turn's instructions.
  const opening = turn.usage.opening;
  const earlierMeasured =
    turn.context.resumed && opening
      ? opening.prompt - (harness ?? 0) - own.instructions
      : undefined;
  const attributed = earlierParts.reduce((sum, p) => sum + p.tokens, 0);
  const compacted =
    earlierMeasured !== undefined && attributed > Math.max(0, earlierMeasured);
  if (compacted)
    earlierParts = earlierParts.map((p) => ({
      ...p,
      tokens: Math.round(
        (p.tokens * Math.max(0, earlierMeasured!)) / attributed,
      ),
    }));
  parts.push(...earlierParts);
  parts.push({
    group: "current",
    name: "Workbench instructions",
    tokens: own.instructions,
    estimated: true,
  });
  for (const [name, tokens, estimated] of own.parts)
    parts.push({ group: "current", name, tokens, estimated });
  const rest =
    turn.usage.peakContext - parts.reduce((sum, p) => sum + p.tokens, 0);
  if (rest > 0)
    parts.push({
      group: "rest",
      name: "Not attributed",
      tokens: rest,
      estimated: true,
    });
  return {
    total: turn.usage.peakContext,
    parts: parts.filter((p) => p.tokens > 0),
    earlierTurns: earlier.length,
    measuredTurns: measured.length,
    compacted,
  };
}
