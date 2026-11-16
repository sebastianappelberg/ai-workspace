// The contract between the application and the operations runner. The runner
// imports this and no application code, so it can move to its own server: the
// only thing they share is this schema, spoken over HTTP.
//
// All the runner does is jobs: one adapter operation each, such as an app's
// health or a platform's deployments. It claims jobs (`/claim`), keeps their
// leases (`/jobs/:id/renew`) and reports each one's output (`/jobs/:id/report`),
// which the application checks against the operation's schema here.
import { z } from "zod";
import type { SealedSecret } from "./seal.ts";
import type { ApprovalKind, ApprovedItem } from "./approvals.ts";
import type { AccessPrincipal, AccessScope } from "./access.ts";

/** Raised when the two sides stop understanding each other. */
export const runnerProtocol = 9;
/** What of an output is kept and shown to agents: the owner sees it all. */
export const outputKeptBytes = 64 * 1024;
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
const text = (max: number) => z.string().max(max);
const name = z.string().min(1).max(200);
export const platformArea = z.enum(["pages", "workers", "builds"]);
export const platformDomainSchema = z.object({
  host: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-z0-9.*-]+$/),
  kind: z.enum(["custom", "platform"]),
  status: text(40).optional(),
  message: text(500).optional(),
  zone: text(253).optional(),
});
const deploymentStatus = z.enum([
  "queued",
  "building",
  "deploying",
  "live",
  "failed",
  "canceled",
  "superseded",
]);
export const deploymentSchema = z.object({
  id: name,
  environment: z.enum(["production", "preview"]),
  status: deploymentStatus,
  stage: text(100).optional(),
  branch: text(200).optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/i)
    .optional(),
  message: text(500).optional(),
  url: text(500).optional(),
  createdOn: text(40),
  source: text(100).optional(),
  versions: z
    .array(
      z.object({
        id: name,
        percentage: z.number().min(0).max(100),
        commit: z
          .string()
          .regex(/^[0-9a-f]{7,64}$/i)
          .optional(),
        build: name.optional(),
      }),
    )
    .max(10)
    .optional(),
  build: name.optional(),
});
export const platformResourceSchema = z.object({
  type: z.enum(["pages-project", "worker"]),
  externalAccountId: z.string().min(1).max(64),
  externalAccountName: text(200).optional(),
  name,
  tag: text(64).optional(),
  repository: z.object({ provider: text(40), owner: name, name }).optional(),
  productionBranch: text(200).optional(),
  domains: z.array(platformDomainSchema).max(50),
  details: z.object({
    framework: text(100).optional(),
    usesFunctions: z.boolean().optional(),
    hasAssets: z.boolean().optional(),
    deployedFrom: text(100).optional(),
    modifiedOn: text(40).optional(),
  }),
});
export type PlatformResourceReport = z.infer<typeof platformResourceSchema>;
/** What a platform answered, from a resource's point of view. */
export const platformOutcome = z.enum([
  "ok",
  "unauthorized",
  "unreachable",
  "invalid",
  "credential_missing",
  "not_found",
]);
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
const passkeyView = z.object({
  credentialId: z.string().max(1400),
  name: z.string().max(100),
  createdAt: z.string().max(40),
  lastUsedAt: z.string().max(40).optional(),
  transports: passkeyTransportsSchema.optional(),
});
export const batchItemResult = z.enum([
  "done",
  "already_done",
  "conflict",
  "refused",
  "unknown",
  "failed",
]);
const accounts = z
  .array(z.object({ id: z.string().min(1).max(64), name: text(200) }))
  .max(50);
/** What a token change came to: stored with the accounts it reaches, or not. */
const credentialOutput = z.object({
  ok: z.boolean(),
  error: text(500).optional(),
  accounts: accounts.optional(),
});
/** What came of recording an access grant or its narrowing. */
const accessOutput = z.object({
  ok: z.boolean(),
  error: z.string().max(500).optional(),
});
/** What came of enrolling, trying or removing a passkey, and the list now. */
const passkeyOutput = z.object({
  ok: z.boolean(),
  error: z.string().max(500).optional(),
  passkeys: z.array(passkeyView).max(50),
});

