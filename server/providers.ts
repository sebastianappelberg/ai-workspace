import type {
  Provider,
  PriorFinding,
  ReviewFinding,
  ReviewVerdict,
  TokenUsage,
} from "../shared/types.ts";
import {
  blocks,
  findingLine,
  priorStatuses,
  reproductions,
  reviewId,
  reviewLimits,
  severities,
} from "../shared/review.ts";
import { addUsage } from "../shared/usage.ts";
import { harnessInfo } from "../shared/harnesses.ts";
import {
  adapterOf,
  asRecord,
  firstLine,
  harnesses,
  withRequests,
  type ActivityEntry,
  type MeterState,
  type StreamEvent,
  type Tokens,
} from "./harness/index.ts";
export {
  claudeConversation,
  codexConversation,
  codexRolloutUsage,
} from "./harness/index.ts";
export type { ActivityEntry } from "./harness/index.ts";
export interface ProviderResult {
  output: string;
  nativeId?: string;
  failed: boolean;
  limited: boolean;
  /** When a limited run's exhausted window resets, as the provider reported it (ISO). */
  resetAt?: string;
  actualModel?: string;
  error?: string;
  usage?: TokenUsage;
}
/**
 * Counts tokens from harness output one line at a time, so long runs keep
 * every request. Claude reports each request in its message_start and
 * message_delta stream events; its assistant events repeat a request's usage
 * per content block, before the final output count, so they are ignored.
 * Claude's result usage covers this run only, while its cost and modelUsage
 * accumulate over a resumed conversation. Codex's turn.completed usage is the
 * thread's running total, so it is this run's usage only for a new thread;
 * codexRolloutUsage measures resumed threads. Each adapter reads its events.
 */
export type ParsedJsonLine =
  { ok: true; event?: Record<string, unknown> } | { ok: false };

/** Parses one JSONL stdout line, distinguishing non-JSON text from valid non-object JSON. */
export function parseJsonLine(line: string): ParsedJsonLine {
  try {
    return { ok: true, event: asRecord(JSON.parse(line)) };
  } catch {
    return { ok: false };
  }
}

/** Keeps the trailing `maxChars` characters of a stream with O(1) amortized appends. */
export class TailBuffer {
  private chunks: string[] = [];
  private _length = 0;
  private _truncated = false;
  readonly maxChars: number;
  constructor(maxChars: number) {
    this.maxChars = maxChars;
  }
  append(text: string) {
    if (!text) return;
    if (this.maxChars <= 0) {
      this._truncated = true;
      return;
    }
    if (text.length >= this.maxChars) {
      this.chunks = [text.slice(-this.maxChars)];
      this._length = this.maxChars;
      this._truncated = true;
      return;
    }
    this.chunks.push(text);
    this._length += text.length;
    while (
      this.chunks.length > 1 &&
      this._length - this.chunks[0].length >= this.maxChars
    ) {
      this._length -= this.chunks[0].length;
      this.chunks.shift();
      this._truncated = true;
    }
    if (this._length > this.maxChars + (this.maxChars >> 2)) {
      const joined = this.chunks.join("");
      this.chunks = [joined.slice(-this.maxChars)];
      this._length = this.maxChars;
      this._truncated = true;
    }
  }
  get truncated() {
    return this._truncated || this._length > this.maxChars;
  }
  toString() {
    if (!this.chunks.length) return "";
    const joined =
      this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
    return joined.length > this.maxChars
      ? joined.slice(-this.maxChars)
      : joined;
  }
}

export class UsageMeter implements MeterState {
  requests = new Map<string, Tokens>();
  current?: Tokens;
  total?: Tokens;
  turns?: number;
  private harness: Provider;
  constructor(harness: Provider) {
    this.harness = harness;
  }
  event(e: StreamEvent) {
    harnesses[this.harness].stream.usage(e, this);
  }
  line(line: string) {
    const parsed = parseJsonLine(line);
    if (parsed.ok && parsed.event) this.event(parsed.event);
  }
  usage(): TokenUsage | undefined {
    const requests = [...this.requests.values()];
    const total =
      this.total ??
      requests.reduce<Tokens | undefined>(
        (sum, r) => addUsage(sum, r) as Tokens,
        undefined,
      );
    return total && withRequests(total, requests, this.turns);
  }
}
/**
 * Incrementally parses one harness stdout stream as lines arrive, keeping only
 * bounded diagnostic tails for auth-failure retries, limits and provider.log.
 */
