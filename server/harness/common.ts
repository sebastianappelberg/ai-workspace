// What every harness adapter implements, and the helpers adapters share.
// Adapters import only this folder and shared/, so the worker modules that
// run them (execution, providers, turn-harness, harnesses, logins) depend on
// the adapters and never the other way round.
import type {
  ActivityKind,
  ConversationLog,
  ConversationPart,
  HarnessModel,
  Provider,
  TokenUsage,
} from "../../shared/types.ts";
import { estimateTokens, promptTokens } from "../../shared/usage.ts";

export type Auth = Record<string, unknown>;
export type StreamEvent = Record<string, unknown>;

export const asRecord = (
  value: unknown,
): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** A subscription login: the file in an agent home and how to judge it. */
export interface CredentialRule {
  /** The login file, relative to the agent home. */
  file: string;
  /** The worker setting that names the shared login file. */
  configKey: "codexAuthFile" | "claudeCredentialsFile" | "agyCredentialsFile";
  /** Its variable, for messages about a missing setting. */
  setting: string;
  missing: string;
  valid: (auth: Auth) => boolean;
  invalid: string;
  forHome: (auth: Auth) => Auth;
  refreshedAt: (auth: Auth) => number;
  expiresAt: (auth: Auth) => number;
  sameAccount: (a: Auth, b: Auth) => boolean;
  /** How far ahead of now a refreshed login may claim to be. */
  horizon: number;
  /** Harness-specific checks a refreshed login must also pass. */
  plausible?: (refreshed: Auth, refreshedAt: number) => boolean;
}

export interface RunSpec {
  model: string;
  effort?: string;
  sessionId?: string;
  instructionsFile?: string;
  /** The JSON Schema the reply must match, for `outputSchema` harnesses. */
  outputSchema?: { json: string; file: string };
}

export interface ActivityEntry {
  kind: ActivityKind;
  title: string;
  detail?: string;
}

/** Usage a meter has gathered so far; adapters fill it from stream events. */
export interface MeterState {
  requests: Map<string, Tokens>;
  current?: Tokens;
  total?: Tokens;
  turns?: number;
}

/** What one run's stream says, gathered event by event. */
export interface StreamParser {
  event(e: StreamEvent): void;
  finish(): {
    output: string;
    nativeId?: string;
    actualModel?: string;
    failed: boolean;
    error: string;
    /** A structured limit rejection, with its reset (epoch milliseconds). */
    rejected?: { resetAt?: number };
    /** The run failed on a usage limit, by the provider's own account. */
    limitError?: boolean;
  };
}

/** A harness release the agent image installs. */
export interface Release {
  version: string;
  /** Further Dockerfile build arguments that install it, such as its download. */
  args?: Record<string, string>;
}

export interface ConversationMeasure {
  entry(e: StreamEvent, when: Turn): void;
  finish(): ConversationLog;
}

export interface ConversationRunUsage {
  entry(e: StreamEvent, when: Turn): void;
  finish(): TokenUsage | undefined;
}

