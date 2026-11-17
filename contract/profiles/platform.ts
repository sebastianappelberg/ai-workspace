// The platform profile: what the core acts on about a running service. Its
// checks (probe, health, conformance), its logs, and on a hosting platform
// what a credential can see and each resource's deployments and build logs.
// An integration offers the operations it implements; their shapes are fixed
// here, because the Production card, checks and pushes are built on them.
import { z } from "zod";

export const platformOperations = [
  "probe",
  "health",
  "conformance",
  "logs",
  "resources",
  "deployments",
  "build-log",
] as const;
const text = (max: number) => z.string().max(max);
const name = z.string().min(1).max(200);
/** A part of a service a credential may or may not reach: its description names them. */
export const platformArea = z.string().regex(/^[a-z]{1,20}$/);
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
  /** One of the resource types its integration describes. */
  type: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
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
export const runnerOutcome = z.enum([
  "ok",
  "unauthorized",
  "clock_skew",
  "unreachable",
  "invalid",
  "credential_missing",
]);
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
const accounts = z
  .array(z.object({ id: z.string().min(1).max(64), name: text(200) }))
  .max(50);
export const platformAccounts = accounts;
export const platformOutputs = {
  /** A plain request to a public address. */
  probe: z.object({
    ok: z.boolean(),
    status: z.number().int().optional(),
    latencyMs: z.number().nonnegative().optional(),
    tlsExpiresAt: z.string().max(100).optional(),
    message: z.string().max(2000).optional(),
  }),
  health: z.object({
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    latencyMs: z.number().nonnegative().optional(),
    status: z.enum(["pass", "warn", "fail"]).optional(),
    version: z.string().max(200).optional(),
    checks: z.array(check).max(50).optional(),
  }),
  /** Whether a resource follows the contract its profile expects. */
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
  /** Everything one token can see, with named fields only. */
  resources: z.object({
    /** The token it used, so a report about a replaced one is ignored. */
    credentialVersion: z.number().int().min(0),
    outcome: platformOutcome,
    message: text(2000).optional(),
    accounts,
    proven: z.array(platformArea).max(10),
    missing: z.array(platformArea).max(10),
    resources: z.array(platformResourceSchema).max(500),
    /** Areas listed in full, whose resources not listed are gone. */
    complete: z.array(platformArea).max(10),
  }),
  deployments: z.object({
    outcome: platformOutcome,
    message: text(2000).optional(),
    deployments: z.array(deploymentSchema).max(50).optional(),
    /** The deployment serving production, where the platform says. */
    live: name.optional(),
    domains: z.array(platformDomainSchema).max(50).optional(),
    /** Areas the credential was refused. */
    missing: z.array(platformArea).max(10).optional(),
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
};

/**
 * Reads the core answers from what the platform profile collects, for an
 * integration whose description lists them in its catalogue: each read's id,
 * and the profile operation it needs implemented.
 */
export const platformReads = {
  deployments: "deployments",
  build_log: "build-log",
} as const satisfies Record<string, (typeof platformOperations)[number]>;
export type PlatformRead = keyof typeof platformReads;
