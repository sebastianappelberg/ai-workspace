// Keeps the agent image on the newest harness releases and reports what they offer.
// A new image replaces the current one only after the adapter flags still parse.
import type { Entity } from "../contract/records.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Effort, HarnessCatalog, HarnessModel } from "../shared/types.ts";
import { modelDisplayName, efforts } from "../shared/models.ts";
import {
  command,
  runWithCredentials,
  recoverHomeCredentials,
  credentialGeneration,
  subscriptionContainer,
  stopSubscriptionContainer,
  discardHomeCredentials,
  harnessArgs,
  isolationArgs,
  type WorkerConfig,
} from "./execution.ts";

type Runner = typeof command;
type Harness = HarnessCatalog["harness"];
export type HarnessVersions = Record<Harness, string>;
export type ReportedCatalog = Omit<HarnessCatalog, keyof Entity>;

const packages: Record<Harness, string> = {
  codex: "@openai/codex",
  claude: "@anthropic-ai/claude-code",
};
const labels: Record<Harness, string> = {
  codex: "workspace.codex-version",
  claude: "workspace.claude-version",
};
export const revisionLabel = "workspace.agent-revision";

/** Identifies the image definition, so a changed Dockerfile is rebuilt. */
export const agentRevision = (dockerfile: string) =>
  createHash("sha256")
    .update(readFileSync(dockerfile))
    .digest("hex")
    .slice(0, 12);
const harnesses = Object.keys(packages) as Harness[];

async function checked(runner: Runner, args: string[], timeout?: number) {
  const result = await runner("docker", args, { timeout });
  // A stopped client usually has no output, so the timeout is the only cause to report.
  const output = (result.stderr || result.stdout).slice(-2000);
  if (result.timedOut)
    throw new Error(
      `docker ${args[0]} timed out${timeout ? ` after ${timeout / 1000}s` : ""}${output ? `: ${output}` : ""}`,
    );
  if (result.code) throw new Error(output || `docker ${args[0]} failed`);
  return result.stdout;
}

export async function latestVersions(
  fetcher: typeof fetch = fetch,
): Promise<HarnessVersions> {
  const versions = await Promise.all(
    harnesses.map(async (harness) => {
      const response = await fetcher(
        `https://registry.npmjs.org/${packages[harness].replace("/", "%2f")}/latest`,
        { signal: AbortSignal.timeout(20_000) },
      );
      if (!response.ok)
        throw new Error(
          `npm registry returned ${response.status} for ${packages[harness]}`,
        );
      const { version } = (await response.json()) as { version?: unknown };
      if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version))
        throw new Error(`Unexpected version for ${packages[harness]}`);
      return [harness, version] as const;
    }),
  );
  return Object.fromEntries(versions) as HarnessVersions;
}

async function imageLabels(image: string, runner: Runner) {
  const result = await runner("docker", [
    "image",
    "inspect",
    "--format",
    "{{json .Config.Labels}}",
    image,
  ]);
  if (result.code) return undefined;
  return (JSON.parse(result.stdout || "null") || {}) as Record<string, string>;
}

async function imageVersions(
  image: string,
  runner: Runner = command,
): Promise<HarnessVersions | undefined> {
  const found = await imageLabels(image, runner);
  return found && versionsFrom(found);
}
const versionsFrom = (found: Record<string, string>) =>
  Object.fromEntries(
    harnesses.map((harness) => [harness, found[labels[harness]] || "unknown"]),
  ) as HarnessVersions;

// Every flag the worker passes must still be accepted by the new release.
export async function verifyAdapters(image: string, runner: Runner = command) {
  const probe = (...args: string[]) =>
    checked(runner, [
      "run",
      "--rm",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,nodev,size=64m",
      "-e",
      "HOME=/tmp",
      image,
      ...args,
    ]);
  // A planning run uses every flag, including the chat-only streaming flag.
  const run = {
    model: "probe",
    effort: "high",
    harness: "codex",
    instructionsFile: "/tmp/repository-instructions.md",
  } as Parameters<typeof harnessArgs>[0];
  for (const sessionId of [undefined, "probe-session"]) {
    const args = harnessArgs({ ...run, harness: "codex", sessionId }, "--help");
    // Codex rejects unknown flags even with --help.
    await probe(...args).catch((error: Error) => {
      throw new Error(
        `Codex no longer accepts the worker's flags: ${error.message}`,
      );
    });
  }
  const help = await probe("claude", "--help");
  // Claude Code ignores unknown flags here, so compare against its help and,
  // for hidden flags, against the installed package.
  const flags = harnessArgs(
    { ...run, harness: "claude", sessionId: "probe-session" },
    "",
  )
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
}

