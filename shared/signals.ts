// Signals: something happened that the workbench may react to. They are
// derived from record changes inside the transaction that made them
// (server/signals.ts), or emitted for facts from outside (the worker, the
// launcher, the schedule tick, the owner's Run now). A signal is never stored
// by itself: its only stored form is the Run, push or activity row it caused.
import { z } from "zod";

const id = z.string().min(1).max(200);
const text = z.string().max(2000);
/** Text from outside the workbench (logs, CI output, app output), bounded and redacted. */
export const untrustedPartSchema = z.object({
  label: z.string().min(1).max(100),
  text: z.string().max(20_000),
});
export type UntrustedPart = z.infer<typeof untrustedPartSchema>;
/** The automation run whose work caused this signal, and how deep that chain is. */
const causeSchema = z.object({ runId: id, depth: z.number().int().min(1) });
const sessionStatus = z.enum([
  "idle",
  "queued",
  "working",
  "question",
  "blocked",
  "review",
  "paused",
]);
const base = {
  ownerId: id,
  projectId: id.optional(),
  sessionId: id.optional(),
  /** Identifies the happening, so the same one never starts work twice. */
  dedupeKey: z.string().min(1).max(300),
  /** One line for the owner, worded by the workbench; it may quote names. */
  summary: text.optional(),
  untrusted: z.array(untrustedPartSchema).max(8).optional(),
  cause: causeSchema.optional(),
};
const turnFacts = z.object({
  /** The session's status once the turn stopped. */
  status: sessionStatus,
  was: sessionStatus.optional(),
  /** The execution that ended, when one did. */
  executionId: id.optional(),
  outcome: z.enum(["succeeded", "failed", "paused"]).optional(),
  question: z.boolean().optional(),
  /** The verdict of a review step that ended, as its review artifact holds it. */
  review: z
    .object({ passed: z.boolean(), findings: z.number().int().min(0) })
    .optional(),
});
const deliveryFacts = z.object({
  deliveryId: id,
  mode: z.enum(["draft_pr", "merge_main"]).optional(),
  was: z.string().max(40).optional(),
});
const resourceFacts = z.object({
  resourceId: id,
  /** What changed: a check's id, or "sign-in" for an app refusing the workbench. */
  key: z.string().max(200),
  checkId: z.string().max(200).optional(),
  state: z.string().max(40).optional(),
});
const kinds = [
  z.object({ kind: z.literal("turn.finished"), ...base, facts: turnFacts }),
  z.object({ kind: z.literal("turn.needs_owner"), ...base, facts: turnFacts }),
  z.object({
    kind: z.literal("delivery.blocked"),
    ...base,
    facts: deliveryFacts.extend({ findings: z.number().int().min(0) }),
  }),
  z.object({
    kind: z.literal("delivery.draft_ready"),
    ...base,
    facts: deliveryFacts,
  }),
  z.object({
    kind: z.literal("delivery.merged"),
    ...base,
    facts: deliveryFacts.extend({ revision: z.string().max(64).optional() }),
  }),
  z.object({
    kind: z.literal("ci.failed_after_merge"),
    ...base,
    facts: z.object({
      deliveryId: id,
      revision: z.string().max(64),
      status: z.enum(["failed", "timed_out"]),
    }),
  }),
  z.object({
    kind: z.literal("ops.check_down"),
    ...base,
    facts: resourceFacts,
  }),
  z.object({
    kind: z.literal("ops.check_recovered"),
    ...base,
    facts: resourceFacts,
  }),
  z.object({
    kind: z.literal("ops.connection_blocked"),
    ...base,
    facts: resourceFacts,
  }),
  z.object({
    kind: z.literal("ops.production_failed"),
    ...base,
    facts: resourceFacts,
  }),
  z.object({
    kind: z.literal("approval.finished"),
    ...base,
    facts: z.object({
      approvalId: id,
      provider: z.enum(["connections"]),
      kind: z.enum(["queue", "write", "access"]),
      resourceId: id.optional(),
      status: z.enum(["done", "partial", "failed"]),
    }),
  }),
  z.object({
    kind: z.literal("approval.waiting"),
    ...base,
    facts: z.object({
      approvalId: id,
      provider: z.enum(["workspace", "connections"]),
      kind: z.enum(["action", "queue", "write", "access"]),
      needs: z.enum(["apply", "passkey"]),
      resourceId: id.optional(),
    }),
  }),
  z.object({
    kind: z.literal("account.needs_sign_in"),
    ...base,
    facts: z.object({ connectionId: id, watched: z.number().int().min(0) }),
  }),
  z.object({
    kind: z.literal("host.update_failed"),
    ...base,
    facts: z.object({
      step: z.string().max(40),
      revision: z.string().max(64),
      /** The installation's repository, normalized. */
      remote: z.string().max(500).optional(),
      /** It follows release tags, so a fix on main alone never reaches it. */
      releases: z.boolean().optional(),
      message: text,
    }),
  }),
  z.object({
    kind: z.literal("schedule.fired"),
    ...base,
    facts: z.object({ automationId: id, slot: z.string().max(40) }),
  }),
  z.object({
    kind: z.literal("manual.run"),
    ...base,
    facts: z.object({ automationId: id }),
  }),
] as const;
export const signalSchema = z.discriminatedUnion("kind", kinds);
export type Signal = z.infer<typeof signalSchema>;
export type SignalKind = Signal["kind"];
export type SignalOf<K extends SignalKind> = Extract<Signal, { kind: K }>;
export const signalKinds = kinds.map((k) => k.shape.kind.value) as SignalKind[];
/** What the owner reads for each kind, in the automation editor and Runs view. */
export const signalLabels: Record<SignalKind, string> = {
  "turn.finished": "A turn finished",
  "turn.needs_owner": "A turn needs you",
  "delivery.blocked": "A delivery stopped",
  "delivery.draft_ready": "A draft PR is ready",
  "delivery.merged": "Work merged",
  "ci.failed_after_merge": "CI failed after a merge",
  "ops.check_down": "A production check went down",
  "ops.check_recovered": "A production check recovered",
  "ops.connection_blocked": "An app stopped accepting the workbench",
  "ops.production_failed": "A production build failed",
  "approval.finished": "An approval you gave finished",
  "approval.waiting": "Something waits for your approval",
  "account.needs_sign_in": "A platform connection needs signing in",
  "host.update_failed": "A workbench update failed",
  "schedule.fired": "On a schedule",
  "manual.run": "Run now",
};
/** Signals an automation may start on; the rest only notify and record. */
export const triggerKinds = [
  "schedule.fired",
  "manual.run",
  "host.update_failed",
  "ci.failed_after_merge",
  "delivery.merged",
  "delivery.blocked",
  "ops.check_down",
  "ops.check_recovered",
  "ops.connection_blocked",
  "ops.production_failed",
] as const satisfies readonly SignalKind[];
export type TriggerKind = (typeof triggerKinds)[number];
/**
 * What a Workspace automation may be started by. Other signals belong to a
 * project and only reach that project's automations, so they never fire one
 * in the Workspace; its built-in keeps the update failure it was made for.
 */
export const workspaceTriggers = [
  "schedule.fired",
  "manual.run",
] as const satisfies readonly TriggerKind[];
/** Signals the worker may report from outside the application. */
export const externalKinds = [
  "host.update_failed",
  "ci.failed_after_merge",
  "ops.check_down",
  "ops.check_recovered",
  "ops.connection_blocked",
  "ops.production_failed",
] as const satisfies readonly SignalKind[];