export class ProviderStream {
  private parser;
  private meter;
  private stray: string[] = [];
  private strayChars = 0;
  private readonly maxStrayChars = 32_768;
  private tail;
  private harness: Provider;
  constructor(harness: Provider, tailChars = 256_000) {
    this.harness = harness;
    this.parser = harnesses[harness].stream.parser();
    this.meter = new UsageMeter(harness);
    this.tail = new TailBuffer(tailChars);
  }
  appendRaw(text: string) {
    this.tail.append(text);
  }
  line(line: string, parsed: ParsedJsonLine = parseJsonLine(line)) {
    if (parsed.ok) {
      if (parsed.event) {
        this.meter.event(parsed.event);
        this.parser.event(parsed.event);
      }
      return;
    }
    // Non-JSON output, such as a CLI usage-limit notice, is failure evidence.
    if (!line.trim()) return;
    const clipped =
      line.length > this.maxStrayChars ? line.slice(-this.maxStrayChars) : line;
    this.stray.push(clipped);
    this.strayChars += clipped.length + 1;
    while (this.stray.length > 1 && this.strayChars > this.maxStrayChars) {
      const dropped = this.stray.shift()!;
      this.strayChars -= dropped.length + 1;
    }
  }
  usage(): TokenUsage | undefined {
    return this.meter.usage();
  }
  tailText(): string {
    return this.tail.toString();
  }
  isPreInferenceAuthFailure(stderr = ""): boolean {
    return (
      !this.tail.truncated &&
      preInferenceAuthFailure(this.harness, this.tail.toString(), stderr)
    );
  }
  finish(stderr = ""): ProviderResult {
    let { output, nativeId, actualModel, failed, error, rejected, limitError } =
      this.parser.finish();
    if (!output) {
      failed = true;
      error ||= "Provider returned no response";
    }
    // The worker already waited for any concurrent refresh before returning this.
    if (failed && this.isPreInferenceAuthFailure(stderr))
      error = `${authRenewal(this.harness)}\n${error}`;
    const usage = this.meter.usage();
    // Placeholder errors carry no provider text, so limits are also read from raw output.
    const evidence = failed
      ? [error, ...(output ? this.stray : [this.tail.toString()])].join("\n")
      : "";
    // A rejected rate_limit_event counts only when the run then fails: Claude
    // may continue on overage or a later window and still succeed.
    const limited =
      failed && (!!rejected || !!limitError || limitNotice.test(evidence));
    const resetAt =
      limited && rejected?.resetAt
        ? new Date(rejected.resetAt).toISOString()
        : undefined;
    return {
      output,
      nativeId,
      failed,
      ...(error ? { error } : {}),
      limited,
      ...(resetAt ? { resetAt } : {}),
      actualModel,
      ...(usage ? { usage } : {}),
    };
  }
}
/** `stderr` identifies a Codex sign-in that could not be refreshed. */
export function parseProvider(
  harness: Provider,
  log: string,
  stderr = "",
): ProviderResult {
  const stream = new ProviderStream(harness, Math.max(256_000, log.length));
  stream.appendRaw(log);
  for (const line of log.split("\n")) stream.line(line);
  return stream.finish(stderr);
}
/** Provider limit wording, such as "You've hit your 5-hour limit · resets
 * 11pm (UTC)" or "Usage limit reached; resets at 3pm". Read only from failure
 * evidence, never from a successful reply. */
const limitNotice =
  /usage limit|quota exceeded|rate[-_ ]limit|hit your (\S+ )?limit|out of.*credits|resets? (at|in|\d{1,2}(:\d{2})? ?(am|pm)\b)/i;

/** A retry must not replay inference or a tool. Each harness recognises a
 * run that failed signing in before either: Claude by explicit zero API time
 * and usage, Codex by a spent refresh token on stderr (its JSON may then show
 * only errors). */