export async function updateAgentImage(
  config: Pick<WorkerConfig, "image"> & {
    dockerfile: string;
    revision?: string;
  },
  runner: Runner = command,
  fetcher: typeof fetch = fetch,
): Promise<{ updated: boolean; versions: HarnessVersions }> {
  const wanted = await latestVersions(fetcher);
  const revision = config.revision ?? agentRevision(config.dockerfile);
  const found = await imageLabels(config.image, runner);
  const current = found && versionsFrom(found);
  if (
    current &&
    harnesses.every((h) => current[h] === wanted[h]) &&
    found[revisionLabel] === revision
  )
    return { updated: false, versions: current };
  const candidate = `${config.image}-candidate`;
  await checked(
    runner,
    [
      "build",
      "--pull",
      // The legacy builder otherwise keeps a failed step's container, with
      // everything that step wrote, after every failed retry.
      "--force-rm",
      "-f",
      config.dockerfile,
      "--build-arg",
      `CODEX_VERSION=${wanted.codex}`,
      "--build-arg",
      `CLAUDE_VERSION=${wanted.claude}`,
      "--build-arg",
      `AGENT_REVISION=${revision}`,
      "-t",
      candidate,
      resolve(config.dockerfile, ".."),
    ],
    1800_000,
  );
  try {
    await verifyAdapters(candidate, runner);
    await checked(runner, ["tag", candidate, config.image]);
  } finally {
    await runner("docker", ["image", "rm", candidate]);
  }
  return { updated: true, versions: wanted };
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

// Codex serves the catalog for the signed-in subscription, so the probe uses
// the same credentials and isolation as a run, in a home reserved for it.
export async function harnessCatalogs(
  config: WorkerConfig,
  runner: Runner = command,
): Promise<ReportedCatalog[]> {
  const versions = await imageVersions(config.image, runner);
  if (!versions) throw new Error(`Agent image ${config.image} is missing`);
  const root = resolve(config.root, "harness-catalog");
  const empty = resolve(root, "empty");
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  const inImage = async (harness: Harness, args: string[]) => {
    const home = resolve(root, harness);
    mkdirSync(resolve(home, `.${harness}`), { recursive: true, mode: 0o700 });
    const container = subscriptionContainer(config, home);
    const run = async () => {
      const result = await runner(
        "docker",
        [
          "run",
          "--rm",
          "--name",
          container.name,
          ...container.labels,
          ...isolationArgs(empty, home, empty, false),
          config.image,
          ...args,
        ],
        { timeout: 45_000 },
      );
      if (result.timedOut) throw new Error("docker run timed out after 45s");
      return result;
    };
    // Offline catalogs remain available without launching from an old login.
    const signedIn = credentialGeneration(config, harness);
    if (!signedIn) {
      const outcome = await recoverHomeCredentials(
        config,
        harness,
        home,
        (name) => stopSubscriptionContainer(name, runner),
      );
      if (["termination_unconfirmed", "writeback_failed"].includes(outcome))
        throw new Error("Cannot recover previous subscription invocation");
      discardHomeCredentials(harness, home);
    }
    const result = signedIn
      ? await runWithCredentials(config, harness, home, run, {
          container: container.name,
          stopContainer: (name) => stopSubscriptionContainer(name, runner),
          stop: () => stopSubscriptionContainer(container.name, runner),
          report: (outcome) =>
            console.log(`Subscription catalog · ${harness} · ${outcome}`),
        })
      : await run().catch(async (error) => {
          await stopSubscriptionContainer(container.name, runner).catch(
            () => {},
          );
          throw error;
        });
    if (result.code) throw new Error("Provider catalog probe failed");
    return result.stdout;
  };
  const checkedAt = new Date().toISOString();
  return [
    {
      harness: "codex",
      version: versions.codex,
      models: parseCodexModels(
        await inImage("codex", ["codex", "debug", "models"]),
      ),
      checkedAt,
    },
    {
      harness: "claude",
      version: versions.claude,
      models: parseClaudeModels(
        await inImage("claude", ["python3", "-c", claudeCatalogProbe]),
        parseClaudeEfforts(await inImage("claude", ["claude", "--help"])),
      ),
      checkedAt,
    },
  ];
}
