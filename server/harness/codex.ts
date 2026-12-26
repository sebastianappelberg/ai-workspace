// The Codex CLI (@openai/codex): a ChatGPT subscription, JSON events on stdout,
// and conversation rollouts under ~/.codex/sessions.
import type {
  ConversationLog,
  Effort,
  HarnessModel,
  TokenUsage,
} from "../../shared/types.ts";
import { efforts } from "../../shared/models.ts";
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
  snippet,
  textTokens,
  toolSummary,
  withRequests,
  type ActivityEntry,
  type Auth,
  type ConversationMeasure,
  type ConversationRunUsage,
  type HarnessAdapter,
  type StreamEvent,
  type Tokens,
  type Turn,
} from "./common.ts";

// Codex counts cached and cache-written tokens as part of input_tokens.
export function codexTokens(u: unknown): Tokens {
  const usage = asRecord(u);
  const cacheRead = count(usage?.cached_input_tokens),
    cacheWrite = count(usage?.cache_write_input_tokens);
  return {
    input: Math.max(0, count(usage?.input_tokens) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: count(usage?.output_tokens),
    reasoning: count(usage?.reasoning_output_tokens),
  };
}
/**
 * One run's usage from a Codex rollout file, given its content before the run
 * ("" for a new thread) and what the run appended. Its token_count events carry
 * the thread's running total and the latest request's usage; the run's share is
 * its last total minus the last total before it.
 */
export function codexRolloutUsageReader(): ConversationRunUsage {
  let previous: Record<string, unknown> | undefined,
    first: Record<string, unknown> | undefined,
    last: Record<string, unknown> | undefined;
  const requests: Tokens[] = [];
  return {
    entry(e, when) {
      const payload = asRecord(e.payload);
      const info =
        e.type === "event_msg" && payload?.type === "token_count"
          ? asRecord(payload.info)
          : undefined;
      const totalUsage = asRecord(info?.total_token_usage);
      if (!totalUsage) return;
      if (when === "earlier") {
        previous = totalUsage;
        return;
      }
      // Rate-limit updates repeat the latest count without a new request.
      if (last && JSON.stringify(last) === JSON.stringify(totalUsage)) return;
      first ??= totalUsage;
      last = totalUsage;
      if (info?.last_token_usage)
        requests.push(codexTokens(info.last_token_usage));
    },
    finish() {
      if (!last || !first) return;
      const end = codexTokens(last);
      // A thread whose total restarted on resume has nothing to subtract.
      if (!previous || count(first.input_tokens) < count(previous.input_tokens))
        return withRequests(end, requests);
      const base = codexTokens(previous);
      return withRequests(
        Object.fromEntries(
          Object.entries(end).map(([k, v]) => [
            k,
            Math.max(0, v - base[k as keyof Tokens]),
          ]),
        ) as Tokens,
        requests,
      );
    },
  };
}

export function codexRolloutUsage(
  before: string,
  appended: string,
): TokenUsage | undefined {
  const reader = codexRolloutUsageReader();
  const feed = (text: string, when: Turn) => {
    for (const line of text.split("\n")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const e = asRecord(parsed);
      if (e) reader.entry(e, when);
    }
  };
  feed(before, "earlier");
  feed(appended, "current");
  return reader.finish();
}
/**
 * What a Codex thread holds, from its rollout: the system prompt, the
 * harness's own instructions, the workbench prompt, AGENTS.md, what each tool
 * returned, the agent's tool calls, messages and carried reasoning. Tool
 * definitions are not recorded. Sizes are estimates.
 */
export function codexConversationReader(): ConversationMeasure {
  const tally = new Tally();
  const calls = new Map<string, { name: string; label: string }>();
  const item = (raw: unknown, when: Turn) => {
    const p = asRecord(raw);
    const type = String(p?.type ?? "");
    if (type === "message" && p) {
      const text = (Array.isArray(p.content) ? p.content : [])
        .map((c) => {
          const part = asRecord(c);
          return typeof part?.text === "string" ? part.text : "";
        })
        .join("");
      const name =
        p.role === "assistant"
          ? "Agent messages"
          : p.role === "developer" || /^\s*<environment_context>/.test(text)
            ? "Harness instructions"
            : /^\s*(# AGENTS\.md|<user_instructions>)/.test(text)
              ? "AGENTS.md"
              : "Workbench instructions";
      tally.add(name, when, textTokens(text));
    } else if (p && /(^|_)call$/.test(type) && type !== "web_search_call") {
      const input = String(
        p.input ?? p.arguments ?? JSON.stringify(p.action ?? ""),
      );
      const command =
        /"?cmd"?\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1] ??
        /"?command"?\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1] ??
        input;
      const name = contextRead(input)
        ? "Context files"
        : p.name === "apply_patch"
          ? "File edits"
          : /^(exec|shell|exec_command|local_shell|container\.exec)$/.test(
                String(p.name ?? "local_shell"),
              )
            ? "Shell"
            : String(p.name);
      calls.set(String(p.call_id), {
        name,
        label: `${name}: ${snippet(command.replace(/\\n/g, " "))}`,
      });
      tally.add("Agent tool calls", when, textTokens(input));
    } else if (p && type.endsWith("_call_output")) {
      const call = calls.get(String(p.call_id));
      const output = Array.isArray(p.output) ? p.output : [p.output];
      const tokens = output.reduce<number>((sum, o) => {
        const part = asRecord(o);
        return (
          sum +
          (part?.type === "input_image"
            ? imageTokens
            : textTokens(typeof o === "string" ? o : (part?.text ?? o)))
        );
      }, 0);
      tally.add(`${call?.name ?? "Tool"} results`, when, tokens, call?.label);
    } else if (p && type === "reasoning")
      tally.add(
        "Reasoning",
        when,
        textTokens(p.encrypted_content ?? p.summary ?? ""),
      );
    else tally.add("Other", when, textTokens(raw));
  };
  let lastPrompt: number | undefined;
  return {
    entry(e, when) {
      const p = asRecord(e.payload);
      if (e.type === "event_msg" && p?.type === "token_count")
        lastPrompt =
          count(asRecord(asRecord(p.info)?.last_token_usage)?.input_tokens) ||
          lastPrompt;
      else if (e.type === "session_meta") {
        const base = p?.base_instructions;
        const baseRec = asRecord(base);
        if (base) tally.system = textTokens(baseRec?.text ?? base);
      } else if (e.type === "compacted") {
        tally.compact(when, lastPrompt);
        if (Array.isArray(p?.replacement_history))
          for (const x of p.replacement_history) item(x, when);
        else if (p?.message)
          tally.add("Compaction summary", when, textTokens(p.message));
      } else if (e.type === "response_item") item(p, when);
    },
    finish: () => tally.log(),
  };
}

