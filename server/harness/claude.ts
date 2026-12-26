// Claude Code (@anthropic-ai/claude-code): a Claude subscription, stream-json
// events on stdout, and session transcripts under ~/.claude/projects.
import type {
  ConversationLog,
  Effort,
  HarnessModel,
} from "../../shared/types.ts";
import { modelDisplayName, efforts } from "../../shared/models.ts";
import { addUsage } from "../../shared/usage.ts";
import {
  Tally,
  asRecord,
  contextRead,
  count,
  entries,
  errorText,
  conversationUuid,
  firstLine,
  npmRelease,
  imageTokens,
  pretty,
  probeRun,
  resultText,
  textTokens,
  toolSummary,
  type ActivityEntry,
  type Auth,
  type ConversationMeasure,
  type HarnessAdapter,
  type StreamEvent,
  type Tokens,
  type Turn,
} from "./common.ts";

export const claudeTokens = (u: unknown, into?: Tokens): Tokens => {
  const usage = asRecord(u);
  const details = asRecord(usage?.output_tokens_details);
  return {
    input:
      usage?.input_tokens === undefined
        ? (into?.input ?? 0)
        : count(usage.input_tokens),
    cacheRead:
      usage?.cache_read_input_tokens === undefined
        ? (into?.cacheRead ?? 0)
        : count(usage.cache_read_input_tokens),
    cacheWrite:
      usage?.cache_creation_input_tokens === undefined
        ? (into?.cacheWrite ?? 0)
        : count(usage.cache_creation_input_tokens),
    output:
      usage?.output_tokens === undefined
        ? (into?.output ?? 0)
        : count(usage.output_tokens),
    reasoning:
      details?.thinking_tokens === undefined
        ? (into?.reasoning ?? 0)
        : count(details.thinking_tokens),
  };
};
/**
 * What a Claude conversation holds, from its session transcript: the system
 * prompt snapshot, the workbench prompt, harness reminders and context, what
 * each tool returned, and the agent's tool calls and messages. A message's
 * reasoning is its measured output less its text and tool calls, since
 * thinking is stored without its text. Tool definitions are not recorded.
 */
export function claudeConversationReader(): ConversationMeasure {
  const tally = new Tally();
  const tools = new Map<string, { name: string; label: string }>();
  const messages = new Map<
    string,
    { when: Turn; output: number; written: number }
  >();
  const userText = (e: StreamEvent, text: string, when: Turn) =>
    tally.add(
      e.isCompactSummary
        ? "Compaction summary"
        : /^\s*<system-reminder>/.test(text)
          ? "Harness reminders"
          : "Workbench instructions",
      when,
      textTokens(text),
    );
  return {
    entry(e, when) {
      const m = asRecord(e.message);
      if (e.type === "system" && e.subtype === "compact_boundary") {
        tally.compact(when, count(asRecord(e.compactMetadata)?.preTokens));
        messages.clear();
      } else if (e.type === "attachment") {
        const a = asRecord(e.attachment) ?? {};
        if (a.type === "prompt_snapshot")
          tally.system = textTokens(a.systemPrompt ?? "");
        else {
          const { type: _, ...rest } = a;
          tally.add("Harness reminders", when, textTokens(a.text ?? rest));
        }
      } else if (e.type === "assistant" && m) {
        const id = String(m.id ?? messages.size);
        const message = messages.get(id) ?? { when, output: 0, written: 0 };
        message.output =
          count(asRecord(m.usage)?.output_tokens) || message.output;
        for (const raw of Array.isArray(m.content) ? m.content : []) {
          const b = asRecord(raw);
          if (b?.type === "text") {
            const tokens = textTokens(b.text);
            message.written += tokens;
            tally.add("Agent messages", when, tokens);
          } else if (b?.type === "tool_use") {
            const tokens = textTokens(b.input ?? {});
            message.written += tokens;
            tally.add("Agent tool calls", when, tokens);
            tools.set(String(b.id), {
              name: contextRead(b.input) ? "Context files" : String(b.name),
              label: toolSummary(String(b.name), b.input),
            });
          }
        }
        messages.set(id, message);
      } else if (e.type === "user" && m) {
        if (typeof m.content === "string") userText(e, m.content, when);
        else
          for (const raw of Array.isArray(m.content) ? m.content : []) {
            const b = asRecord(raw);
            if (b?.type === "tool_result") {
              const tool = tools.get(String(b.tool_use_id));
              const content = Array.isArray(b.content)
                ? b.content
                : [b.content];
              const tokens = content.reduce<number>((sum, c) => {
                const part = asRecord(c);
                return (
                  sum +
                  (part?.type === "image"
                    ? imageTokens
                    : textTokens(
                        typeof c === "string" ? c : (part?.text ?? ""),
                      ))
                );
              }, 0);
              tally.add(
                `${tool?.name ?? "Tool"} results`,
                when,
                tokens,
                tool?.label,
              );
            } else if (b?.type === "text") userText(e, String(b.text), when);
            else if (b?.type === "image")
              tally.add("Images", when, imageTokens);
          }
      }
    },
    finish() {
      for (const message of messages.values())
        tally.add(
          "Reasoning",
          message.when,
          Math.max(0, message.output - message.written),
        );
      return tally.log();
    },
  };
}

