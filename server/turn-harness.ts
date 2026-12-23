// Runs the selected native harness once in an agent
// container: the turn itself, or a fix round continuing the same conversation.
// This is the only place the model is invoked.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { projectTmpfs, type Runtime } from "./runtime.ts";
import {
  containerPidsArg,
  harnessArgs,
  runWithCredentials,
  stopSubscriptionContainer,
  type WorkerConfig,
} from "./execution.ts";
import { harnesses, harnessEnvArgs } from "./harness/index.ts";
import {
  activityReader,
  parseProvider,
  preInferenceAuthFailure,
  progressEvent,
  UsageMeter,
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
  checkout: { repo: string; git: string };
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

/** A native conversation's log in an agent home. */
function harnessLog(home: string, harness: Provider, id: string | undefined) {
  const conversation = harnesses[harness].conversation;
  const root = resolve(home, ...conversation.root);
  if (!id || !existsSync(root)) return;
  try {
    const file = conversationFile(root, harness, id);
    return file ? readFileSync(resolve(root, file)) : undefined;
  } catch (error) {
    console.error(`Conversation log: ${redact(String(error))}`);
  }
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
  // The conversation's log before the run separates it from earlier turns,
  // and for Codex is the baseline of the run's usage.
  const logBefore = native
    ? harnessLog(o.home, e.harness, native)
    : Buffer.alloc(0);
  let latestReply = "",
    nativeId: string | undefined,
    stderr = "";
  const providerRun = await runWithCredentials(
    o.config,
    e.harness,
    o.home,
    async (credentialAttempt) => {
      if (credentialAttempt) {
        latestReply = "";
        nativeId = undefined;
        stderr = "";
        o.record({
          kind: "event",
          title: "Retrying authentication with the updated shared login",
        });
      }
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
        "--tmpfs",
        projectTmpfs,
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
          },
          prompt,
        ),
      ];
      const harnessStarted = Date.now();
      let firstActivity = false;
      let log = "",
        lineBuffer = "";
      const meter = new UsageMeter(e.harness);
      const activityEvents = activityReader(e.harness);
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
        child.stdout.on("data", (b) => {
          log = (log + b).slice(-2_000_000);
          lineBuffer += b.toString();
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() || "";
          for (const line of lines) {
            meter.line(line);
            for (const entry of activityEvents(line)) {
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
            const p = progressEvent(e.harness, line);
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
        });
        child.stderr.on("data", (b) => {
          stderr = (stderr + b).slice(-50_000);
          const text = b.toString();
          if (text.trim())
            o.record({
              kind: "event",
              title: `stderr · ${text.trim().split("\n", 1)[0].slice(0, 280)}`,
              detail: text,
            });
        });
        child.on("close", (code) => {
          meter.line(lineBuffer);
          for (const entry of activityEvents(lineBuffer)) o.record(entry);
          o.record({
            kind: "event",
            title: `Harness exited with code ${code}`,
          });
          done(code ?? 1);
        });
      });
      return { code, log, meter };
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
      retry: (run) => preInferenceAuthFailure(e.harness, run.log, stderr),
      interrupted: o.interrupted,
    },
  );
  const result = parseProvider(e.harness, providerRun.log, stderr);
  result.nativeId ||= nativeId;
  result.output ||= latestReply;
  let usage: TokenUsage | undefined = providerRun.meter.usage();
  const logAfter = harnessLog(o.home, e.harness, result.nativeId);
  // A different conversation than the one resumed has no earlier part here.
  const start = !native || result.nativeId === native ? logBefore?.length : 0;
  // Codex reports the thread's running total; its rollout separates this run.
  const runUsage = adapter.conversation.runUsage;
  if (runUsage)
    usage =
      (logAfter &&
        start !== undefined &&
        runUsage(
          logAfter.subarray(0, start).toString("utf8"),
          logAfter.subarray(start).toString("utf8"),
        )) ||
      (native ? undefined : usage);
  const measure = adapter.conversation.measure;
  if (logAfter && o.measured && measure)
    try {
      const conversation = measure(logAfter.toString("utf8"), start ?? 0);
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
  if (usage)
    o.record({
      kind: "event",
      title: `Used ${usageLine(usage)}`,
      detail: JSON.stringify({ usage, context: o.measured }, null, 2),
    });
  writeFileSync(o.log, redact(providerRun.log + "\n" + stderr), {
    mode: 0o600,
  });
  return { code: providerRun.code, parsed: result, usage, stderr };
}
