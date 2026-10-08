import {
  readFileSync,
  writeFileSync,
  readdirSync,
  lstatSync,
  existsSync,
  renameSync,
} from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { ProviderResult } from "./providers.ts";
import { redact } from "./domain.ts";

const phaseSchema = z.object({
  harness: z.enum(["codex", "claude"]),
  kind: z.enum(["turn", "review", "repair", "integration"]),
  revision: z.string(),
  parsed: z.object({
    output: z.string(),
    nativeId: z.string().optional(),
    actualModel: z.string().optional(),
    failed: z.literal(false),
    limited: z.literal(false),
  }),
});
// A completed provider turn is durable before setup and validation. Recovery retries
// those operations without asking the model to repeat already-applied changes.
export function saveProviderPhase(
  directory: string,
  harness: "codex" | "claude",
  kind: string,
  revision: string,
  parsed: ProviderResult,
  code: number,
  stopped: boolean,
  resumed?: string,
) {
  saveNativeContinuation(directory, harness, kind, parsed.nativeId);
  // A resumed conversation that fails without any response (for example, a prompt
  // that no longer fits) would fail every later resume, so later turns start fresh.
  // Docker's own launch failures (exit 125-127) say nothing about the conversation.
  if (
    resumed &&
    parsed.failed &&
    !parsed.limited &&
    !parsed.output &&
    !stopped &&
    code < 125
  )
    writeFileSync(
      resolve(directory, "abandoned.json"),
      JSON.stringify({ harness, nativeId: resumed }),
      { mode: 0o600 },
    );
  if (code !== 0 || stopped || parsed.failed || parsed.limited) return;
  writeFileSync(
    resolve(directory, "provider-result.json"),
    JSON.stringify({
      harness,
      kind,
      revision,
      parsed: { ...parsed, output: redact(parsed.output) },
    }),
    { mode: 0o600 },
  );
}
// Conversation identity survives an unsuccessful turn; its result does not.
export function saveNativeContinuation(
  directory: string,
  harness: "codex" | "claude",
  kind: string,
  nativeId?: string,
) {
  if (!nativeId) return;
  const path = resolve(directory, "native.json");
  writeFileSync(path + ".tmp", JSON.stringify({ harness, kind, nativeId }), {
    mode: 0o600,
  });
  renameSync(path + ".tmp", path);
}

export function loadNativeContinuation(
  root: string,
  harness: "codex" | "claude",
  executionId: string,
  retry: boolean,
) {
  if (!existsSync(root)) return;
  const executions = readdirSync(root)
    .map((id) => ({ id, info: lstatSync(resolve(root, id)) }))
    .filter(({ info }) => info.isDirectory())
    .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)
    .map(({ id }) => id);
  const abandoned = new Set<string>();
  for (const id of executions)
    try {
      const r = JSON.parse(
        readFileSync(resolve(root, id, "abandoned.json"), "utf8"),
      );
      if (r.harness === harness) abandoned.add(r.nativeId);
    } catch {}
  // A retry resumes only its own conversation; without one it starts fresh.
  const candidates = retry
    ? [executionId]
    : executions.filter((id) => id !== executionId);
  for (const id of candidates) {
    const directory = resolve(root, id);
    try {
      const r = JSON.parse(
        readFileSync(resolve(directory, "native.json"), "utf8"),
      );
      if (
        r.harness !== harness ||
        r.kind === "review" ||
        typeof r.nativeId !== "string" ||
        !r.nativeId
      )
        continue;
      if (abandoned.has(r.nativeId)) return;
      let history;
      // Recovery rebuilds durable context, while retaining native conversation.
      if (!retry) {
        try {
          history = JSON.parse(
            readFileSync(resolve(directory, "context-state.json"), "utf8"),
          );
        } catch {}
      }
      return { nativeId: r.nativeId as string, history };
    } catch {}
  }
}
export function loadProviderPhase(
  directory: string,
  harness: string,
  kind: string,
  revision: string,
): ProviderResult | undefined {
  try {
    const phase = phaseSchema.parse(
      JSON.parse(
        readFileSync(resolve(directory, "provider-result.json"), "utf8"),
      ),
    );
    if (
      phase.harness !== harness ||
      phase.kind !== kind ||
      ((kind === "review" || kind === "integration") &&
        phase.revision !== revision)
    )
      return;
    return phase.parsed;
  } catch {
    return;
  }
}
