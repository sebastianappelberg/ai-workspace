import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const workerRuntimeSchema = z.object({
  node: z.string().max(100),
  platform: z.string().max(100),
  arch: z.string().max(100),
});
export const workerExitSchema = z.object({
  at: z.string().datetime(),
  reason: z.string().max(2000),
  runtime: workerRuntimeSchema,
});
export const workerRuntime = () => ({
  node: process.version,
  platform: process.platform,
  arch: process.arch,
});
// The launcher records exit codes/signals, never child output or environment.
// Keep only the latest exit, outside session mounts, across worker restarts.
export function recordWorkerExit(root: string, reason: string) {
  writeFileSync(
    resolve(root, "worker-exit.json"),
    JSON.stringify({
      at: new Date().toISOString(),
      reason: reason.slice(0, 2000),
      runtime: workerRuntime(),
    }),
    { mode: 0o600 },
  );
}
export function workerHealth(root: string) {
  let lastExit: z.infer<typeof workerExitSchema> | undefined;
  try {
    lastExit = workerExitSchema.parse(
      JSON.parse(readFileSync(resolve(root, "worker-exit.json"), "utf8")),
    );
  } catch {
    /* No crash recorded, or an interrupted write. */
  }
  return { runtime: workerRuntime(), ...(lastExit && { lastExit }) };
}