export function claudeConversation(
  transcript: string,
  start: number,
): ConversationLog {
  const reader = claudeConversationReader();
  for (const { e, when } of entries(transcript, start)) reader.entry(e, when);
  return reader.finish();
}
/** Epoch milliseconds from a Claude reset time: unix seconds, milliseconds or ISO. */
function epochMs(value: unknown): number | undefined {
  const ms =
    typeof value === "number"
      ? value < 1e12
        ? value * 1000
        : value
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The latest reset among a rejected rate_limit_event's exhausted windows:
 * its own `resetsAt`, the window named by `rateLimitType`, and any
 * `unifiedWindows` entry that is itself rejected. Windows still allowed are
 * ignored, so a weekly window at 40% never delays a five-hour retry. */
function rejectedReset(info: Record<string, unknown>): number | undefined {
  const windows = asRecord(info.unifiedWindows) ?? {};
  const resets = [
    epochMs(info.resetsAt),
    ...Object.entries(windows).map(([name, w]) => {
      const win = asRecord(w);
      return name === info.rateLimitType || win?.status === "rejected"
        ? epochMs(win?.resetsAt)
        : undefined;
    }),
  ].filter((t): t is number => t !== undefined);
  return resets.length ? Math.max(...resets) : undefined;
}

/** Claude must report explicit zero API time and usage, rather than missing
 * metrics, for a failed run to count as one that never reached inference. */
function claudeRefreshFailure(log: string): boolean {
  let failed = false;
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    const event = asRecord(parsed);
    if (!event) return false;
    const message = asRecord(event.message);
    if (message?.content && !Array.isArray(message.content)) return false;
    const innerEvent = asRecord(event.event);
    const contentBlock = asRecord(innerEvent?.content_block);
    if (
      event.type === "user" ||
      event.type === "tool" ||
      (Array.isArray(message?.content) &&
        message.content.some((c) => asRecord(c)?.type !== "text")) ||
      (contentBlock && contentBlock.type !== "text")
    )
      return false;
    if (event.type === "result") {
      const usage = asRecord(event.usage);
      const modelUsage = asRecord(event.modelUsage);
      if (
        !event.is_error ||
        event.duration_api_ms !== 0 ||
        !usage ||
        [
          "input_tokens",
          "output_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
        ].some((k) => usage[k] !== 0) ||
        Object.keys(modelUsage ?? {}).length ||
        !/Failed to authenticate: OAuth session expired and could not be refreshed/i.test(
          typeof event.result === "string" ? event.result : "",
        )
      )
        return false;
      failed = true;
    }
  }
  return failed;
}

function parseClaudeEfforts(help: string): Effort[] {
  const listed = /--effort\s+<[^>]+>[^(]*\(([^)]*)\)/.exec(help)?.[1];
  const supported = (listed || "")
    .split(/[\s,]+/)
    .filter((value): value is Effort => efforts.includes(value as Effort));
  return supported.length ? supported : efforts;
}