export function preInferenceAuthFailure(
  harness: string,
  log: string,
  stderr = "",
): boolean {
  return adapterOf(harness)?.stream.authFailure(log, stderr) ?? false;
}
const authRenewal = (harness: Provider) =>
  `The ${harnessInfo[harness].name} sign-in could not be refreshed. Sign in again in Settings → Subscriptions.`;

export function progressFromEvent(
  harness: Provider,
  e: StreamEvent,
): { reply?: string; progress?: string; nativeId?: string } {
  const stream = harnesses[harness].stream;
  const nativeId = stream.nativeId(e);
  const native = typeof nativeId === "string" && nativeId ? { nativeId } : {};
  return { ...native, ...stream.progress(e) };
}
export function progressEvent(
  harness: Provider,
  line: string,
): { reply?: string; progress?: string; nativeId?: string } {
  const parsed = parseJsonLine(line);
  if (!parsed.ok || !parsed.event) return {};
  return progressFromEvent(harness, parsed.event);
}
/**
 * Everything the harness reports while working, one entry per stream event.
 * Only per-token deltas are left out; the assembled message follows them.
 */
export function activityEvents(
  harness: Provider,
  line: string,
): ActivityEntry[] {
  return activityReader(harness)(line);
}
/** One run's activity, line by line. A harness that streams a message in
 * pieces records it once assembled. */
export function activityReader(harness: Provider) {
  const stream = harnesses[harness].stream;
  const read = stream.activityReader?.() ?? stream.activity;
  return (
    line: string,
    parsed: ParsedJsonLine = parseJsonLine(line),
  ): ActivityEntry[] => {
    if (!parsed.ok)
      return line.trim()
        ? [{ kind: "event", title: firstLine(line), detail: line }]
        : [];
    if (!parsed.event) return [];
    return read(parsed.event);
  };
}
// Long texts are cut to fit the protocol rather than losing the verdict.
const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const nonEmpty = (v: unknown): v is string =>
  typeof v === "string" && !!v.trim();
// Ids are stored and published, so they are identifiers, never free text.
const isId = (v: unknown) => typeof v === "string" && reviewId.test(v.trim());
const isFinding = (raw: unknown): raw is ReviewFinding => {
  const f = asRecord(raw);
  return (
    !!f &&
    isId(f.id) &&
    (severities as readonly unknown[]).includes(f.severity) &&
    typeof f.introduced === "boolean" &&
    nonEmpty(f.text) &&
    (f.late == null || typeof f.late === "boolean") &&
    (f.reproduction == null ||
      (reproductions as readonly unknown[]).includes(f.reproduction)) &&
    (f.evidence == null || typeof f.evidence === "string")
  );
};
const isPrior = (raw: unknown): raw is PriorFinding => {
  const p = asRecord(raw);
  return (
    !!p &&
    isId(p.id) &&
    (priorStatuses as readonly unknown[]).includes(p.status) &&
    (p.why == null || typeof p.why === "string")
  );
};
/** Whether a stored review recorded a pass when saved, not re-derived today. */
export function storedPass(content: string) {
  try {
    const v = JSON.parse(content);
    return (
      v?.passed === true && Array.isArray(v.findings) && !v.findings.length
    );
  } catch {
    return false;
  }
}
/**
 * A stored passing review as reuse reads it: the verdict as stored, or, for
 * one saved before today's rules (an older id, say), its pass and metadata
 * only. A review stored as failing is never reused.
 */
export function storedReview(content: string): ReviewVerdict | undefined {
  if (!storedPass(content)) return;
  const verdict = reviewVerdict(content);
  if (verdict) return verdict;
  const { notes, summary, validation } = JSON.parse(content);
  return reviewVerdict(
    JSON.stringify({
      passed: true,
      findings: [],
      ...(strings(notes) && { notes }),
      ...(nonEmpty(summary) && { summary }),
      ...(strings(validation) && { validation }),
    }),
  );
}
/**
 * The JSON a review ends with: the whole output, or, when a reviewer wrote
 * prose before it (Antigravity joins every reply of a run), a verdict on lines
 * of its own that ends the text: a fenced block that closes on the last line,
 * or a top-level object from the first line that opens with a brace. Either
 * must start at the top level of the text before it: outside any fence, and
 * with every bracket that text opened outside a string closed, so an object
 * inside an unfinished draft or an unclosed fence never counts, nor does an
 * example quoted within a line. Only one candidate is parsed.
 */
