import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  executeJob,
  containerName,
  command,
  type Job,
  type WorkerConfig,
  type ExecutionResult,
} from "./execution.ts";
import { updateAgentImage, harnessCatalogs } from "./harnesses.ts";
import { applyPullRequestActions, readPullRequest } from "./github-pulls.ts";
import type { PullRequestActions, PullRequestTarget } from "./pull-requests.ts";
const url = process.env.WORKSPACE_URL || "http://127.0.0.1:3000";
const token = process.env.WORKER_TOKEN;
if (!token) throw new Error("WORKER_TOKEN is required");
const config: WorkerConfig = {
  root: resolve(process.env.EXECUTION_DIR || "./data/executions"),
  repositoryRoot: resolve(process.env.REPOSITORY_ROOT || "./repositories"),
  image: process.env.AGENT_IMAGE || "workspace-agent:local",
  codexAuthFile: process.env.CODEX_AUTH_FILE,
  claudeCredentialsFile: process.env.CLAUDE_CREDENTIALS_FILE,
  deliveryToken: process.env.DELIVERY_TOKEN,
};
mkdirSync(config.root, { recursive: true, mode: 0o700 });
async function api(path: string, body: unknown = {}) {
  const response = await fetch(`${url}/api/worker${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok)
    throw new Error(`Worker API ${response.status}: ${await response.text()}`);
  return response.json();
}
let stopping = false;
const active = new Map<string, Promise<void>>();
async function run(job: Job) {
  const heartbeat = setInterval(() => {
    void api(`/runs/${job.run.id}/heartbeat`, {
      leaseToken: job.run.leaseToken,
    }).catch((error) => console.error(String(error)));
  }, 20_000);
  try {
    let result: ExecutionResult;
    try {
      const github =
        config.deliveryToken || !job.context.repository
          ? undefined
          : ((await api("/github/token")) as { token?: string });
      result = await executeJob(
        job,
        { ...config, deliveryToken: config.deliveryToken || github?.token },
        command,
        async () => {
          job.run.agentStarted = true;
          await api(`/runs/${job.run.id}/heartbeat`, {
            leaseToken: job.run.leaseToken,
            agentStarted: true,
          });
        },
        (progress) =>
          api(`/runs/${job.run.id}/heartbeat`, {
            leaseToken: job.run.leaseToken,
            progress,
          }),
      );
    } catch (error) {
      await command("docker", [
        "stop",
        "--time",
        "20",
        containerName(job.run.id),
        `${containerName(job.run.id)}-system`,
      ]);
      result = {
        status: stopping ? "paused" : "failed",
        output: String(error),
        agentStarted: job.run.agentStarted || false,
      };
    }
    if (stopping && result.status !== "succeeded") {
      result.status = "paused";
      result.retryAt = undefined;
      result.stopReason = "interrupted";
    }
    // A failed response never starts new execution: executeJob reconciles the durable result on resume.
    await api(`/runs/${job.run.id}/complete`, {
      ...result,
      output: result.output.slice(-200_000),
      leaseToken: job.run.leaseToken,
    });
  } catch (error) {
    console.error(`Run ${job.run.id}: ${String(error)}`);
  } finally {
    clearInterval(heartbeat);
    active.delete(job.run.id);
  }
}
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await Promise.all(
    [...active.keys()].map((id) =>
      command("docker", [
        "stop",
        "--time",
        "20",
        containerName(id),
        `${containerName(id)}-system`,
      ]),
    ),
  );
  await Promise.all(active.values());
}
// New runs pick up a newer harness as soon as it is verified; running
// containers keep the image they started with.
const harnessCheckInterval = 6 * 3600_000;
let harnessCheck: Promise<void> | undefined;
let lastHarnessCheck = 0;
async function refreshHarnesses() {
  let updateError: string | undefined;
  try {
    const { updated, versions } = await updateAgentImage({
      image: config.image,
      dockerfile: resolve("deploy/agent.Dockerfile"),
    });
    if (updated)
      console.log(
        `Agent image now has Codex ${versions.codex} and Claude Code ${versions.claude}`,
      );
  } catch (error) {
    updateError = String(error);
    console.error(
      `Harness update failed; keeping the current image: ${updateError}`,
    );
  }
  try {
    const catalogs = await harnessCatalogs(config);
    await api("/harnesses", {
      catalogs: catalogs.map((catalog) => ({ ...catalog, updateError })),
    });
  } catch (error) {
    console.error(`Harness catalog: ${String(error)}`);
  }
}
// Pull requests are followed from here, with the delivery credential, so the
// application never calls GitHub on a work item's behalf.
const pullRequestInterval = 30_000;
let pullRequestWatch: Promise<void> | undefined;
let lastPullRequestWatch = 0;
async function watchPullRequests() {
  const targets = (await api("/pull-requests")) as PullRequestTarget[];
  if (!targets.length) return;
  const token =
    config.deliveryToken ||
    ((await api("/github/token")) as { token?: string }).token;
  for (const target of targets) {
    try {
      if (!token)
        throw new Error(
          "Connect GitHub in the workspace to follow this pull request",
        );
      const { nodeId, ...observation } = await readPullRequest(target, token);
      const actions = (await api(`/pull-requests/${target.workItemId}`, {
        observation,
      })) as PullRequestActions;
      await applyPullRequestActions(target, nodeId, actions, token);
    } catch (error) {
      await api(`/pull-requests/${target.workItemId}`, {
        error: String(error).slice(0, 1000),
      }).catch((reported) => console.error(String(reported)));
    }
  }
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
while (!stopping) {
  if (!harnessCheck && Date.now() - lastHarnessCheck > harnessCheckInterval) {
    lastHarnessCheck = Date.now();
    harnessCheck = refreshHarnesses().finally(() => {
      harnessCheck = undefined;
    });
  }
  if (
    !pullRequestWatch &&
    Date.now() - lastPullRequestWatch > pullRequestInterval
  ) {
    lastPullRequestWatch = Date.now();
    pullRequestWatch = watchPullRequests()
      .catch((error) => console.error(`Pull requests: ${String(error)}`))
      .finally(() => {
        pullRequestWatch = undefined;
      });
  }
  try {
    const job = (await api("/claim")) as Job | null;
    if (job && stopping) {
      await api(`/runs/${job.run.id}/complete`, {
        leaseToken: job.run.leaseToken,
        status: "paused",
        stopReason: "interrupted",
        output: "Worker stopped before execution began. Resume when ready.",
      });
    } else if (job && !active.has(job.run.id)) active.set(job.run.id, run(job));
  } catch (error) {
    console.error(String(error));
  }
  // A short idle wait keeps chat turns responsive; claiming is one cheap request.
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