// The SDK initialize handshake returns the installed CLI's model catalog without
// sending a user message or starting an inference. Only models leave the container;
// the initialize response also contains account metadata that we do not retain.
export const claudeCatalogProbe = `import subprocess,json,signal
def timed_out(*_):
 raise TimeoutError("Claude model catalog timed out")
signal.signal(signal.SIGALRM,timed_out)
signal.alarm(30)
p=subprocess.Popen(["claude","-p","--input-format","stream-json","--output-format","stream-json","--verbose","--strict-mcp-config","--mcp-config",'{"mcpServers":{}}',"--setting-sources","","--no-session-persistence"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
try:
 p.stdin.write(json.dumps({"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}})+"\\n");p.stdin.flush()
 for line in p.stdout:
  event=json.loads(line)
  if event.get("type")=="control_response" and event.get("response",{}).get("request_id")=="catalog":
   response=event["response"]
   if response.get("subtype")!="success": raise RuntimeError("Claude model catalog initialization failed: "+str(response.get("error","Unknown error")))
   print(json.dumps(response.get("response",{}).get("models",[])))
   break
 else: raise RuntimeError("Claude exited before reporting models")
finally:
 signal.alarm(0)
 p.terminate()
 try:p.wait(timeout=3)
 except subprocess.TimeoutExpired:p.kill();p.wait()
`;

export function parseClaudeModels(
  output: string,
  supported = efforts,
): HarnessModel[] {
  const catalog = JSON.parse(output) as {
    value: string;
    resolvedModel?: string;
    displayName: string;
    description?: string;
    supportedEffortLevels?: string[];
  }[];
  if (!Array.isArray(catalog) || !catalog.length)
    throw new Error("Claude reported an empty model catalog");
  const models = new Map<string, HarnessModel>();
  for (const model of catalog) {
    if (
      typeof model.value !== "string" ||
      typeof model.displayName !== "string"
    )
      throw new Error("Claude reported an invalid model catalog");
    if (model.value === "default") continue;
    const levels = model.supportedEffortLevels?.filter(
      (level): level is Effort => efforts.includes(level as Effort),
    );
    const available = levels?.length ? levels : supported;
    // Only family aliases are offered so sessions follow Claude updates. A
    // signed-in CLI can report a version (e.g. claude-fable-5-1[1m]) where
    // it would otherwise report the alias, so it is offered as that alias.
    const versioned = /^claude-([a-z]+)-\d+(?:-\d+)*(\[1m\])?$/.exec(
      model.value,
    );
    const id = versioned ? `${versioned[1]}${versioned[2] || ""}` : model.value;
    if (id !== model.value && models.has(id)) continue;
    const resolved = model.resolvedModel || (versioned && model.value);
    let name = resolved
      ? modelDisplayName(resolved)
      : /\b(?:Opus|Sonnet|Haiku|Fable)\s+\d+(?:\.\d+)+/.exec(
          `${model.displayName} ${model.description || ""}`,
        )?.[0] || model.displayName;
    if (id.endsWith("[1m]") && !name.includes("1M")) name += " (1M context)";
    models.set(id, {
      id,
      name,
      efforts: available,
    });
  }
  if (!models.size) throw new Error("Claude reported no selectable models");
  return [...models.values()];
}

function activity(e: StreamEvent): ActivityEntry[] {
  if (e.type === "stream_event") return [];
  if (e.type === "assistant" || e.type === "user") {
    const content = asRecord(e.message)?.content;
    if (!Array.isArray(content))
      return typeof content === "string"
        ? [{ kind: "message", title: firstLine(content), detail: content }]
        : [];
    return content.flatMap((raw): ActivityEntry[] => {
      const b = asRecord(raw);
      if (b?.type === "text") {
        const text = String(b.text ?? "");
        return [{ kind: "message", title: firstLine(text), detail: text }];
      }
      if (b?.type === "thinking")
        return typeof b.thinking === "string" && b.thinking
          ? [
              {
                kind: "thinking",
                title: firstLine(b.thinking),
                detail: b.thinking,
              },
            ]
          : [];
      if (b?.type === "tool_use")
        return [
          {
            kind: "tool",
            title: toolSummary(String(b.name), b.input),
            detail: pretty(b.input),
          },
        ];
      if (b?.type === "tool_result") {
        const text = resultText(b.content);
        return [
          {
            kind: b.is_error ? "error" : "output",
            title: firstLine(text),
            detail: text,
          },
        ];
      }
      return [];
    });
  }
  if (e.type === "result")
    return [
      {
        kind: e.is_error ? "error" : "event",
        title: `Finished: ${e.is_error ? "failed" : (e.subtype ?? "result")}${e.num_turns ? ` after ${e.num_turns} turns` : ""}`,
        detail: pretty(e),
      },
    ];
  return [
    {
      kind: "event",
      title: [e.type, e.subtype].filter(Boolean).join(" · ") || "event",
      detail: pretty(e),
    },
  ];
}