export interface HarnessAdapter {
  id: Provider;
  image: {
    /** Where the newest release comes from, for messages. */
    source: string;
    /** The newest release, looked up by the worker before rebuilding the image. */
    latest(fetcher: typeof fetch): Promise<Release>;
    /** The image label recording its version. */
    label: string;
    /** The Dockerfile build argument that selects its version. */
    buildArg: string;
  };
  /** Starts the harness from the image's read-only paths, never from PATH. */
  command: string[];
  /** Arguments after `command` for a run. */
  args(run: RunSpec, prompt: string): string[];
  /** Throws when the image's harness no longer accepts the worker's flags. */
  verify(
    probe: (...args: string[]) => Promise<string>,
    argv: (run: RunSpec, prompt: string) => string[],
  ): Promise<void>;
  /** Its configuration directory, relative to the agent home. */
  homeDir: string;
  /**
   * Folders in the agent home, "/"-separated, holding only what the harness
   * rebuilds or never reads again (debug logs, shell snapshots). Retention
   * removes their entries once unchanged for its period.
   */
  disposable?: string[];
  /** Variables pointing the harness at its directory in /home/agent. */
  env: Record<string, string>;
  credentials: CredentialRule;
  login: {
    /** The harness's own sign-in, inside the login container. */
    command: string[];
    /** Only pages on these hosts are relayed to the owner. */
    hosts: string[];
    /** What the owner needs from the output, given the first trusted page. */
    prompt(
      text: string,
      url: string,
    ): { url: string; userCode?: string; needsCode?: boolean } | undefined;
  };
  /** Repository instructions are supplied in a context file. */
  instructionsFile: boolean;
  /** Whether it can hold a run's reply to a JSON Schema (`RunSpec.outputSchema`). */
  outputSchema: boolean;
  stream: {
    /** Each streamed reply replaces the last, or adds to it. */
    reply: "replace" | "append";
    nativeId(e: StreamEvent): unknown;
    progress(e: StreamEvent): { reply?: string; progress?: string };
    activity(e: StreamEvent): ActivityEntry[];
    /** For harnesses whose messages arrive in pieces: one run's activity,
     * which assembles each message before recording it. */
    activityReader?(): (e: StreamEvent) => ActivityEntry[];
    usage(e: StreamEvent, meter: MeterState): void;
    parser(): StreamParser;
    /** The run failed signing in before any inference or tool ran. */
    authFailure(log: string, stderr: string): boolean;
  };
  conversation: {
    /** Where native conversation logs live, relative to the agent home. */
    root: string[];
    /** Paths relative to root use "/" on every host. */
    matches(file: string, id: string): boolean;
    /**
     * The conversation an entry under `root` (relative, "/"-separated) holds
     * as a whole, for harnesses whose layout tells; an entry it doesn't name
     * is kept. Retention removes conversations no later turn resumes.
     */
    idOf?(entry: string): string | undefined;
    /** What the conversation holds, for harnesses whose log tells. */
    measure?(log: string, start: number): ConversationLog;
    /** Streaming version of `measure`. */
    measureStream?(): ConversationMeasure;
    /** One run's usage from its log, for harnesses whose stream reports totals. */
    runUsage?(before: string, appended: string): TokenUsage | undefined;
    /** Streaming version of `runUsage`. */
    runUsageStream?(): ConversationRunUsage;
  };
  /** The models the installed harness offers, probed with `inImage`. */
  catalog(
    inImage: (args: string[]) => Promise<string>,
  ): Promise<HarnessModel[]>;
}

const versionPattern = /^\d+\.\d+\.\d+/;
/** A native conversation's identity, as Claude and Codex write it. */
export const conversationUuid =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** The latest release of an npm package. */
export async function npmRelease(
  name: string,
  fetcher: typeof fetch,
): Promise<Release> {
  const response = await fetcher(
    `https://registry.npmjs.org/${name.replace("/", "%2f")}/latest`,
    { signal: AbortSignal.timeout(20_000) },
  );
  if (!response.ok)
    throw new Error(`npm registry returned ${response.status} for ${name}`);
  const { version } = (await response.json()) as { version?: unknown };
  if (typeof version !== "string" || !versionPattern.test(version))
    throw new Error(`Unexpected version for ${name}`);
  return { version };
}
export const isVersion = (value: unknown): value is string =>
  typeof value === "string" && versionPattern.test(value);

export type Tokens = Omit<
  TokenUsage,
  "calls" | "peakContext" | "closing" | "opening"
>;
export const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export const withRequests = (
  total: Tokens,
  requests: Tokens[],
  calls?: number,
) => ({
  ...total,
  ...(requests.length || calls ? { calls: requests.length || calls } : {}),
  ...(requests.length
    ? {
        peakContext: Math.max(...requests.map(promptTokens)),
        closing: promptTokens(requests.at(-1)!),
        opening: {
          prompt: promptTokens(requests[0]),
          cacheRead: requests[0].cacheRead,
        },
      }
    : {}),
});

