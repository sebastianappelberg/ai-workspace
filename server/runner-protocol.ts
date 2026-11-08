// The contract between the application and the operations runner. The runner
// imports this and no application code, so it can move to its own server: the
// only thing they share is this schema, spoken over HTTP.
import { z } from "zod";

/** Raised when the two sides stop understanding each other. */
export const runnerProtocol = 4;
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
const actionId = z.string().regex(/^[\w.:-]{1,64}$/);
const field = z.object({
  label: z.string().max(100),
  value: z.string().max(500),
  kind: z.enum(["text", "url", "time"]).optional(),
});
const queueItem = z.object({
  id: z.string().min(1).max(200),
  title: z.string().max(300),
  summary: z.string().max(1000).optional(),
  updatedAt: z.string().max(100).optional(),
  fields: z.array(field).max(10),
  sections: z
    .array(
      z.object({ title: z.string().max(200), fields: z.array(field).max(20) }),
    )
    .max(4),
  actions: z
    .array(
      z.object({
        id: actionId,
        label: z.string().max(100),
        reversible: z.boolean(),
      }),
    )
    .max(8),
});
const queue = z.object({
  id: actionId,
  title: z.string().max(200),
  open: z.number().int().min(0),
  items: z.array(queueItem).max(500),
});
const b64url = (max: number) =>
  z
    .string()
    .regex(/^[\w-]*$/)
    .max(max);
export const passkeyAssertionSchema = z.object({
  credentialId: b64url(1400),
  clientDataJSON: b64url(4000),
  authenticatorData: b64url(4000),
  signature: b64url(2000),
});
/** WebAuthn's names for how a passkey is reached: "internal", "hybrid", "usb"... */
export const passkeyTransportsSchema = z
  .array(z.string().regex(/^[a-z][a-z-]{0,19}$/))
  .max(8);
export const passkeyRegistrationSchema = z.object({
  credentialId: b64url(1400),
  publicKey: b64url(2000),
  algorithm: z.number().int(),
  clientDataJSON: b64url(4000),
  authenticatorData: b64url(8000),
  transports: passkeyTransportsSchema.optional(),
});
const fieldError = z.object({
  field: z.string().max(64).optional(),
  message: z.string().max(500),
});
// A catalogue's operations as the runner normalised them with check.mjs. The
// shapes are checked loosely here and in full where they're read.
const operationField = z
  .object({
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
    kind: z.enum(["string", "integer", "number", "boolean", "enum", "array"]),
    required: z.boolean(),
    title: z.string().max(100).optional(),
    description: z.string().max(500).optional(),
    secret: z.boolean().optional(),
  })
  .passthrough();
const operationSpec = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,63}$/),
  title: z.string().max(100),
  description: z.string().max(500).optional(),
  kind: z.enum(["read", "write"]),
  group: z.string().max(60).optional(),
  reversible: z.boolean().optional(),
  destructive: z.boolean().optional(),
  fields: z.array(operationField).max(50),
  secretOutputs: z.array(z.string().max(64)).max(20).optional(),
  unavailable: z.string().max(300).optional(),
});
const sealKey = z.object({
  kty: z.literal("OKP"),
  crv: z.literal("X25519"),
  kid: z.string().regex(/^[\w.:-]{1,64}$/),
  x: z.string().regex(/^[\w-]{43}$/),
});
/**
 * How much an item's sealed outputs may hold, together: the contract's limit
 * for a write's whole output, which they're part of.
 */