/** Each operation's output, by name; names are unique across adapters. */
export const jobOutputs = {
  // ops-app: an app implementing workbench-ops/1, signed with the project's key.
  key: z.object({
    publicKey: z.string().regex(/^[\w-]{43}$/),
    keyId: z.string().regex(/^[\w-]{1,64}$/),
  }),
  health: z.object({
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    latencyMs: z.number().nonnegative().optional(),
    status: z.enum(["pass", "warn", "fail"]).optional(),
    version: z.string().max(200).optional(),
    checks: z.array(check).max(50).optional(),
  }),
  conformance: z.object({
    outcome: runnerOutcome,
    /** The app answered at all, so its problems are worth reporting. */
    reachable: z.boolean(),
    problems: z.array(z.string().max(500)).max(50),
    contract: contract.optional(),
  }),
  logs: z.object({
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    lines: z.array(logLine).max(500).optional(),
    gap: z.boolean().optional(),
    /** The app has more lines ready, so ask again without waiting. */
    more: z.boolean().optional(),
  }),
  queues: z.object({
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    queues: z.array(queue).max(10).optional(),
  }),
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
      kind: z.literal("finished"),
      /** Refused: the runner wouldn't run it, so nothing was sent. */
      outcome: z.enum(["ok", "refused"]),
      message: z.string().max(500).optional(),
    }),
  ]),
  // site: a plain request to a public address.
  probe: z.object({
    ok: z.boolean(),
    status: z.number().int().optional(),
    latencyMs: z.number().nonnegative().optional(),
    tlsExpiresAt: z.string().max(100).optional(),
    message: z.string().max(2000).optional(),
  }),
  // Token platforms, such as cloudflare.
  /** A token stored once the platform accepts it, or a stored one forgotten. */
  connect: credentialOutput,
  disconnect: credentialOutput,
  /** Everything one token can see, with named fields only. */
  resources: z.object({
    /** The token it used, so a report about a replaced one is ignored. */
    credentialVersion: z.number().int().min(0),
    outcome: platformOutcome,
    message: text(2000).optional(),
    accounts,
    proven: z.array(platformArea).max(3),
    missing: z.array(platformArea).max(3),
    resources: z.array(platformResourceSchema).max(500),
    /** Areas listed in full, whose resources not listed are gone. */
    complete: z.array(platformArea).max(3),
  }),
  deployments: z.object({
    outcome: platformOutcome,
    message: text(2000).optional(),
    deployments: z.array(deploymentSchema).max(50).optional(),
    /** The deployment serving production, where the platform says. */
    live: name.optional(),
    domains: z.array(platformDomainSchema).max(50).optional(),
    /** Areas the token was refused, such as builds. */
    missing: z.array(platformArea).max(3).optional(),
  }),
  "build-log": z.object({
    deploymentId: name,
    outcome: platformOutcome,
    message: text(2000).optional(),
    lines: z
      .array(z.object({ ts: text(40).optional(), line: text(2000) }))
      .max(2000)
      .optional(),
    truncated: z.boolean().optional(),
    incomplete: z.boolean().optional(),
  }),
  // passkeys: the runner's own list of the owner's passkeys.
  register: passkeyOutput,
  try: passkeyOutput,
  remove: passkeyOutput,
  /** An access grant's signature, checked and recorded, or why not. */
  grant: accessOutput,
  /** A narrowing or revocation, recorded so the runner applies it. */
  narrow: accessOutput,
};
export type JobOperation = keyof typeof jobOutputs;
export type JobOutput<O extends JobOperation = JobOperation> = z.infer<
  (typeof jobOutputs)[O]
>;
type Assertion = z.infer<typeof passkeyAssertionSchema>;
/** Which one resource on a platform connection a job may name. */
export interface ResourceAddress {
  resourceType: string;
  externalAccountId: string;
  name: string;
  tag?: string;
  productionBranch?: string;
}
/**
 * The owner's approval a write job runs under: everything the statement
 * (`approveStatement`) is rebuilt from, and the signature. The runner checks
 * it before the adapter runs, and the adapter runs only these items, each
 * input exactly as signed. With no signature, it was approved automatically:
 * the job's `access` must let every item run without asking.
 */
export interface JobApproval {
  id: string;
  kind: ApprovalKind;
  connectionId: string;
  resourceId: string;
  address?: string;
  items: ApprovedItem[];
  /** The thumbprint of the sealing key the owner's secrets were sealed to. */
  sealKey?: string;
  expiresAt: string;
  /** The owner's passkey; absent for a write an access grant approves. */
  assertion?: Assertion;
}
/**
 * The access grant a job runs under, as signed (`accessStatement` is rebuilt
 * from it), and what the job is: its resource and whose work it is. The
 * runner checks that the grant covers it before the adapter runs, after any
 * narrowing it was told about.
 */
