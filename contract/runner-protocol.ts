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
import { profileOutputs } from "./profiles/index.ts";
import { platformAccounts } from "./profiles/platform.ts";
export {
  batchItemResult,
  sealedOutputsBytes,
  sealedSchema,
} from "./profiles/actions.ts";
export {
  deploymentSchema,
  platformArea,
  platformDomainSchema,
  platformOutcome,
  platformResourceSchema,
  runnerOutcome,
  type PlatformResourceReport,
} from "./profiles/platform.ts";

/** Raised when the two sides stop understanding each other. */
export const runnerProtocol = 12;
/** What of an output is kept and shown to agents: the owner sees it all. */
export const outputKeptBytes = 64 * 1024;
const leased = { leaseToken: z.string().min(1).max(200) };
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
const passkeyView = z.object({
  credentialId: z.string().max(1400),
  name: z.string().max(100),
  createdAt: z.string().max(40),
  lastUsedAt: z.string().max(40).optional(),
  transports: passkeyTransportsSchema.optional(),
});
const accounts = platformAccounts;
/** What a token change came to: stored with the accounts it reaches, or not. */
const credentialOutput = z.object({
  ok: z.boolean(),
  error: z.string().max(500).optional(),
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

/**
 * The runner's own operations: a credential's, by how its integration signs
 * in (a project's key, a token), and its passkeys and access grants. They
 * belong to no profile, and the core runs them for every integration alike.
 */
export const internalOutputs = {
  /** Makes the project's key, or answers the one it already has. */
  key: z.object({
    publicKey: z.string().regex(/^[\w-]{43}$/),
    keyId: z.string().regex(/^[\w-]{1,64}$/),
  }),
  /** A token stored once the platform accepts it, or a stored one forgotten. */
  connect: credentialOutput,
  disconnect: credentialOutput,
  // passkeys: the runner's own list of the owner's passkeys.
  register: passkeyOutput,
  try: passkeyOutput,
  remove: passkeyOutput,
  /** An access grant's signature, checked and recorded, or why not. */
  grant: accessOutput,
  /** A narrowing or revocation, recorded so the runner applies it. */
  narrow: accessOutput,
};
/**
 * Each operation's output, by name: a profile's (contract/profiles/) or the
 * runner's own. Integration-defined operations run as an actions profile's
 * `read` or `apply`, so a name is only unique within its integration.
 */
export const jobOutputs = { ...profileOutputs, ...internalOutputs };
export type InternalOperation = keyof typeof internalOutputs;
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
 * The one platform resource a read or write of its integration's own
 * operations is for: only what its id is made from (`resourceKey`), so the
 * runner can tell that it's the resource a grant or approval was signed for.
 */
export type ResourceIdentity = Pick<
  ResourceAddress,
  "resourceType" | "externalAccountId" | "name"
>;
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
  /** A platform resource's identity, for a resource with no address. */
  resource?: ResourceIdentity;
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
  /**
   * One of a resource's read operations: on an app at its address, its
   * input already encoded as a query; or on a platform resource, by its
   * identity. Either way the input as checked against the catalogue too.
   */
  read: {
    baseUrl?: string;
    resource?: ResourceIdentity;
    operation: string;
    query: string;
    input?: Record<string, unknown>;
  };
  apply: ApplyInput;
  probe: { url: string; expectText?: string };
  /** The token sealed to the runner's intake key, for this request. */
  connect: {
    requestId: string;
    credentialVersion: number;
    sealed?: SealedSecret;
  };
  disconnect: { requestId: string; credentialVersion: number };
  /**
   * The application's credential version when it asked. For an integration
   * that signs in with the sources' credential, the only repositories
   * (`owner/name`, lower case) it wants: the projects' sources and those
   * already linked. Nothing else is kept.
   */
  resources: { credentialVersion: number; repositories?: string[] };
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
 * credential it runs with, as access grants bind it: a vault entry (a
 * platform connection's token, or an app's key), or `source:{connection}`
 * for the sources' credential, which comes with the job.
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
    /**
     * For an integration that signs in with the sources' credential: that
     * credential, sealed to the runner's intake key for this job alone
     * (`sourceSealId`). The runner uses it for this job and never keeps it.
     */
    sourceCredential?: SealedSecret;
  };
}[JobOperation];
export type JobOf<O extends JobOperation> = Extract<Job, { operation: O }>;
/**
 * What a job's source credential is sealed for: the job and its lease, so it
 * opens for no other job, nor this one after it's handed out again.
 */
export const sourceSealId = (job: Pick<Job, "id" | "leaseToken">) =>
  `${job.id}|${job.leaseToken}`;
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
      kty: z.literal("OKP"),
      crv: z.literal("X25519"),
      x: z.string().regex(/^[\w-]{43}$/),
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