export const sealedOutputsBytes = 1024 * 1024;
/** A sealed value: JWE compact serialisation, checked in full by its reader. */
const sealed = z
  .string()
  .max(sealedOutputsBytes)
  .regex(/^[\w-]+\.\.[\w-]+\.[\w-]*\.[\w-]+$/);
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
    kind: z.literal("queues"),
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    queues: z.array(queue).max(10).optional(),
  }),
  z.object({
    ...leased,
    kind: z.literal("catalogue"),
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    sealKey: sealKey.optional(),
    operations: z.array(operationSpec).max(200).optional(),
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
const passkeyView = z.object({
  credentialId: z.string().max(1400),
  name: z.string().max(100),
  createdAt: z.string().max(40),
  lastUsedAt: z.string().max(40).optional(),
  transports: passkeyTransportsSchema.optional(),
});
/** What became of a passkey request, with the owner's passkeys as they now are. */
export const runnerPasskeyReportSchema = z.object({
  ...leased,
  ok: z.boolean(),
  error: z.string().max(500).optional(),
  passkeys: z.array(passkeyView).max(50),
});
export type RunnerPasskeyReport = z.infer<typeof runnerPasskeyReportSchema>;
export const batchItemResult = z.enum([
  "done",
  "already_done",
  "conflict",
  "refused",
  "unknown",
  "failed",
]);
/** One action's outcome as it happens, then the batch's end. */
export const runnerBatchReportSchema = z.discriminatedUnion("kind", [
  z.object({
    ...leased,
    kind: z.literal("item"),
    index: z.number().int().min(0).max(1000),
    status: batchItemResult,
    message: z.string().max(500).optional(),
    errors: z.array(fieldError).max(50).optional(),
    /** What the app answered, without secrets, clipped to what's kept. */
    output: z.record(z.string(), z.unknown()).optional(),
    outputClipped: z.boolean().optional(),
    /** Secret outputs as the app sealed them to the approving device. */
    sealed: z
      .record(z.string().max(64), sealed)
      .refine(
        (values) =>
          Object.values(values).reduce((n, v) => n + v.length, 0) <=
          sealedOutputsBytes,
        `Sealed outputs are limited to ${sealedOutputsBytes} characters together`,
      )
      .optional(),
  }),
  z.object({
    ...leased,
    kind: z.literal("finished"),
    /** Refused: the runner wouldn't run it, so nothing was sent. */
    outcome: z.enum(["ok", "refused"]),
    message: z.string().max(500).optional(),
  }),
]);
export type RunnerBatchReport = z.infer<typeof runnerBatchReportSchema>;
/** What a read answered: its output, or why there's none. */
export const runnerReadReportSchema = z.object({
  ...leased,
  outcome: z.enum([
    "ok",
    "invalid_input",
    "not_found",
    "unauthorized",
    "clock_skew",
    "unreachable",
    "invalid",
    "credential_missing",
  ]),
  message: z.string().max(500).optional(),
  errors: z.array(fieldError).max(50).optional(),
  output: z.record(z.string(), z.unknown()).optional(),
  outputBytes: z.number().int().nonnegative().optional(),
});
export type RunnerReadReport = z.infer<typeof runnerReadReportSchema>;
type Assertion = z.infer<typeof passkeyAssertionSchema>;
export type ConnectionWork = {
  connectionId: string;
  leaseToken: string;
} & (
  | { kind: "key"; keyName: string }
  | { kind: "probe"; url: string; expectText?: string }
  | { kind: "health" | "conformance"; baseUrl: string; keyName: string }
  | { kind: "queues"; baseUrl: string; keyName: string }
  | { kind: "catalogue"; baseUrl: string; keyName: string }
  | { kind: "logs"; baseUrl: string; keyName: string; after?: string }
);
/** Enrolling, trying or removing one of the owner's passkeys. */
export interface PasskeyWork {
  kind: "passkey";
  requestId: string;
  leaseToken: string;
  ownerId: string;
  action: "register" | "try" | "remove";
  expiresAt: string;
  name?: string;
  registration?: z.infer<typeof passkeyRegistrationSchema>;
  credentialId?: string;
  assertion?: Assertion;
}
/**
 * A batch the owner applied. `requests` is everything it sends, with each
 * body exactly as the owner's browser built it; the passkey signed their
 * hashes. `pending` is the indexes not yet sent, so a restart resumes.
 */
export interface BatchWork {
  kind: "batch";
  batchId: string;
  leaseToken: string;
  ownerId: string;
  connectionId: string;
  baseUrl: string;
  keyName: string;
  requests: {
    index: number;
    path: string;
    body: string;
    /** Output properties the app seals: never passed on as they are. */
    secretOutputs?: string[];
  }[];
  pending: number[];
  /** The thumbprint of the sealing key the owner's secrets were sealed to. */
  sealKey?: string;
  approval: Assertion & { expiresAt: string };
}
/** One read the owner or an agent asked for. */
export interface ReadWork {
  kind: "read";
  readId: string;
  leaseToken: string;
  baseUrl: string;
  keyName: string;
  operation: string;
  /** The input as its query, already encoded. */
  query: string;
}
export type RunnerWork = ConnectionWork | PasskeyWork | BatchWork | ReadWork;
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