export interface JobAccess {
  id: string;
  connectionId: string;
  credential: string;
  scope: AccessScope;
  expiresAt: string;
  assertion: Assertion;
  resourceId: string;
  /** Whose work it is: the application's word, bounded by what's signed. */
  for: AccessPrincipal;
}
/** A grant to check and record, or a narrowing of one. */
export interface AccessInput {
  accessId: string;
  expiresAt: string;
  /** A new grant: what was signed. */
  grant?: Omit<JobAccess, "id" | "resourceId" | "for">;
  /** A narrowing: what it covers now. */
  scope?: AccessScope;
  revoked?: boolean;
}
/**
 * What an approved job still has to do: the indexes not yet run, so a
 * restart resumes, and which of each item's outputs come back sealed.
 */
export interface ApplyInput {
  pending: number[];
  /** Output properties the service seals, by item index: never passed on as they are. */
  secretOutputs?: Record<string, string[]>;
}
export interface PasskeyInput {
  requestId: string;
  ownerId: string;
  expiresAt: string;
  name?: string;
  registration?: z.infer<typeof passkeyRegistrationSchema>;
  credentialId?: string;
  assertion?: Assertion;
}
/** Each operation's input, by name. */
export interface JobInputs {
  key: Record<string, never>;
  health: { baseUrl: string };
  conformance: { baseUrl: string };
  logs: { baseUrl: string; after?: string };
  queues: { baseUrl: string };
  catalogue: { baseUrl: string };
  /** One of the app's read operations, its input already encoded as a query. */
  read: { baseUrl: string; operation: string; query: string };
  apply: ApplyInput;
  probe: { url: string; expectText?: string };
  /** The token sealed to the runner's intake key, for this request. */
  connect: {
    requestId: string;
    credentialVersion: number;
    sealed?: SealedSecret;
  };
  disconnect: { requestId: string; credentialVersion: number };
  /** The application's credential version when it asked. */
  resources: { credentialVersion: number };
  deployments: ResourceAddress;
  "build-log": ResourceAddress & { deploymentId: string; build?: string };
  register: PasskeyInput;
  try: PasskeyInput;
  remove: PasskeyInput;
  grant: AccessInput;
  narrow: AccessInput;
}
/**
 * One job: an adapter's operation, with its input. `credential` names the
 * vault entry it runs with: a platform connection's token, or an app's key.
 * The id is the application's, and opaque to the runner.
 */
export type Job = {
  [O in JobOperation]: {
    id: string;
    leaseToken: string;
    adapter: string;
    operation: O;
    credential?: string;
    input: JobInputs[O];
    /** The owner's approval, which a write (`apply`) needs and nothing else takes. */
    approval?: JobApproval;
    /** The access grant it runs under, when it isn't built in. */
    access?: JobAccess;
  };
}[JobOperation];
export type JobOf<O extends JobOperation> = Extract<Job, { operation: O }>;
/** Longest a claim may wait for work to arrive. */
export const claimWaitMs = 20_000;
export const runnerClaimSchema = z.object({
  protocol: z.number().int(),
  version: z.string().max(100).optional(),
  /** How many jobs it can start now. */
  capacity: z.number().int().min(0).max(32),
  /** How long to wait for a job when none is ready, in milliseconds. */
  wait: z.number().int().min(0).max(claimWaitMs).optional(),
  /** The public half of the key tokens are sealed to; not a secret. */
  intakeKey: z
    .object({
      kty: z.literal("EC"),
      crv: z.literal("P-256"),
      x: z.string().regex(/^[\w-]{43}$/),
      y: z.string().regex(/^[\w-]{43}$/),
    })
    .optional(),
});
export type RunnerClaim = z.infer<typeof runnerClaimSchema>;
export interface RunnerClaimResult {
  jobs: Job[];
}
/** Keeps the lease of a job still running. */
export const runnerRenewSchema = z.object(leased);
/**
 * A job's output, checked against its operation's schema. An operation that
 * reports as it goes, such as `apply`, reports more than once.
 */
export const runnerJobReportSchema = z.object({
  ...leased,
  operation: z.string().max(40),
  output: z.unknown(),
});
export type RunnerJobReport = z.infer<typeof runnerJobReportSchema>;
