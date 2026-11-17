// The actions profile: a service's catalogue of operations in the
// workbench-ops/1 shape, reads that change nothing, and writes run under an
// approval, item by item.
import { z } from "zod";
import { runnerOutcome } from "./platform.ts";

export const actionsOperations = ["catalogue", "read", "apply"] as const;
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
  external: z.boolean().optional(),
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
export const sealedSchema = z
  .string()
  .max(sealedOutputsBytes)
  .regex(/^[\w-]+\.\.[\w-]+\.[\w-]*\.[\w-]+$/);
export const batchItemResult = z.enum([
  "done",
  "already_done",
  "conflict",
  "refused",
  "unknown",
  "failed",
]);
export const actionsOutputs = {
  catalogue: z.object({
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    sealKey: sealKey.optional(),
    operations: z.array(operationSpec).max(200).optional(),
  }),
  /** A read's output, or why there's none. */
  read: z.object({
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
  }),
  /** An approval's items: each one's outcome as it happens, then the end. */
  apply: z.discriminatedUnion("kind", [
    z.object({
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
        .record(z.string().max(64), sealedSchema)
        .refine(
          (values) =>
            Object.values(values).reduce((n, v) => n + v.length, 0) <=
            sealedOutputsBytes,
          `Sealed outputs are limited to ${sealedOutputsBytes} characters together`,
        )
        .optional(),
    }),
    z.object({
      kind: z.literal("finished"),
      /** Refused: the runner wouldn't run it, so nothing was sent. */
      outcome: z.enum(["ok", "refused"]),
      message: z.string().max(500).optional(),
    }),
  ]),
};