/** Requests count an image at roughly this many tokens. */
export const imageTokens = 1600;
export const contextRead = (input: unknown) =>
  /\/context\//.test(
    typeof input === "string" ? input : JSON.stringify(input ?? ""),
  );
export const snippet = (text: string) =>
  text.replace(/\s+/g, " ").trim().slice(0, 100);
export const textTokens = (text: unknown) =>
  estimateTokens(
    Buffer.byteLength(
      typeof text === "string" ? text : JSON.stringify(text ?? ""),
    ),
  );
/** Names stay well inside the 300 characters completion accepts. */
export const label = (text: string) =>
  text.length > 200 ? `${text.slice(0, 199)}…` : text;
/** Tallies a conversation log by source, split where this run began. */
export class Tally {
  private parts = new Map<string, ConversationPart>();
  private items: ConversationLog["largest"] = [];
  private compacted = false;
  private compaction?: NonNullable<ConversationLog["compaction"]>;
  system?: number;
  add(name: string, when: Turn, tokens: number, item?: string) {
    name = label(name);
    const key = `${when}:${name}`;
    const part = this.parts.get(key) ?? { name, when, tokens: 0, items: 0 };
    part.tokens += tokens;
    part.items += 1;
    this.parts.set(key, part);
    if (item && tokens) this.items.push({ name: label(item), when, tokens });
  }
  /** After compaction, only what follows is in the conversation. */
  compact(when: Turn, preTokens?: number) {
    this.parts.clear();
    this.items = [];
    this.compacted = true;
    if (when === "current")
      this.compaction = {
        count: (this.compaction?.count ?? 0) + 1,
        ...(preTokens ? { preTokens } : {}),
      };
  }
  log(): ConversationLog {
    const bySize = (a: { tokens: number }, b: { tokens: number }) =>
      b.tokens - a.tokens;
    return {
      ...(this.system ? { system: this.system } : {}),
      parts: [...this.parts.values()]
        .filter((p) => p.tokens)
        .sort(bySize)
        .slice(0, 100),
      largest: this.items.sort(bySize).slice(0, 8),
      ...(this.compacted ? { compacted: true } : {}),
      ...(this.compaction ? { compaction: this.compaction } : {}),
    };
  }
}
export type Turn = ConversationPart["when"];
/** Log entries with whether they precede this run, which began at byte `start`. */
export function* entries(log: string, start: number) {
  let position = 0;
  for (const line of log.split("\n")) {
    const when: Turn = position < start ? "earlier" : "current";
    position += Buffer.byteLength(line) + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const e = asRecord(parsed);
    if (e) yield { e, when };
  }
}

export const firstLine = (text: string) =>
  text.trim().split("\n", 1)[0].slice(0, 300) || "(empty)";
export const pretty = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);
export function toolSummary(name: string, input: unknown): string {
  const record = asRecord(input);
  const value = record
    ? (record.command ??
      record.file_path ??
      record.path ??
      record.pattern ??
      record.url ??
      record.query ??
      record.description ??
      Object.values(record).find((v) => typeof v === "string"))
    : undefined;
  return value === undefined ? name : `${name} · ${firstLine(String(value))}`;
}
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((b) => {
        const block = asRecord(b);
        return block?.type === "text" ? block.text : `[${block?.type}]`;
      })
      .join("\n");
  return pretty(content);
}
/** The text of an error a harness reported, however it nested it. */
export const errorText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "message" in value)
    return errorText(value.message);
  return "";
};
/** What a planning run passes, so a flag check covers every flag. */
export const probeRun: RunSpec = {
  model: "probe",
  effort: "high",
  instructionsFile: "/tmp/repository-instructions.md",
  outputSchema: { json: '{"type":"object"}', file: "/tmp/schema.json" },
};