function verdictJson(output: string): unknown {
  const text = output.trim();
  const parse = (json: string): { value: unknown } | undefined => {
    try {
      return { value: JSON.parse(json) };
    } catch {
      return undefined;
    }
  };
  const whole = parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim());
  if (whole) return whole.value;
  const lines = text.split(/\r?\n/);
  // Brackets opened outside strings and fences; a JSON string can't span
  // lines, so neither a fence line nor a line's start is inside one.
  let depth = 0,
    fence: number | undefined;
  for (const [i, line] of lines.entries()) {
    if (fence === undefined) {
      if (/^```[\w-]*[ \t]*$/.test(line)) {
        fence = i;
        continue;
      }
      if (depth === 0 && line.startsWith("{"))
        return parse(lines.slice(i).join("\n"))?.value;
      let quoted = false;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if (quoted) {
          if (ch === "\\") c++;
          else if (ch === '"') quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") depth--;
      }
    } else if (/^```[ \t]*$/.test(line)) {
      if (i === lines.length - 1)
        return depth === 0 && /^```(?:json)?[ \t]*$/.test(lines[fence]!)
          ? parse(lines.slice(fence + 1, -1).join("\n"))?.value
          : undefined;
      fence = undefined;
    }
  }
  return;
}
/**
 * A reviewer's JSON verdict, or undefined when it is missing or malformed.
 * With rated `items`, `passed` and `findings` are derived from the review bar,
 * so the verdict can't contradict itself; parsing a derived verdict again
 * gives the same verdict. Without items, the legacy shape must agree with
 * itself: passed exactly when there are no findings.
 */
export function reviewVerdict(output: string): ReviewVerdict | undefined {
  const v = asRecord(verdictJson(output));
  if (!v) return;
  const notes =
    v.notes === undefined ? undefined : strings(v.notes) ? v.notes : null;
  const summary =
    v.summary === undefined
      ? undefined
      : nonEmpty(v.summary)
        ? v.summary
        : null;
  const validation =
    v.validation === undefined
      ? undefined
      : strings(v.validation)
        ? v.validation
        : null;
  if (notes === null || summary === null || validation === null) return;
  const rest: {
    notes?: string[];
    summary?: string;
    validation?: string[];
    prior?: PriorFinding[];
  } = {
    ...(notes !== undefined && { notes }),
    ...(summary !== undefined && { summary }),
    ...(validation !== undefined && { validation }),
  };
  if (
    v.prior != null &&
    (!Array.isArray(v.prior) ||
      v.prior.length > reviewLimits.items ||
      !v.prior.every(isPrior))
  )
    return;
  // A re-review's account of the round before; blocking is judged against
  // it when the review is recorded (`settleVerdict`).
  const prior: PriorFinding[] | undefined = Array.isArray(v.prior)
    ? v.prior.map((p) => ({
        id: p.id.trim(),
        status: p.status,
        ...(p.why?.trim() && {
          why: clip(p.why.trim(), reviewLimits.evidence),
        }),
      }))
    : undefined;
  if (prior) rest.prior = prior;
  if (v.items !== undefined) {
    if (
      !Array.isArray(v.items) ||
      v.items.length > reviewLimits.items ||
      !v.items.every(isFinding)
    )
      return;
    const items: ReviewFinding[] = v.items.map((f) => ({
      id: f.id.trim(),
      severity: f.severity,
      introduced: f.introduced,
      text: clip(f.text.trim(), reviewLimits.text),
      ...(f.late && { late: true }),
      ...(f.reproduction && { reproduction: f.reproduction }),
      ...(f.evidence?.trim() && {
        evidence: clip(f.evidence.trim(), reviewLimits.evidence),
      }),
    }));
    const findings = items.filter(blocks).map(findingLine);
    return { passed: !findings.length, findings, items, ...rest };
  }
  if (
    typeof v.passed === "boolean" &&
    Array.isArray(v.findings) &&
    v.findings.every(nonEmpty) &&
    v.passed === (v.findings.length === 0)
  )
    return { passed: v.passed, findings: v.findings, ...rest };
  return;
}
