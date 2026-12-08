// Keeps the agent image on the newest harness releases and reports what they offer.
// A new image replaces the current one only after the adapter flags still parse.
import type { Entity } from "../contract/records.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { HarnessCatalog } from "../shared/types.ts";
import { harnessIds, perHarness } from "../shared/harnesses.ts";
import {
  adapters,
  harnesses as adapterOf,
  type Release,
} from "./harness/index.ts";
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
export type HarnessReleases = Record<Harness, Release>;
export type ReportedCatalog = Omit<HarnessCatalog, keyof Entity>;

export { claudeCatalogProbe, parseClaudeModels } from "./harness/index.ts";
const labels = perHarness((id) => adapterOf[id].image.label);
export const revisionLabel = "workspace.agent-revision";

/** Identifies the image definition, so a changed Dockerfile is rebuilt. */
export const agentRevision = (dockerfile: string) =>
  createHash("sha256")
    .update(readFileSync(dockerfile))
    .digest("hex")
    .slice(0, 12);
const harnesses: readonly Harness[] = harnessIds;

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

/** Each harness's newest release, with the build arguments that install it. */
export async function latestReleases(
  fetcher: typeof fetch = fetch,
): Promise<HarnessReleases> {
  const releases = await Promise.all(
    adapters().map(async (adapter) => {
      const release = await adapter.image.latest(fetcher);
      return [adapter.id, release] as const;
    }),
  );
  return Object.fromEntries(releases) as HarnessReleases;
}
export async function latestVersions(
  fetcher: typeof fetch = fetch,
): Promise<HarnessVersions> {
  const releases = await latestReleases(fetcher);
  return perHarness((id) => releases[id].version);
}
/** `--build-arg` arguments installing these releases. */
export const releaseBuildArgs = (releases: HarnessReleases) =>
  adapters().flatMap((adapter) =>
    Object.entries({
      [adapter.image.buildArg]: releases[adapter.id].version,
      ...releases[adapter.id].args,
    }).flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]),
  );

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
  for (const adapter of adapters())
    await adapter.verify(probe, (run, prompt) =>
      harnessArgs({ ...run, harness: adapter.id }, prompt),
    );
}

export async function updateAgentImage(
  config: Pick<WorkerConfig, "image"> & {
    dockerfile: string;
    revision?: string;
  },
  runner: Runner = command,
  fetcher: typeof fetch = fetch,
): Promise<{ updated: boolean; versions: HarnessVersions }> {
  const releases = await latestReleases(fetcher);
  const wanted = perHarness((id) => releases[id].version);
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
      ...releaseBuildArgs(releases),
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

// Codex serves the catalog for the signed-in subscription, so the probe uses
// the same credentials and isolation as a run, in a home reserved for it.
export async function harnessCatalogs(
  config: WorkerConfig,
  runner: Runner = command,
  onFailure: (harness: Harness, error: unknown) => void = () => {},
): Promise<ReportedCatalog[]> {
  const versions = await imageVersions(config.image, runner);
  if (!versions) throw new Error(`Agent image ${config.image} is missing`);
  const root = resolve(config.root, "harness-catalog");
  const empty = resolve(root, "empty");
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  const inImage = async (harness: Harness, args: string[]) => {
    const home = resolve(root, harness);
    mkdirSync(resolve(home, adapterOf[harness].homeDir), {
      recursive: true,
      mode: 0o700,
    });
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
  const catalogs: ReportedCatalog[] = [];
  const failures: unknown[] = [];
  // One harness's failure, such as a signed-out one, keeps the others' models.
  for (const adapter of adapters())
    try {
      catalogs.push({
        harness: adapter.id,
        version: versions[adapter.id],
        models: await adapter.catalog((args) => inImage(adapter.id, args)),
        checkedAt,
      });
    } catch (error) {
      failures.push(error);
      onFailure(adapter.id, error);
    }
  if (!catalogs.length && failures.length) throw failures[0];
  return catalogs;
}
