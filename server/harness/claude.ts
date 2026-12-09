// Claude Code (@anthropic-ai/claude-code): a Claude subscription, stream-json
// events on stdout, and session transcripts under ~/.claude/projects.
import type {
  ConversationLog,
  Effort,
  HarnessModel,
} from "../../shared/types.ts";
import { modelDisplayName, efforts } from "../../shared/models.ts";
import {
  Tally,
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
  type HarnessAdapter,
  type Tokens,
  type Turn,
} from "./common.ts";

export const claudeTokens = (u: any, into?: Tokens): Tokens => ({
  input:
    u?.input_tokens === undefined ? (into?.input ?? 0) : count(u.input_tokens),
  cacheRead:
    u?.cache_read_input_tokens === undefined
      ? (into?.cacheRead ?? 0)
      : count(u.cache_read_input_tokens),
  cacheWrite:
    u?.cache_creation_input_tokens === undefined
      ? (into?.cacheWrite ?? 0)
      : count(u.cache_creation_input_tokens),
  output:
    u?.output_tokens === undefined
      ? (into?.output ?? 0)
      : count(u.output_tokens),
  reasoning:
    u?.output_tokens_details?.thinking_tokens === undefined
      ? (into?.reasoning ?? 0)
      : count(u.output_tokens_details.thinking_tokens),
});
/**
 * What a Claude conversation holds, from its session transcript: the system
 * prompt snapshot, the workbench prompt, harness reminders and context, what
 * each tool returned, and the agent's tool calls and messages. A message's
 * reasoning is its measured output less its text and tool calls, since
 * thinking is stored without its text. Tool definitions are not recorded.
 */
export function claudeConversation(
  transcript: string,
  start: number,
): ConversationLog {
  const tally = new Tally();
  const tools = new Map<string, { name: string; label: string }>();
  const messages = new Map<
    string,
    { when: Turn; output: number; written: number }
  >();
  const userText = (e: any, text: string, when: Turn) =>
    tally.add(
      e.isCompactSummary
        ? "Compaction summary"
        : /^\s*<system-reminder>/.test(text)
          ? "Harness reminders"
          : "Workbench instructions",
      when,
      textTokens(text),
    );
  for (const { e, when } of entries(transcript, start)) {
    const m = e.message;
    if (e.type === "system" && e.subtype === "compact_boundary") {
      tally.compact(when, count(e.compactMetadata?.preTokens));
      messages.clear();
    } else if (e.type === "attachment") {
      const a = e.attachment ?? {};
      if (a.type === "prompt_snapshot")
        tally.system = textTokens(a.systemPrompt ?? "");
      else {
        const { type: _, ...rest } = a;
        tally.add("Harness reminders", when, textTokens(a.text ?? rest));
      }
    } else if (e.type === "assistant" && m) {
      const id = String(m.id ?? messages.size);
      const message = messages.get(id) ?? { when, output: 0, written: 0 };
      message.output = count(m.usage?.output_tokens) || message.output;
      for (const b of Array.isArray(m.content) ? m.content : []) {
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
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b?.type === "tool_result") {
            const tool = tools.get(String(b.tool_use_id));
            const content = Array.isArray(b.content) ? b.content : [b.content];
            const tokens = content.reduce(
              (sum: number, c: any) =>
                sum +
                (c?.type === "image"
                  ? imageTokens
                  : textTokens(typeof c === "string" ? c : (c?.text ?? ""))),
              0,
            );
            tally.add(
              `${tool?.name ?? "Tool"} results`,
              when,
              tokens,
              tool?.label,
            );
          } else if (b?.type === "text") userText(e, String(b.text), when);
          else if (b?.type === "image") tally.add("Images", when, imageTokens);
        }
    }
  }
  for (const message of messages.values())
    tally.add(
      "Reasoning",
      message.when,
      Math.max(0, message.output - message.written),
    );
  return tally.log();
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
function rejectedReset(info: any): number | undefined {
  const windows =
    info.unifiedWindows && typeof info.unifiedWindows === "object"
      ? info.unifiedWindows
      : {};
  const resets = [
    epochMs(info.resetsAt),
    ...Object.entries(windows).map(([name, w]: [string, any]) =>
      name === info.rateLimitType || w?.status === "rejected"
        ? epochMs(w?.resetsAt)
        : undefined,
    ),
  ].filter((t): t is number => t !== undefined);
  return resets.length ? Math.max(...resets) : undefined;
}

/** Claude must report explicit zero API time and usage, rather than missing
 * metrics, for a failed run to count as one that never reached inference. */
