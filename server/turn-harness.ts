// Runs the selected native harness once in an agent
// container: the turn itself, or a fix round continuing the same conversation.
// This is the only place the model is invoked.
import { spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { mountsRefused, projectTmpfs, type Runtime } from "./runtime.ts";
import { prepareAgentTmp } from "./agent-tmp.ts";
import {
  command,
  containerPidsArg,
  harnessArgs,
  runWithCredentials,
  stopSubscriptionContainer,
  type WorkerConfig,
} from "./execution.ts";
import {
  asRecord,
  harnesses,
  harnessEnvArgs,
  type StreamEvent,
  type Turn,
} from "./harness/index.ts";
import {
  activityReader,
  parseJsonLine,
  progressFromEvent,
  ProviderStream,
  reviewOutputSchema,
  TailBuffer,
  type ActivityEntry,
  type ProviderResult,
} from "./providers.ts";
import { redact } from "../contract/redact.ts";
import { repositoryInstructions } from "./repository-instructions.ts";
import { formatTokens, usageLine } from "../shared/usage.ts";
import type {
  Provider,
  EnvironmentDefinition,
  ExecutionContext,
  Job,
  TokenUsage,
} from "../shared/types.ts";

export const agentContainer = (job: Job) =>
  `workbench-exec-${job.execution.id}`;

/**
 * The session's agent containers that run now. Between its runs there should
 * be none, but one outlives a Docker client that died when Docker couldn't
 * confirm its end either, and it still has the session's /tmp mounted.
 */
export async function runningAgents(
  runner: typeof command,
  scope: string,
  sessionId: string,
) {
  const found = await runner("docker", [
    "ps",
    "-q",
    "--filter",
    `label=workbench.worker=${scope}`,
    "--filter",
    "label=workbench.role=agent",
    "--filter",
    `label=workbench.session=${sessionId}`,
  ]);
  if (found.code)
    throw new Error("Cannot tell whether an earlier agent still runs");
  return found.stdout.trim().split("\n").filter(Boolean);
}

export interface HarnessRun {
  code: number;
  parsed: ProviderResult;
  usage?: TokenUsage;
  stderr: string;
}
export interface HarnessOptions {
  config: WorkerConfig;
  runtime: Runtime;
  job: Job;
  /** The agent's home: one per provider, or a fresh one per review. */
  home: string;
  /** Read-only context directory mounted at /context. */
  context: string;
  /** The checkout the agent sees, and its trusted Git directory. */
  checkout: {
    repo: string;
    git: string;
    /** A review's read-only dependencies, as Docker --mount values. */
    mounts?: string[];
  };
  definition: EnvironmentDefinition;
  capability: string;
  toolsUrl: string;
  scope: string;
  agentPath: string[];
  /** Started immediately before the harness (milliseconds), for timings. */
  turnStarted: number;
  queuedMs?: number;
  record: (entry: ActivityEntry) => void;
  /** The streamed reply and progress, as the harness reports them. */
  onReply: (reply: string) => void;
  onProgress: (progress: string) => void;
  /** The native conversation's identity, as soon as the harness reports it. */
  onNative: (id: string) => void;
  /** Checked before each credential attempt; throws when writes are no longer allowed. */
  beforeAttempt: () => Promise<void>;
  interrupted: () => boolean;
  /** Where the redacted provider log is kept for diagnostics. */
  log: string;
  /** Filled with what the conversation held after the run. */
  measured?: ExecutionContext;
}

// Match adapter paths in their portable form, keeping the native name for I/O.
function conversationFile(root: string, harness: Provider, id: string) {
  const { conversation } = harnesses[harness];
  return readdirSync(root, { recursive: true, encoding: "utf8" }).find((file) =>
    conversation.matches(file.split(sep).join("/"), id),
  );
}

/** Path to a native conversation's log in an agent home, without reading it. */
function harnessLogPath(
  home: string,
  harness: Provider,
  id: string | undefined,
): string | undefined {
  const conversation = harnesses[harness].conversation;
  const root = resolve(home, ...conversation.root);
  if (!id || !existsSync(root)) return;
  try {
    const file = conversationFile(root, harness, id);
    return file ? resolve(root, file) : undefined;
  } catch (error) {
    console.error(`Conversation log: ${redact(String(error))}`);
  }
}

/** Byte size of a native conversation's log before a run, using stat alone. */
export function harnessLogSize(
  home: string,
  harness: Provider,
  id: string | undefined,
): number | undefined {
  const path = harnessLogPath(home, harness, id);
  if (!path) return;
  try {
    return statSync(path).size;
  } catch (error) {
    console.error(`Conversation log: ${redact(String(error))}`);
  }
}

/**
 * Streams a native conversation JSONL file line by line, tracking exact byte
 * offsets so `when` matches `statSync(path).size` without buffering the file.
 */
export async function streamConversationLog(
  path: string,
  start: number,
  onEntry: (e: StreamEvent, when: Turn) => void,
): Promise<void> {
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  let pendingBytes = 0;
  let position = 0;
  const emit = (text: string, byteLength: number, hasNewline: boolean) => {
    const when: Turn = position < start ? "earlier" : "current";
    position += byteLength + (hasNewline ? 1 : 0);
    if (!byteLength) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const e = asRecord(parsed);
    if (e) onEntry(e, when);
  };
  const flushPending = (hasNewline: boolean) => {
    const tail = decoder.end();
    if (tail) parts.push(tail);
    const text = parts.length === 1 ? parts[0] : parts.join("");
    const byteLength = pendingBytes;
    parts = [];
    pendingBytes = 0;
    emit(text, byteLength, hasNewline);
  };
  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    let offset = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) break;
      const part = buf.subarray(offset, nl);
      if (pendingBytes > 0) {
        if (part.length) {
          parts.push(decoder.write(part));
          pendingBytes += part.length;
        }
        flushPending(true);
      } else emit(part.length ? part.toString("utf8") : "", part.length, true);
      offset = nl + 1;
    }
    if (offset < buf.length) {
      const tail = buf.subarray(offset);
      parts.push(decoder.write(tail));
      pendingBytes += tail.length;
    }
  }
  if (pendingBytes > 0) flushPending(false);
}