function progress(e: StreamEvent): { reply?: string; progress?: string } {
  const inner = e.type === "stream_event" ? asRecord(e.event) : undefined;
  const delta = asRecord(inner?.delta);
  if (delta?.type === "text_delta" && typeof delta.text === "string")
    return { reply: delta.text };
  // Separate text blocks, such as updates before and after a tool call, become paragraphs.
  if (
    inner?.type === "content_block_start" &&
    asRecord(inner.content_block)?.type === "text"
  )
    return { reply: "\n\n" };
  if (e.type === "assistant") {
    const content = asRecord(e.message)?.content;
    const tool = Array.isArray(content)
      ? content.map(asRecord).find((b) => b?.type === "tool_use")
      : undefined;
    if (tool) return { progress: `Using ${tool.name}` };
  }
  return {};
}

const instructionFlags = (file?: string) =>
  file
    ? ["--append-system-prompt-file", file, "--system-prompt-snapshot", "off"]
    : [];

export const claude: HarnessAdapter = {
  id: "claude",
  image: {
    source: "@anthropic-ai/claude-code",
    latest: (fetcher) => npmRelease("@anthropic-ai/claude-code", fetcher),
    label: "workspace.claude-version",
    buildArg: "CLAUDE_VERSION",
  },
  command: ["/usr/local/bin/claude"],
  args: (run, prompt) => [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    run.model,
    ...(run.effort ? ["--effort", run.effort] : []),
    "--dangerously-skip-permissions",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--disallowedTools",
    "Agent,Task",
    ...instructionFlags(run.instructionsFile),
    ...(run.outputSchema ? ["--json-schema", run.outputSchema.json] : []),
    ...(run.sessionId ? ["--resume", run.sessionId] : []),
    "--",
    prompt,
  ],
  async verify(probe, argv) {
    const help = await probe("claude", "--help");
    // Claude Code ignores unknown flags here, so compare against its help and,
    // for hidden flags, against the installed package.
    const flags = argv({ ...probeRun, sessionId: "probe-session" }, "")
      .filter((arg) => arg.startsWith("--"))
      .filter((flag) => !help.includes(flag));
    for (const flag of flags)
      await probe(
        "sh",
        "-c",
        'grep -rqsF -- "$1" "$(npm root -g)/@anthropic-ai/claude-code"',
        "sh",
        flag,
      ).catch(() => {
        throw new Error(`Claude Code no longer provides ${flag}`);
      });
  },
  homeDir: ".claude",
  disposable: [
    ".claude/debug",
    ".claude/shell-snapshots",
    ".claude/file-history",
    ".claude/todos",
    ".claude/paste-cache",
    ".claude/telemetry",
  ],
  env: { CLAUDE_CONFIG_DIR: "/home/agent/.claude" },
  credentials: {
    file: ".claude/.credentials.json",
    configKey: "claudeCredentialsFile",
    setting: "CLAUDE_CREDENTIALS_FILE",
    missing: "CLAUDE_CREDENTIALS_FILE must point to a subscription login",
    valid: (auth: Auth) => {
      const oauth = asRecord(auth?.claudeAiOauth);
      return typeof oauth?.accessToken === "string" && !!oauth.accessToken;
    },
    invalid:
      "Only Claude subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({ claudeAiOauth: auth.claudeAiOauth }),
    refreshedAt: (auth: Auth) =>
      Number(asRecord(auth?.claudeAiOauth)?.expiresAt) || 0,
    expiresAt: (auth: Auth) =>
      Number(asRecord(auth?.claudeAiOauth)?.expiresAt) || 0,
    sameAccount: (a: Auth, b: Auth) => {
      const idA = asRecord(a?.claudeAiOauth)?.accountUuid;
      return !idA || idA === asRecord(b?.claudeAiOauth)?.accountUuid;
    },
    horizon: 2 * 24 * 60 * 60_000,
    // Its refreshedAt is the new expiry, which must lie ahead, and a refresh
    // always carries the refresh token to use next.
    plausible: (refreshed: Auth, at: number) => {
      const refreshToken = asRecord(refreshed?.claudeAiOauth)?.refreshToken;
      return (
        at > Date.now() && typeof refreshToken === "string" && !!refreshToken
      );
    },
  },
  login: {
    command: ["claude", "auth", "login", "--claudeai"],
    hosts: ["claude.com", "claude.ai", "anthropic.com"],
    prompt: (_text, url) => ({ url, needsCode: true }),
  },
  instructionsFile: true,
  outputSchema: true,
  stream: {
    reply: "append",
    nativeId: (e) => e.session_id,
    progress,
    activity,
    usage(e, meter) {
      const event = e.type === "stream_event" ? asRecord(e.event) : undefined;
      const msg = asRecord(event?.message);
      if (event?.type === "message_start" && msg?.usage) {
        meter.current = claudeTokens(msg.usage);
        meter.requests.set(
          String(msg.id ?? meter.requests.size),
          meter.current,
        );
      } else if (
        event?.type === "message_delta" &&
        event.usage &&
        meter.current
      )
        // Delta usage is cumulative for the message, so it replaces earlier counts.
        Object.assign(meter.current, claudeTokens(event.usage, meter.current));
      else if (e.type === "result" && e.usage) {
        // A run can emit several results, such as when a background command ends
        // after the first one. Each covers only the requests since the last.
        meter.total = addUsage(meter.total, claudeTokens(e.usage)) as Tokens;
        if (typeof e.num_turns === "number")
          meter.turns = (meter.turns ?? 0) + e.num_turns;
      }
    },
    parser() {
      let output = "",
        nativeId: string | undefined,
        actualModel: string | undefined,
        failed = false,
        error = "",
        partial = "",
        completed = false,
        // The latest rate_limit_event's rejection (with its reset) and a
        // result that failed on a usage limit.
        rejected: { resetAt?: number } | undefined,
        limitError = false;
      const messages: string[] = [];
      return {
        event(e) {
          if (typeof e.session_id === "string" && e.session_id)
            nativeId = e.session_id;
          const modelUsage = asRecord(e.modelUsage);
          actualModel =
            (typeof e.model === "string" && e.model) ||
            Object.keys(modelUsage ?? {})[0] ||
            actualModel;
          const inner =
            e.type === "stream_event" ? asRecord(e.event) : undefined;
          const delta = asRecord(inner?.delta);
          if (delta?.type === "text_delta" && typeof delta.text === "string")
            partial += delta.text;
          if (e.type === "assistant") {
            const content = asRecord(e.message)?.content;
            const text = (Array.isArray(content) ? content : [])
              .map(asRecord)
              .filter((b): b is Record<string, unknown> => b?.type === "text")
              .map((b) => String(b.text ?? ""))
              .join("\n\n");
            if (text) messages.push(text);
            partial = "";
          }
          const rateInfo =
            e.type === "rate_limit_event"
              ? asRecord(e.rate_limit_info)
              : undefined;
          if (rateInfo) {
            // Only a rejection stops the run; allowed and allowed_warning
            // events are informational, and a later allowed event lifts it.
            rejected =
              rateInfo.status === "rejected"
                ? { resetAt: rejectedReset(rateInfo) }
                : undefined;
          }
          if (e.type === "result") {
            completed = true;
            limitError =
              !!e.is_error &&
              (e.api_error_status === 429 ||
                /usage_limit|rate_limit|quota/i.test(
                  String(e.api_error ?? ""),
                ));
            if (e.is_error) {
              failed = true;
              error =
                (Array.isArray(e.errors)
                  ? e.errors.map(errorText).filter(Boolean).join("\n")
                  : "") ||
                errorText(e.error) ||
                errorText(e.result) ||
                "Provider execution failed";
            } else if (typeof e.result === "string" && e.result) {
              output = e.result;
            }
          }
        },
        finish() {
          output ||= [...messages, partial].filter(Boolean).join("\n\n");
          if (!completed) {
            failed = true;
            error ||= "Provider stopped before completing its response";
          }
          return {
            output,
            nativeId,
            actualModel,
            failed,
            error,
            rejected,
            limitError,
          };
        },
      };
    },
    authFailure: (log) => claudeRefreshFailure(log),
  },
  conversation: {
    root: [".claude", "projects"],
    matches: (file, id) =>
      file === `${id}.jsonl` || file.endsWith(`/${id}.jsonl`),
    // A project folder holds each conversation's log and, beside it, a
    // folder of the same name; anything else there (such as memory) stays.
    idOf: (entry) =>
      new RegExp(`^[^/]+/(${conversationUuid})(?:\\.jsonl)?$`).exec(entry)?.[1],
    measure: claudeConversation,
    measureStream: claudeConversationReader,
  },
  async catalog(inImage) {
    return parseClaudeModels(
      await inImage(["python3", "-c", claudeCatalogProbe]),
      parseClaudeEfforts(await inImage(["claude", "--help"])),
    );
  },
};
