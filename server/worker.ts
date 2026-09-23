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
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
while (!stopping) {
  try {
    const job = (await api("/claim")) as Job | null;
    if (job && stopping) {
      await api(`/runs/${job.run.id}/complete`, {
        leaseToken: job.run.leaseToken,
        status: "paused",
        output: "Worker stopped before execution began. Resume when ready.",
      });
    } else if (job && !active.has(job.run.id)) active.set(job.run.id, run(job));
  } catch (error) {
    console.error(String(error));
  }
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