/**
 * Whether a conversation a turn would continue is gone from its agent home,
 * as retention (server/retention.ts) or a manual cleanup leaves it. Only
 * harnesses whose conversations retention removes are checked.
 */
export function conversationMissing(
  home: string,
  harness: Provider,
  id: string,
) {
  const conversation = harnesses[harness].conversation;
  if (!conversation.idOf) return false;
  const root = resolve(home, ...conversation.root);
  try {
    return !existsSync(root) || !conversationFile(root, harness, id);
  } catch {
    return false;
  }
}

/** Runs the harness with `prompt`, continuing `native` when given. */
export async function runHarness(
  o: HarnessOptions,
  prompt: string,
  native: string | undefined,
): Promise<HarnessRun> {
  const e = o.job.execution;
  const id = o.job.session.id;
  // Claude's empty setting sources also turn off project memory. Supply only
  // bounded text, without enabling repository hooks, plugins or settings.
  const adapter = harnesses[e.harness];
  if (adapter.instructionsFile)
    writeFileSync(
      resolve(o.context, "repository-instructions.md"),
      repositoryInstructions(o.checkout.repo),
    );
  // A review's reply is held to the verdict's schema where the harness can;
  // elsewhere, and if it still ends in prose, `reviewVerdict` reads the text.
  const outputSchema =
    e.kind === "review" && adapter.outputSchema
      ? {
          json: JSON.stringify(reviewOutputSchema),
          file: "/context/review-schema.json",
        }
      : undefined;
  if (outputSchema)
    writeFileSync(resolve(o.context, "review-schema.json"), outputSchema.json);
  // The conversation's log size before the run separates it from earlier turns,
  // and for Codex is the baseline of the run's usage.
  const logBeforeSize = native ? harnessLogSize(o.home, e.harness, native) : 0;
  let latestReply = "",
    nativeId: string | undefined;
  let mounts = o.checkout.mounts ?? [];
  const providerRun = await runWithCredentials(
    o.config,
    e.harness,
    o.home,
    async function launch(credentialAttempt): Promise<{
      code: number;
      stream: ProviderStream;
      stderr: string;
    }> {
      if (credentialAttempt) {
        latestReply = "";
        nativeId = undefined;
        o.record({
          kind: "event",
          title: "Retrying authentication with the updated shared login",
        });
      }
      // A review starts empty and must not see what the session's agent left;
      // its tmpfs is gone with the container.
      const tmp =
        e.kind === "review"
          ? ["--tmpfs", projectTmpfs]
          : [
              "--mount",
              `type=bind,src=${await prepareAgentTmp(o.runtime.directory(id))},dst=/tmp`,
            ];
      // After preparing /tmp, which may take a while, as this authorizes the run.
      await o.beforeAttempt();
      const args = [
        "run",
        "--rm",
        "--name",
        agentContainer(o.job),
        "--label",
        `workbench.worker=${o.scope}`,
        "--label",
        "workbench.role=agent",
        "--label",
        `workbench.session=${id}`,
        "--init",
        "--user",
        `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        containerPidsArg(o.config),
        "--memory=2048m",
        "--read-only",
        ...tmp,
        "--network",
        o.runtime.name(id, "network"),
        ...(process.env.WORKER_PUBLIC_URL
          ? []
          : ["--add-host", "host.docker.internal:host-gateway"]),
        "-e",
        "HOME=/home/agent",
        ...harnessEnvArgs(),
        ...(await o.runtime.cacheArgs(o.job.project.id, o.definition.caches)),
        ...o.agentPath,
        ...Object.entries(o.definition.variables).flatMap(([key, value]) => [
          "-e",
          `${key}=${value}`,
        ]),
        "-e",
        `WORKBENCH_CAPABILITY=${o.capability}`,
        "-e",
        `WORKBENCH_TOOLS_URL=${o.toolsUrl}`,
        "--mount",
        `type=bind,src=${o.checkout.repo},dst=/repo${e.editable ? "" : ",readonly"}`,
        "--mount",
        `type=bind,src=${o.checkout.git},dst=/repo/.git,readonly`,
        ...mounts.flatMap((mount) => ["--mount", mount]),
        "--mount",
        `type=bind,src=${o.home},dst=/home/agent`,
        "--mount",
        `type=bind,src=${o.context},dst=/context,readonly`,
        "-w",
        "/repo",
        o.config.image,
        ...harnessArgs(
          {
            ...e,
            sessionId: native,
            ...(adapter.instructionsFile
              ? { instructionsFile: "/context/repository-instructions.md" }
              : {}),
            ...(outputSchema && { outputSchema }),
          },
          prompt,
        ),
      ];
      // A stop since then found no container to end, so none may start now.
      if (o.interrupted()) throw new Error("Provider invocation interrupted");
      const harnessStarted = Date.now();
      let firstActivity = false;
      let lineBuffer = "";
      const stream = new ProviderStream(e.harness);
      const stderrTail = new TailBuffer(50_000);
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      const activityEvents = activityReader(e.harness);
      const handleLine = (line: string) => {
        const parsed = parseJsonLine(line);
        stream.line(line, parsed);
        for (const entry of activityEvents(line, parsed)) {
          if (
            !firstActivity &&
            ["thinking", "tool", "message"].includes(entry.kind)
          ) {
            firstActivity = true;
            o.record({
              kind: "event",
              title: `First agent activity after ${Date.now() - harnessStarted} ms`,
              detail: JSON.stringify({
                launchMs: harnessStarted - o.turnStarted,
                firstActivityMs: Date.now() - harnessStarted,
              }),
            });
          }
          o.record(entry);
        }
        if (parsed.ok && parsed.event) {
          const p = progressFromEvent(e.harness, parsed.event);
          if (p.nativeId && p.nativeId !== nativeId) {
            nativeId = p.nativeId;
            o.onNative(nativeId);
          }
          if (p.reply !== undefined) {
            latestReply = (
              adapter.stream.reply === "replace"
                ? p.reply
                : latestReply
                  ? latestReply + p.reply
                  : p.reply.trimStart()
            ).slice(-200_000);
            o.onReply(latestReply);
          }
          if (p.progress) o.onProgress(p.progress);
        }
      };
      o.record({
        kind: "event",
        title: `Started ${e.harness} ${e.model} · attempt ${e.attempt}${native ? " · continuing native session" : ""}`,
        detail: JSON.stringify({
          queuedMs: o.queuedMs,
          launchMs: harnessStarted - o.turnStarted,
        }),
      });
      const code = await new Promise<number>((done, reject) => {
        const child = spawn("docker", args, {
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.on("error", reject);
        child.stdout.on("data", (b: Buffer) => {
          const text = stdoutDecoder.write(b);
          stream.appendRaw(text);
          lineBuffer += text;
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() || "";
          for (const line of lines) handleLine(line);
        });
        child.stderr.on("data", (b: Buffer) => {
          const text = stderrDecoder.write(b);
          stderrTail.append(text);
          if (text.trim())
            o.record({
              kind: "event",
              title: `stderr · ${text.trim().split("\n", 1)[0].slice(0, 280)}`,
              detail: text,
            });
        });
        child.on("close", (code) => {
          const flushStdout = stdoutDecoder.end();
          if (flushStdout) {
            stream.appendRaw(flushStdout);
            lineBuffer += flushStdout;
          }
          if (lineBuffer) {
            const remaining = lineBuffer.split("\n");
            lineBuffer = "";
            for (const line of remaining) handleLine(line);
          }
          const flushStderr = stderrDecoder.end();
          if (flushStderr) stderrTail.append(flushStderr);
          o.record({
            kind: "event",
            title: `Harness exited with code ${code}`,
          });
          done(code ?? 1);
        });
      });
      // A failure may be the Docker client's own, with the agent still running
      // and its folders mounted. Returning says that it ended.
      if (code) await stopSubscriptionContainer(agentContainer(o.job));
      const stderr = stderrTail.toString();
      if (
        mounts.length &&
        mountsRefused({ code, stdout: stream.tailText(), stderr })
      ) {
        o.record({
          kind: "event",
          title:
            "Docker could not start the review with the session's node_modules; starting it without",
          detail: stderr,
        });
        mounts = [];
        // It never ran, but may still hold the name.
        await command("docker", ["rm", "--force", agentContainer(o.job)]);
        return launch(credentialAttempt);
      }
      return { code, stream, stderr };
    },
    {
      container: agentContainer(o.job),
      stop: () => stopSubscriptionContainer(agentContainer(o.job)),
      report: (outcome) =>
        o.record({
          kind: ["writeback_failed", "termination_unconfirmed"].includes(
            outcome,
          )
            ? "error"
            : "event",
          title: `Subscription credentials · ${outcome.replaceAll("_", " ")}`,
          detail: JSON.stringify({ outcome, at: new Date().toISOString() }),
        }),
      retry: (run) => run.stream.isPreInferenceAuthFailure(run.stderr),
      interrupted: o.interrupted,
    },
  );
  const stderr = providerRun.stderr;
  const result = providerRun.stream.finish(stderr);
  result.nativeId ||= nativeId;
  result.output ||= latestReply;
  let usage: TokenUsage | undefined =
    result.usage ?? providerRun.stream.usage();
  const logAfterPath = harnessLogPath(o.home, e.harness, result.nativeId);
  // A different conversation than the one resumed has no earlier part here.
  const start = !native || result.nativeId === native ? logBeforeSize : 0;
  // Codex reports the thread's running total; its rollout separates this run.
  const runUsageStream = adapter.conversation.runUsageStream;
  const measureStream = adapter.conversation.measureStream;
  const usageReader =
    runUsageStream && logAfterPath && start !== undefined
      ? runUsageStream()
      : undefined;
  const measureReader =
    measureStream && logAfterPath && o.measured ? measureStream() : undefined;
  if (logAfterPath && (usageReader || measureReader)) {
    let readFailed = false;
    let measureFailed = false;
    try {
      await streamConversationLog(logAfterPath, start ?? 0, (entry, when) => {
        usageReader?.entry(entry, when);
        if (measureReader && !measureFailed) {
          try {
            measureReader.entry(entry, when);
          } catch (error) {
            measureFailed = true;
            console.error(`Conversation log: ${redact(String(error))}`);
          }
        }
      });
    } catch (error) {
      readFailed = true;
      measureFailed = true;
      console.error(`Conversation log: ${redact(String(error))}`);
    }
    if (runUsageStream)
      usage =
        (!readFailed && usageReader?.finish()) || (native ? undefined : usage);
    if (measureReader && o.measured && !measureFailed)
      try {
        const conversation = measureReader.finish();
        const now = conversation.compaction;
        if (now)
          o.record({
            kind: "event",
            title: `Harness compacted the conversation${now.preTokens ? ` at ${formatTokens(now.preTokens)}` : ""}`,
          });
        // A fix round's log starts after the first run, whose compactions count too.
        const before = o.measured.conversation?.compaction;
        o.measured.conversation = {
          ...conversation,
          ...((before || now) && {
            compaction: {
              count: (before?.count ?? 0) + (now?.count ?? 0),
              ...((now?.preTokens ?? before?.preTokens)
                ? { preTokens: now?.preTokens ?? before?.preTokens }
                : {}),
            },
          }),
        };
      } catch (error) {
        console.error(`Conversation log: ${redact(String(error))}`);
      }
  } else if (runUsageStream) {
    usage = native ? undefined : usage;
  }
  if (usage)
    o.record({
      kind: "event",
      title: `Used ${usageLine(usage)}`,
      detail: JSON.stringify({ usage, context: o.measured }, null, 2),
    });
  writeFileSync(o.log, redact(providerRun.stream.tailText() + "\n" + stderr), {
    mode: 0o600,
  });
  return { code: providerRun.code, parsed: result, usage, stderr };
}