function claudeRefreshFailure(log: string): boolean {
  let failed = false;
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    if (!event || typeof event !== "object" || Array.isArray(event))
      return false;
    if (event.message?.content && !Array.isArray(event.message.content))
      return false;
    if (
      event.type === "user" ||
      event.type === "tool" ||
      event.message?.content?.some?.((c: any) => c?.type !== "text") ||
      (event.event?.content_block && event.event.content_block.type !== "text")
    )
      return false;
    if (event.type === "result") {
      const usage = event.usage;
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
        Object.keys(event.modelUsage || {}).length ||
        !/Failed to authenticate: OAuth session expired and could not be refreshed/i.test(
          event.result || "",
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

function activity(e: any): ActivityEntry[] {
  if (e.type === "stream_event") return [];
  if (e.type === "assistant" || e.type === "user") {
    const content = e.message?.content;
    if (!Array.isArray(content))
      return typeof content === "string"
        ? [{ kind: "message", title: firstLine(content), detail: content }]
        : [];
    return content.flatMap((b: any): ActivityEntry[] => {
      if (b?.type === "text")
        return [{ kind: "message", title: firstLine(b.text), detail: b.text }];
      if (b?.type === "thinking")
        return b.thinking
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

function progress(e: any): { reply?: string; progress?: string } {
  if (e.type === "stream_event" && e.event?.delta?.type === "text_delta")
    return { reply: e.event.delta.text };
  // Separate text blocks, such as updates before and after a tool call, become paragraphs.
  if (
    e.type === "stream_event" &&
    e.event?.type === "content_block_start" &&
    e.event.content_block?.type === "text"
  )
    return { reply: "\n\n" };
  if (e.type === "assistant") {
    const tool = e.message?.content?.find((b: any) => b.type === "tool_use");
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
    valid: (auth: Auth) =>
      typeof auth.claudeAiOauth?.accessToken === "string" &&
      !!auth.claudeAiOauth.accessToken,
    invalid:
      "Only Claude subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({ claudeAiOauth: auth.claudeAiOauth }),
    refreshedAt: (auth: Auth) => Number(auth.claudeAiOauth?.expiresAt) || 0,
    expiresAt: (auth: Auth) => Number(auth.claudeAiOauth?.expiresAt) || 0,
    sameAccount: (a: Auth, b: Auth) =>
      !a.claudeAiOauth?.accountUuid ||
      a.claudeAiOauth.accountUuid === b.claudeAiOauth?.accountUuid,
    horizon: 2 * 24 * 60 * 60_000,
    // Its refreshedAt is the new expiry, which must lie ahead, and a refresh
    // always carries the refresh token to use next.
    plausible: (refreshed: Auth, at: number) =>
      at > Date.now() &&
      typeof refreshed.claudeAiOauth?.refreshToken === "string" &&
      !!refreshed.claudeAiOauth.refreshToken,
  },
  login: {
    command: ["claude", "auth", "login", "--claudeai"],
    hosts: ["claude.com", "claude.ai", "anthropic.com"],
    prompt: (_text, url) => ({ url, needsCode: true }),
  },
  instructionsFile: true,
  stream: {
    reply: "append",
    nativeId: (e) => e.session_id,
    progress,
    activity,
    usage(e, meter) {
      const event = e.type === "stream_event" ? e.event : undefined;
      if (event?.type === "message_start" && event.message?.usage) {
        meter.current = claudeTokens(event.message.usage);
        meter.requests.set(
          String(event.message.id ?? meter.requests.size),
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
        meter.total = claudeTokens(e.usage);
        if (typeof e.num_turns === "number") meter.turns = e.num_turns;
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
          nativeId = e.session_id || nativeId;
          actualModel =
            e.model || Object.keys(e.modelUsage || {})[0] || actualModel;
          if (
            e.type === "stream_event" &&
            e.event?.delta?.type === "text_delta"
          )
            partial += e.event.delta.text;
          if (e.type === "assistant") {
            const text = (e.message?.content || [])
              .filter((b: any) => b.type === "text")
              .map((b: any) => b.text)
              .join("\n\n");
            if (text) messages.push(text);
            partial = "";
          }
          if (e.type === "rate_limit_event" && e.rate_limit_info) {
            const info = e.rate_limit_info;
            // Only a rejection stops the run; allowed and allowed_warning
            // events are informational, and a later allowed event lifts it.
            rejected =
              info.status === "rejected"
                ? { resetAt: rejectedReset(info) }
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
            } else output = e.result || output;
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
  },
  async catalog(inImage) {
    return parseClaudeModels(
      await inImage(["python3", "-c", claudeCatalogProbe]),
      parseClaudeEfforts(await inImage(["claude", "--help"])),
    );
  },
};
