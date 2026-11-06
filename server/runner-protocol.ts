// The contract between the application and the operations runner. The runner
// imports this and no application code, so it can move to its own server: the
// only thing they share is this schema, spoken over HTTP.
import { z } from "zod";

/** Raised when the two sides stop understanding each other. */
export const runnerProtocol = 2;
const check = z.object({
  id: z.string().regex(/^[\w.:-]{1,64}$/),
  status: z.enum(["pass", "warn", "fail"]),
  value: z.union([z.string().max(200), z.number()]).optional(),
  unit: z.string().max(40).optional(),
  output: z.string().max(2000).optional(),
});
const contract = z.object({
  format: z.string().max(100).optional(),
  app: z.string().max(200).optional(),
  build: z.string().max(200).optional(),
  capabilities: z.array(z.string().max(50)).max(20).optional(),
});
const logLine = z.object({
  cursor: z.string().min(1).max(200),
  time: z.string().max(100),
  severity: z.number().int().min(0).max(24),
  severityText: z.string().max(20).optional(),
  body: z.string().max(8192),
  attributes: z.record(z.string().max(64), z.string().max(500)).optional(),
});
const leased = { leaseToken: z.string().min(1).max(200) };
export const runnerOutcome = z.enum([
  "ok",
  "unauthorized",
  "clock_skew",
  "unreachable",
  "invalid",
  "credential_missing",
]);
export const runnerReportSchema = z.discriminatedUnion("kind", [
  z.object({
    ...leased,
    kind: z.literal("key"),
    publicKey: z.string().regex(/^[\w-]{43}$/),
    keyId: z.string().regex(/^[\w-]{1,64}$/),
  }),
  z.object({
    ...leased,
    kind: z.literal("probe"),
    ok: z.boolean(),
    status: z.number().int().optional(),
    latencyMs: z.number().nonnegative().optional(),
    tlsExpiresAt: z.string().max(100).optional(),
    message: z.string().max(2000).optional(),
  }),
  z.object({
    ...leased,
    kind: z.literal("health"),
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    latencyMs: z.number().nonnegative().optional(),
    status: z.enum(["pass", "warn", "fail"]).optional(),
    version: z.string().max(200).optional(),
    checks: z.array(check).max(50).optional(),
  }),
  z.object({
    ...leased,
    kind: z.literal("logs"),
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    lines: z.array(logLine).max(500).optional(),
    gap: z.boolean().optional(),
    /** The app has more lines ready, so ask again without waiting. */
    more: z.boolean().optional(),
  }),
  z.object({
    ...leased,
    kind: z.literal("conformance"),
    outcome: runnerOutcome,
    /** The app answered at all, so its problems are worth reporting. */
    reachable: z.boolean(),
    problems: z.array(z.string().max(500)).max(50),
    contract: contract.optional(),
  }),
]);
export type RunnerReport = z.infer<typeof runnerReportSchema>;
export type RunnerWork = {
  connectionId: string;
  leaseToken: string;
} & (
  | { kind: "key"; keyName: string }
  | { kind: "probe"; url: string; expectText?: string }
  | { kind: "health" | "conformance"; baseUrl: string; keyName: string }
  | { kind: "logs"; baseUrl: string; keyName: string; after?: string }
);
export const runnerClaimSchema = z.object({
  protocol: z.number().int(),
  version: z.string().max(100).optional(),
  /** How many checks it can start now. */
  capacity: z.number().int().min(0).max(32),
});
export type RunnerClaim = z.infer<typeof runnerClaimSchema>;
/** Keeps the lease of work still running. */
export const runnerRenewSchema = z.object(leased);
export interface RunnerClaimResult {
  work: RunnerWork[];
}
