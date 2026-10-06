import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { ProviderResult } from "./providers.ts";
import { redact } from "./domain.ts";

const phaseSchema = z.object({
  harness: z.enum(["codex", "claude"]),
  kind: z.enum(["turn", "review", "repair"]),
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
) {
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
  writeFileSync(
    resolve(directory, "native.json"),
    JSON.stringify({ harness, kind, nativeId: parsed.nativeId }),
    { mode: 0o600 },
  );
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
      (kind === "review" && phase.revision !== revision)
    )
      return;
    return phase.parsed;
  } catch {
    return;
  }
}