export function codexConversation(
  rollout: string,
  start: number,
): ConversationLog {
  const reader = codexConversationReader();
  for (const { e, when } of entries(rollout, start)) reader.entry(e, when);
  return reader.finish();
}

function codexRefreshFailure(log: string, stderr: string): boolean {
  if (
    !/Failed to refresh token: Your access token could not be refreshed/i.test(
      stderr,
    )
  )
    return false;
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
    if (!event || typeof event.type !== "string") return false;
    if (event.type === "turn.failed") failed = true;
    else if (event.type.startsWith("item.")) {
      if (asRecord(event.item)?.type !== "error") return false;
    } else if (
      !["thread.started", "turn.started", "error"].includes(event.type)
    )
      return false;
  }
  return failed;
}

function tokenExpiry(token: unknown): number {
  try {
    const exp = JSON.parse(
      Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"),
    ).exp;
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function parseCodexModels(output: string): HarnessModel[] {
  const catalog = JSON.parse(output) as {
    models?: {
      slug: string;
      display_name?: string;
      description?: string;
      visibility?: string;
      default_reasoning_level?: string;
      supported_reasoning_levels?: { effort: string }[];
    }[];
  };
  const allowed = (value?: string): value is Effort =>
    efforts.includes(value as Effort);
  return (catalog.models || [])
    .filter((model) => model.visibility === "list")
    .map((model) => {
      // Levels beyond the worker's bounds, such as delegating "ultra", are omitted.
      const supported = (model.supported_reasoning_levels || [])
        .map((level) => level.effort)
        .filter(allowed);
      return {
        id: model.slug,
        name: model.display_name || model.slug,
        ...(typeof model.description === "string" && {
          description: model.description.slice(0, 300),
        }),
        efforts: supported.length ? supported : efforts,
        defaultEffort: allowed(model.default_reasoning_level)
          ? model.default_reasoning_level
          : undefined,
      };
    });
}

function activity(e: StreamEvent): ActivityEntry[] {
  const item = asRecord(e.item);
  if (e.type === "turn.failed" || e.type === "error") {
    const errMsg = asRecord(e.error)?.message ?? e.message ?? e.type;
    return [
      {
        kind: "error",
        title: firstLine(String(errMsg)),
        detail: pretty(e),
      },
    ];
  }
  if (!item || !String(e.type).startsWith("item.")) {
    // Thread and turn lifecycle, including token usage.
    return [{ kind: "event", title: String(e.type), detail: pretty(e) }];
  }
  if (e.type === "item.updated") return [];
  if (item.type === "command_execution")
    return e.type === "item.started"
      ? [
          {
            kind: "tool",
            title: `Shell · ${firstLine(String(item.command))}`,
            detail: String(item.command),
          },
        ]
      : [
          {
            kind: item.exit_code ? "error" : "output",
            title: `Exit code ${item.exit_code ?? "unknown"}`,
            detail:
              typeof item.aggregated_output === "string"
                ? item.aggregated_output || undefined
                : undefined,
          },
        ];
  if (e.type !== "item.completed") return [];
  if (item.type === "agent_message") {
    const text = String(item.text ?? "");
    return [{ kind: "message", title: firstLine(text), detail: text }];
  }
  if (item.type === "reasoning") {
    const text = String(item.text ?? "");
    return [{ kind: "thinking", title: firstLine(text), detail: text }];
  }
  if (item.type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    return [
      {
        kind: "tool",
        title: `Changed ${
          changes
            .map((c) => asRecord(c)?.path)
            .filter(Boolean)
            .join(", ") || "files"
        }`.slice(0, 300),
        detail: pretty(item.changes),
      },
    ];
  }
  if (item.type === "error")
    return [
      {
        kind: "error",
        title: firstLine(String(item.message ?? "")),
        detail: pretty(item),
      },
    ];
  return [
    {
      kind: "tool",
      title: toolSummary(String(item.type), item),
      detail: pretty(item),
    },
  ];
}

/**
 * Turns off Codex's subagents on the models where the flag still does. The
 * GPT-5.6 and GPT-6 families fix their multi-agent version in Codex's catalog
 * and offer spawn_agent whatever the flag says, so it is not passed to them.
 */
export const codexDelegationArgs = (model: string) =>
  /^gpt-(5\.6|6(\.\d+)?)(-|$)/.test(model)
    ? []
    : ["-c", "features.multi_agent=false"];

export const codex: HarnessAdapter = {
  id: "codex",
  image: {
    source: "@openai/codex",
    latest: (fetcher) => npmRelease("@openai/codex", fetcher),
    label: "workspace.codex-version",
    buildArg: "CODEX_VERSION",
  },
  command: ["/usr/local/bin/node", "/usr/local/bin/codex"],
  args: (run, prompt) => [
    "exec",
    ...(run.sessionId ? ["resume", run.sessionId] : []),
    "--ignore-user-config",
    "--ignore-rules",
    "--dangerously-bypass-approvals-and-sandbox",
    "--json",
    "--model",
    run.model,
    ...(run.effort
      ? ["-c", `model_reasoning_effort=${JSON.stringify(run.effort)}`]
      : []),
    ...codexDelegationArgs(run.model),
    ...(run.outputSchema ? ["--output-schema", run.outputSchema.file] : []),
    prompt,
  ],
  async verify(probe, argv) {
    for (const sessionId of [undefined, "probe-session"]) {
      // Codex rejects unknown flags even with --help.
      await probe(...argv({ ...probeRun, sessionId }, "--help")).catch(
        (error: Error) => {
          throw new Error(
            `Codex no longer accepts the worker's flags: ${error.message}`,
          );
        },
      );
    }
  },
  homeDir: ".codex",
  disposable: [".codex/shell_snapshots", ".codex/log"],
  env: { CODEX_HOME: "/home/agent/.codex" },
  credentials: {
    file: ".codex/auth.json",
    configKey: "codexAuthFile",
    setting: "CODEX_AUTH_FILE",
    missing: "CODEX_AUTH_FILE must point to a subscription login",
    valid: (auth: Auth) => {
      const tokens = asRecord(auth?.tokens);
      return (
        !auth?.OPENAI_API_KEY &&
        typeof tokens?.access_token === "string" &&
        !!tokens.access_token
      );
    },
    invalid:
      "Only Codex subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({
      auth_mode: "chatgpt",
      tokens: auth.tokens,
      last_refresh: auth.last_refresh,
    }),
    refreshedAt: (auth: Auth) =>
      typeof auth?.last_refresh === "string"
        ? Date.parse(auth.last_refresh) || 0
        : 0,
    expiresAt: (auth: Auth) =>
      tokenExpiry(asRecord(auth?.tokens)?.access_token),
    sameAccount: (a: Auth, b: Auth) =>
      asRecord(a?.tokens)?.account_id === asRecord(b?.tokens)?.account_id,
    horizon: 5 * 60_000,
  },
  login: {
    command: [
      "codex",
      "login",
      "--device-auth",
      "-c",
      'cli_auth_credentials_store="file"',
    ],
    hosts: ["openai.com", "chatgpt.com"],
    prompt(text, url) {
      const code = /\b[A-Z0-9]{4,40}-[A-Z0-9]{4,40}\b/.exec(
        text.slice(text.indexOf(url) + url.length),
      )?.[0];
      return code ? { url, userCode: code } : undefined;
    },
  },
  instructionsFile: false,
  outputSchema: true,
  stream: {
    reply: "replace",
    nativeId: (e) => e.thread_id,
    progress(e) {
      const item = asRecord(e.item);
      if (item?.type === "agent_message" && typeof item.text === "string")
        return { reply: item.text };
      if (item?.type === "command_execution")
        return { progress: `Running ${String(item.command).slice(0, 180)}` };
      if (item?.type === "file_change")
        return { progress: "Updating session files" };
      return {};
    },
    activity,
    usage(e, meter) {
      if (e.type === "turn.completed" && e.usage)
        meter.total = codexTokens(e.usage);
    },
    parser() {
      let output = "",
        nativeId: string | undefined,
        actualModel: string | undefined,
        turnFailure = "",
        notice = "";
      return {
        event(e) {
          if (typeof e.thread_id === "string" && e.thread_id)
            nativeId = e.thread_id;
          if (typeof e.model === "string" && e.model) actualModel = e.model;
          const item = asRecord(e.item);
          if (
            e.type === "item.completed" &&
            item?.type === "agent_message" &&
            typeof item.text === "string"
          )
            output = item.text;
          if (e.type === "turn.failed" || e.type === "error") {
            const text =
              errorText(e.error) ||
              errorText(e.message) ||
              "Provider execution failed";
            if (e.type === "error") notice = text;
            else turnFailure = text;
          }
          // Codex also reports `error` for what it recovers from, such as
          // "Reconnecting... 2/5", so only a run that never completes after one
          // fails on it. A failed turn stays failed.
          if (e.type === "turn.completed") notice = "";
        },
        finish: () => ({
          output,
          nativeId,
          actualModel,
          failed: !!(turnFailure || notice),
          error: turnFailure || notice,
        }),
      };
    },
    authFailure: codexRefreshFailure,
  },
  conversation: {
    root: [".codex", "sessions"],
    matches: (file, id) => file.endsWith(`-${id}.jsonl`),
    // sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl
    idOf: (entry) =>
      new RegExp(
        `^\\d{4}/\\d{2}/\\d{2}/rollout-[^/]+-(${conversationUuid})\\.jsonl$`,
      ).exec(entry)?.[1],
    measure: codexConversation,
    measureStream: codexConversationReader,
    runUsage: codexRolloutUsage,
    runUsageStream: codexRolloutUsageReader,
  },
  async catalog(inImage) {
    return parseCodexModels(await inImage(["codex", "debug", "models"]));
  },
};
