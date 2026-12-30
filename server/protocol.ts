// The contract between the application and the worker, in both directions.
// Each call has one input schema, which the receiver parses, and one result
// type, which both sides compile against, so neither side can drift silently.
import { externalKinds } from "../shared/signals.ts";
import { harnessIds, perHarness } from "../shared/harnesses.ts";
import { z } from "zod";
import {
  agentArtifactSchema,
  artifactWriteSchema,
  systemArtifactSchema,
} from "../shared/artifacts.ts";
import { branchNameSchema, definitionSchema } from "./validation.ts";
import {
  definitionValidationSchema,
  executionContextSchema,
  freshReasonSchema,
  idSchema,
  previewStateSchema,
  startupTimingSchema,
  tokenUsageSchema,
} from "../shared/types.ts";
import {
  quotaReportSchema,
  quotaResetsReportSchema,
} from "../shared/quotas.ts";
import { proposalActions, proposalFormat } from "../shared/workspace.ts";
import {
  priorStatuses,
  reviewId,
  reviewLimits,
  severities,
} from "../shared/review.ts";
import type {
  Artifact,
  ArtifactVersion,
  Delivery,
  EnvironmentDefinition,
  Environment,
  Execution,
  FollowJob,
  Job,
  Message,
  Operation,
  Project,
  ProjectData,
  RepositoryCreation,
  RepositoryCreationState,
  Provider,
  ProviderQuota,
  Session,
} from "../shared/types.ts";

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
export type WorkerExit = z.infer<typeof workerExitSchema>;

/** What `retention` reports of a session, for the worker's file retention. */
export interface SessionRetention {
  /** The session or its project is archived now. */
  archived: boolean;
  executions: {
    id: string;
    kind: Execution["kind"];
    status: Execution["status"];
    /** When its record last changed; a finished execution's end or later. */
    changedAt: string;
  }[];
  conversations: { harness: Provider; id: string }[];
}
/** A call: its input schema and, as a type only, its result. */
export interface Call<I extends z.ZodType, O, P extends string = string> {
  path: P;
  input: I;
  /** Never set; carries the result type. */
  output?: O;
}
const call =
  <O>() =>
  <P extends string, I extends z.ZodType>(
    path: P,
    input: I,
  ): Call<I, O, P> => ({
    path,
    input,
  });
export type Input<C> =
  C extends Call<infer I, unknown, string> ? z.input<I> : never;
export type Parsed<C> =
  C extends Call<infer I, unknown, string> ? z.output<I> : never;
export type Output<C> = C extends Call<z.ZodType, infer O, string> ? O : never;

// Unknown fields are dropped rather than refused, so an older peer's extra
// field never fails a call; the types keep both sides in step.
const empty = z.object({});
const revision = z.string().regex(/^[a-f0-9]{40,64}$/);
const leased = { leaseToken: z.string().min(1).max(200) };
const harness = z.enum(harnessIds);
export const workspaceProposalSchema = z
  .object({
    format: z.literal(proposalFormat),
    action: z.enum(
      Object.keys(proposalActions) as [
        keyof typeof proposalActions,
        ...(keyof typeof proposalActions)[],
      ],
    ),
    input: z.record(z.string(), z.unknown()),
    reason: z.string().max(20_000).optional(),
  })
  .strict();
export const proposalApplySchema = z
  .object({ requestId: idSchema, expectedVersionId: idSchema })
  .strict();
const repositoryRefName = branchNameSchema
  .min(1)
  .max(200)
  .refine(
    (v) =>
      !v.includes("..") &&
      !v.includes("@{") &&
      !v.endsWith(".") &&
      !/[\u0000-\u0020\u007f]/.test(v) &&
      v
        .split("/")
        .every((p) => p && !p.startsWith(".") && !p.endsWith(".lock")),
    "Invalid repository ref",
  );
const repositoryRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default") }).strict(),
  z.object({ kind: z.literal("branch"), name: repositoryRefName }).strict(),
  z.object({ kind: z.literal("tag"), name: repositoryRefName }).strict(),
  z.object({ kind: z.literal("commit"), sha: revision }).strict(),
]);
export const repositoryPrepareSchema = z
  .object({
    requestId: idSchema,
    source: z
      .object({
        projectId: idSchema,
        sourceId: idSchema,
        ref: repositoryRefSchema,
      })
      .strict(),
  })
  .strict();
const codeSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("repository"), readId: idSchema }).strict(),
  z
    .object({
      kind: z.literal("session"),
      sessionId: idSchema,
      revision: revision.optional(),
    })
    .strict(),
]);
/** The most bytes one code read or diff page returns, and its default. */
export const codePageBytes = 8000;
export const codeQuerySchema = z
  .object({
    action: z.enum(["tree", "read", "search", "diff"]),
    path: z.string().max(1000).default(""),
    includeIgnored: z.boolean().default(false),
    cursor: z.string().max(3000).optional(),
    limit: z.number().int().min(1).max(200).default(200),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
    limitBytes: z
      .number()
      .int()
      .min(1)
      .max(codePageBytes)
      .default(codePageBytes),
    expectedVersion: z.string().max(200).optional(),
    query: z.string().max(256).default(""),
    caseSensitive: z.boolean().default(true),
    baseRevision: revision.optional(),
  })
  .strict()
  .refine(
    (q) => q.action !== "search" || (!!q.query && !/[\r\n\0]/.test(q.query)),
    "Search needs a nonempty single-line fixed string",
  );
export const codeToolSchema = codeQuerySchema.safeExtend({
  source: codeSourceSchema,
});
export type CodeQuery = z.infer<typeof codeQuerySchema>;
export type CodeResult = Record<string, unknown>;
export const repositoryReadOperationSchema = z
  .object({
    projectId: idSchema,
    sourceId: idSchema,
    remote: z
      .string()
      .regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/),
    ref: repositoryRefSchema,
    connectionKey: z.string().optional(),
  })
  .strict();
export interface RepositoryReadSnapshot {
  projectId: string;
  sourceId: string;
  remote: string;
  commitSha: string;
  rootTreeSha: string;
  fetchedAt: string;
}
export const repositoryReadSnapshotSchema = z
  .object({
    projectId: idSchema,
    sourceId: idSchema,
    remote: repositoryReadOperationSchema.shape.remote,
    commitSha: revision,
    rootTreeSha: revision,
    fetchedAt: z.string().datetime(),
  })
  .strict();
export const codePositionSchema = z
  .object({
    path: z.string().max(1000).optional(),
    line: z.number().int().nonnegative().optional(),
    offset: z.number().int().nonnegative().optional(),
  })
  .strict();
export const repositoryInspectSchema = z.object({
  query: codeQuerySchema,
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("session"), revision: revision.optional() }),
    z.object({
      kind: z.literal("repository"),
      remote: repositoryReadOperationSchema.shape.remote,
      commitSha: revision,
      rootTreeSha: revision,
      fetchedAt: z.string(),
      readId: idSchema,
    }),
  ]),
});

/** What the worker reports of a session's environment; nothing runtime-internal. */
const environmentReportSchema = z.object({
  status: z.enum(["new", "preparing", "ready", "sleeping", "failed"]),
  definition: definitionSchema.optional(),
  baseRevision: z.string().optional(),
  revision: z.string().optional(),
  services: z.array(
    z.object({
      port: z.number(),
      target: z.string().max(500),
      url: z
        .string()
        .regex(/^http:\/\/s-[a-z0-9-]+\.localhost:\d+$/)
        .optional(),
    }),
  ),
  error: z.string().max(5000).optional(),
  generation: z.number().optional(),
  previewRevision: z.string().optional(),
  preview: previewStateSchema.optional(),
  startup: startupTimingSchema.optional(),
});
export type EnvironmentReport = z.infer<typeof environmentReportSchema>;
/** The fields of a runtime state the application keeps. */
export function environmentReport(state: {
  status: Environment["status"];
  definition?: EnvironmentDefinition;
  baseRevision?: string;
  revision?: string;
  services?: Environment["services"];
  generation?: number;
  previewRevision?: string;
  preview?: Environment["preview"];
  startup?: Environment["startup"];
}): EnvironmentReport {
  return {
    status: state.status,
    definition: state.definition,
    baseRevision: state.baseRevision,
    revision: state.revision,
    services: state.services ?? [],
    generation: state.generation,
    previewRevision: state.previewRevision,
    preview: state.preview,
    startup: state.startup,
  };
}

/** A checkpoint the worker recorded, with the base it was taken on. */
const checkpointReportSchema = z.object({
  revision: z.string().max(100),
  label: z.string().max(200),
  baseRevision: revision.optional(),
  update: z
    .object({
      branch: branchNameSchema,
      from: revision,
      to: revision,
      commits: z.number().int().nonnegative(),
      kind: z.enum(["before", "after"]),
    })
    .optional(),
});
/** What following the default branch did at a safe point (server/follow-main.ts). */
export const followReportSchema = z.object({
  sourceId: z.string().min(1).max(200),
  branch: branchNameSchema,
  status: z.enum([
    "current",
    "behind",
    "conflicted",
    "deferred",
    "held",
    "failed",
    "unreachable",
    "rewritten",
  ]),
  seenRevision: revision.optional(),
  revision: revision.optional(),
  moved: z
    .object({
      from: revision,
      to: revision,
      commits: z.number().int().nonnegative(),
    })
    .optional(),
  /** The turn's agent was told about seenRevision. */
  reported: z.boolean().optional(),
  /** The base the agent last knew, when the application records none yet. */
  baseline: revision.optional(),
  /** The session's base when the turn's agent was told about seenRevision. */
  knownBase: revision.optional(),
  conflictPaths: z.array(z.string().max(1000)).max(1000).optional(),
  heldBy: z.enum(["delivery", "draft_pr"]).optional(),
  error: z.string().max(2000).optional(),
  at: z.string().max(100),
  /** The session adopted the project's definition. */
  definition: z
    .object({
      basis: z.string().regex(/^[a-f0-9]{64}$/),
      changed: z.array(z.string().max(100)).max(50),
      removedVolumes: z
        .array(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/))
        .max(16),
    })
    .optional(),
  checkpoints: z.array(checkpointReportSchema).max(10).optional(),
});
export type FollowReport = z.infer<typeof followReportSchema>;

const reviewSchema = z.object({
  passed: z.boolean(),
  findings: z.array(z.string().min(1).max(5000)).max(100),
  // Rated items the verdict was derived from, kept for the owner and later
  // rounds. Only a turn result saved before ratings lacks them (`settleVerdict`).
  items: z
    .array(
      z.object({
        id: z.string().regex(reviewId),
        severity: z.enum(severities),
        introduced: z.boolean(),
        text: z.string().min(1).max(reviewLimits.text),
        evidence: z.string().min(1).max(reviewLimits.evidence).optional(),
      }),
    )
    .max(reviewLimits.items)
    .optional(),
  prior: z
    .array(
      z.object({
        id: z.string().regex(reviewId),
        status: z.enum(priorStatuses),
        why: z.string().min(1).max(reviewLimits.evidence).optional(),
      }),
    )
    .max(reviewLimits.items)
    .optional(),
  notes: z.array(z.string().max(5000)).max(100).optional(),
  summary: z.string().min(1).max(12000).optional(),
  validation: z.array(z.string().max(5000)).max(30).optional(),
});
/** How a turn, review, repair or integration ended. */
const completionSchema = z.object({
  status: z.enum(["succeeded", "failed", "paused"]),
  output: z.string().max(200_000),
  actualModel: z.string().max(200).optional(),
  error: z.string().max(5000).optional(),
  retryAt: z.string().max(100).optional(),
  /** The provider-reported reset behind a limit pause, when it gave one. */
  resetAt: z.string().max(100).optional(),
  revision: revision.optional(),
  /** An editable turn's files verifiably differ from the session's base. */
  differs: z.boolean().optional(),
  review: reviewSchema.optional(),
  question: z.boolean().optional(),
  mainRevision: revision.optional(),
  conflictPaths: z.array(z.string().max(1000)).max(1000).optional(),
  reusedReviewId: idSchema.optional(),
  /** That review judged the same change on an older main (`reusableMainReview`). */
  reviewCarried: z.boolean().optional(),
  /** What a delivery's pre-merge tests found, when they gave a result. */
  tests: z
    .object({
      status: z.enum(["passed", "failed", "superseded"]),
      /** The command and the end of its output, when it failed. */
      failure: z.string().max(10_000).optional(),
    })
    .optional(),
  usage: tokenUsageSchema.optional(),
  context: executionContextSchema.optional(),
});
export type Completion = z.infer<typeof completionSchema>;

const validationRunSchema = z.object({
  status: z.enum([
    "passed",
    "failed",
    "timed_out",
    "killed",
    "skipped",
    "superseded",
  ]),
  code: z.number().int(),
  output: z.string().max(20_000),
  durationMs: z.number().nonnegative(),
  cached: z.boolean().optional(),
});
/** A definition the agent tried to save during its turn, and how its proof went. */
const attemptSchema = z.object({
  definition: definitionSchema,
  proof: z.object({
    passed: z.boolean(),
    superseded: z.boolean().optional(),
    step: z.enum(["setup", "start", "test", "testBeforeMerge"]).optional(),
    exitCode: z.number().int().optional(),
    error: z.string().max(20_000).optional(),
    validation: validationRunSchema.optional(),
  }),
  saved: definitionValidationSchema.optional(),
});
/**
 * What a turn has done so far, saved as it happens so that a worker restart,
 * a resume or a retry continues it instead of redoing or forgetting it.
 */
/** What a turn's context said about main (MainContext), kept for a recovered attempt. */
const pathList = z.array(z.string().max(1000)).max(1000);
const mainContextSchema = z
  .object({
    branch: branchNameSchema,
    revision: revision.optional(),
    since: revision.optional(),
    commits: z.number().int().min(0),
    adopted: z.number().int().min(0).optional(),
    described: z.number().int().min(0).optional(),
    untrustedCommitSubjects: z.array(z.string().max(300)).max(50).optional(),
    areas: z
      .array(
        z.object({
          path: z.string().max(1000),
          files: z.number().int().min(0),
        }),
      )
      .max(50)
      .optional(),
    status: z.enum([
      "updated",
      "current",
      "behind",
      "conflicted",
      "deferred",
      "held",
      "failed",
      "unreachable",
      "rewritten",
    ]),
    conflictPaths: pathList.optional(),
    heldBy: z.enum(["delivery", "draft_pr"]).optional(),
    error: z.string().max(4000).optional(),
    checkedAt: z.string().max(100).optional(),
    definition: z
      .object({
        adopted: z.boolean().optional(),
        changed: z.array(z.string().max(200)).max(100).optional(),
        removedVolumes: z.array(z.string().max(200)).max(100).optional(),
        projectChanged: z.array(z.string().max(200)).max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const needsOwnerReasonLimit = 1000;
const needsOwnerSchema = z.object({
  needed: z.boolean(),
  reason: z.string().max(needsOwnerReasonLimit).optional(),
});
export const turnStateSchema = z
  .object({
    /** A successful provider run; recovery never asks the model again. */
    provider: z
      .object({
        harness,
        revision,
        output: z.string().max(200_000),
        nativeId: z.string().max(200).optional(),
        actualModel: z.string().max(200).optional(),
        /** What this run said of the owner, apart from any run after it. */
        needsOwner: needsOwnerSchema.optional(),
      })
      .optional(),
    /** The native conversation, saved as soon as the harness reports it. */
    native: z.object({ harness, id: z.string().min(1).max(200) }).optional(),
    /** A resumed conversation that failed without a response; never resume it again. */
    abandoned: z.object({ harness, id: z.string().min(1).max(200) }).optional(),
    /** The messages and artifacts the agent was given, for later context deltas. */
    context: z
      .object({
        messageIds: z.array(z.string().max(200)).max(1000),
        artifactIds: z.array(z.string().max(200)).max(1000),
      })
      .optional(),
    /** Why this turn began a new conversation; a retry keeps the reason. */
    freshStart: z
      .object({
        reason: freshReasonSchema,
        revision: z.string().max(200).optional(),
      })
      .optional(),
    /**
     * The turn's safe point (following main) finished: a recovered attempt
     * never starts a fresh update, since model work may have begun.
     */
    followed: z.boolean().optional(),
    /** What that safe point told the agent (context.main), restored on recovery. */
    main: mainContextSchema.optional(),
    fixRounds: z.number().int().min(0).max(10).optional(),
    commitMessage: z.string().min(1).max(120).optional(),
    summary: z.string().min(1).max(20_000).optional(),
    /**
     * Whether the latest agent run says it needs the owner (operation
     * needs_owner). Null clears it: every run starts without one.
     */
    needsOwner: needsOwnerSchema.nullable().optional(),
    /**
     * Whether an active Orchestrate turn asked to archive its session once it
     * finishes cleanly (sessions { action: "archive_self" }).
     */
    archiveSelf: z.boolean().optional(),
    attempts: z.array(attemptSchema).max(30).optional(),
    /**
     * Following main moved the code at the start of this turn: saved before
     * the merge or rebase starts, so a resumed attempt knows a pending merge
     * is its own and resolve_conflicts may finish it.
     */
    update: z
      .object({
        kind: z.enum(["merge", "rebase"]),
        mainRevision: revision,
        branch: branchNameSchema,
        before: revision,
        oldBase: revision,
        status: z.enum(["merging", "conflicted", "done", "failed"]),
        conflicts: z.array(z.string().max(1000)).max(1000).optional(),
      })
      .optional(),
    /** The finished result, replayed if its report to the application was lost. */
    result: completionSchema.optional(),
  })
  .strict();
export type TurnState = z.infer<typeof turnStateSchema>;

/** A session's delivery as the worker publishes or observes it. */
export interface DeliveryTarget {
  delivery: Delivery;
  session: Session;
  project: Project;
  environment: Environment;
  /** GitHub login of the connected owner, when known. */
  ownerLogin?: string;
  /** The single commit a main merge lands as. */
  commit?: { subject: string; body: string };
}
/** A long environment operation the owner requested, claimed like a turn. */
export interface OperationJob {
  operation: Operation;
  session: Session;
  project: Project;
  environment: Environment;
  /** Whether this wake follows the default branch (server/follow-machine.ts). */
  follow?: FollowJob;
}
export type Work =
  | { kind: "turn"; job: Job }
  | { kind: "repository"; job: RepositoryCreation }
  | { kind: "operation"; job: OperationJob };

export const newRepositorySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(
      /^[A-Za-z0-9_.-]+$/,
      "Use letters, numbers, dots, hyphens or underscores for the repository name",
    )
    .refine((name) => ![".", ".."].includes(name), "Choose a repository name"),
  description: z.string().trim().max(350).default(""),
  private: z.boolean().default(true),
});
const createdRepositorySchema = z.object({
  id: idSchema,
  name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  remote: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/),
});
export const repositoryRetrySchema = z.object({
  repository: newRepositorySchema.optional(),
  useExisting: z.boolean().optional(),
});

const squashSchema = z.object({
  revision,
  mainRevision: revision,
  reviewedRevision: revision,
  date: z.string().max(100),
  message: z.string().max(25_000),
});
const checksSchema = z
  .array(
    z.object({
      name: z.string().max(500),
      status: z.string().max(100),
      conclusion: z.string().max(100).optional(),
    }),
  )
  .max(500);
/** A CI reading as the worker reports it: bounded like server/ci.ts keeps it. */
const ciText = (max: number) => z.string().max(max);
export const ciReportSchema = z
  .object({
    revision,
    status: z.enum([
      "pending",
      "passed",
      "failed",
      "timed_out",
      "none",
      "incomplete",
    ]),
    startedAt: z.string().max(100),
    checkedAt: z.string().max(100).optional(),
    completedAt: z.string().max(100).optional(),
    runs: z
      .array(
        z.object({
          name: ciText(500),
          url: ciText(2000),
          status: ciText(100),
          conclusion: ciText(100).optional(),
        }),
      )
      .max(20),
    failures: z
      .array(
        z.object({
          workflow: ciText(500),
          job: ciText(500),
          jobId: z.number().int().nonnegative().optional(),
          steps: z.array(ciText(500)).max(20),
          url: ciText(2000),
          annotations: z.array(ciText(1000)).max(20),
          log: ciText(25_000).optional(),
        }),
      )
      .max(10),
    error: ciText(2000).optional(),
    truncated: z.boolean().optional(),
    workflows: z.enum(["none", "present"]).optional(),
  })
  .strict();
export const savedDataSchema = z.object({
  snapshot: z.string().regex(/^[a-z0-9]{1,40}$/),
  volumes: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,30}$/)).max(16),
  savedAt: z.string().max(100),
  savedFrom: idSchema,
});

/** A subscription sign-in as the worker last saw it (server/logins.ts). */
const loginState = z.object({
  harness,
  status: z.enum([
    "starting",
    "awaiting_user",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  url: z.string().url().max(2000).optional(),
  userCode: z.string().max(100).optional(),
  needsCode: z.boolean().optional(),
  message: z.string().max(1000).optional(),
  at: z.string().max(100),
  // Increases with each change, so the application keeps the newest.
  version: z.number().int().nonnegative().optional(),
});

const catalogueTool = z
  .object({
    operation: z.literal("connection_catalogue"),
    resourceId: idSchema.optional(),
  })
  .strict();
const readTool = z
  .object({
    operation: z.literal("connection_read"),
    input: z.union([
      z
        .object({
          resourceId: idSchema,
          operation: z.string().min(1).max(64),
          input: z.record(z.string(), z.unknown()).optional(),
        })
        .strict(),
      z.object({ readId: idSchema }).strict(),
    ]),
  })
  .strict();
const projectReadTool = z.discriminatedUnion("operation", [
  catalogueTool,
  readTool,
]);
export type ProjectReadTool = z.infer<typeof projectReadTool>;

/** Raw binary bytes for one artifact version in the leased execution's session. */
export const artifactContentCall = {
  path: "/executions/:id/artifact-content" as const,
  input: z.object({ ...leased, id: idSchema }),
};

/** Worker → application, under /api/worker. Each `:id` comes from the call. */
export const appCalls = {
  claim: call<Work | null>()("/claim", empty),
  titles: call<{ sessionId: string; prompt: string }[]>()("/titles", empty),
  title: call<{ ok: boolean }>()(
    "/sessions/:id/title",
    z.object({
      title: z.string().trim().min(1).max(100).optional(),
      usage: tokenUsageSchema.optional(),
    }),
  ),
  status: call<{ ok: boolean }>()(
    "/status",
    z.object({
      id: z.string().max(100),
      // A draining worker finishes running turns and starts nothing new
      // before the launcher replaces it with changed code.
      status: z.enum(["ready", "draining", "stopping"]),
      error: z.string().max(2000).optional(),
      runtime: workerRuntimeSchema.optional(),
      lastExit: workerExitSchema.optional(),
      // Engine storage figures the worker measures for diagnostics.
      storage: z
        .unknown()
        .refine((v) => JSON.stringify(v ?? null).length <= 20_000)
        .optional(),
      // Session containers' CPU and memory, and the host's.
      resources: z
        .unknown()
        .refine((v) => JSON.stringify(v ?? null).length <= 100_000)
        .optional(),
      // Whether each subscription has a login of the right format.
      // A worker from before a harness was added reports it as unknown.
      subscriptions: z
        .object(perHarness(() => z.boolean().optional()))
        .optional(),
      // The worker's last check of the agent image's harness releases.
      agentImage: z
        .object({
          versions: z.record(z.string(), z.string().max(100)).optional(),
          checkedAt: z.string().max(100),
          updatedAt: z.string().max(100).optional(),
          error: z.string().max(2000).optional(),
        })
        .optional(),
      // Subscription sign-ins the worker is running (server/logins.ts).
      activeLogins: z.array(harness).optional(),
      // Each subscription's latest sign-in, prompt included: the application
      // keeps it in memory only, never with the stored report.
      // A malformed entry is dropped rather than refusing the whole report,
      // which also keeps the worker's liveness and maintenance current.
      logins: z
        .preprocess(
          (v) =>
            Array.isArray(v)
              ? v.filter((x) => loginState.safeParse(x).success).slice(0, 2)
              : v,
          z.array(loginState).max(2),
        )
        .optional(),
      // The report's place among this worker process's reports, and the
      // newest sign-in version it had issued when sampled.
      loginSnapshot: z
        .object({
          sequence: z.number().int().nonnegative(),
          version: z.number().int().nonnegative(),
        })
        .optional(),
    }),
  ),
  /** A subscription sign-in's progress; its prompt is never stored. */
  logins: call<{ ok: boolean }>()("/logins", loginState),
  heartbeat: call<{ interrupt: boolean }>()(
    "/executions/:id/heartbeat",
    z.object({
      ...leased,
      progress: z.string().max(2000).optional(),
      reply: z.string().max(200_000).optional(),
      activity: z
        .array(
          z.object({
            kind: z.enum([
              "thinking",
              "message",
              "tool",
              "output",
              "error",
              "event",
            ]),
            title: z.string().max(500),
            detail: z.string().max(50_000).optional(),
          }),
        )
        .max(50)
        .optional(),
    }),
  ),
  complete: call<{ ok: boolean }>()(
    "/executions/:id/complete",
    completionSchema.extend(leased),
  ),
  /** Merges into the turn's saved state; refused once the lease is lost. */
  turn: call<{ ok: boolean }>()(
    "/executions/:id/turn",
    z.object({ ...leased, turn: turnStateSchema }),
  ),
  context: call<{
    diagnostics: unknown;
    session: Session;
    environment: Environment;
    project: Project;
    delivery?: Delivery;
    workspace?: unknown;
    /** Project sessions: the parent and open sub-sessions. */
    tree?: { parent?: unknown; subSessions?: unknown };
  }>()("/executions/:id/context", z.object(leased)),
  projectRead: call<unknown>()(
    "/executions/:id/project-read",
    z.object({ ...leased, tool: projectReadTool }).strict(),
  ),
  workspace: call<unknown>()(
    "/executions/:id/workspace",
    z.object({
      ...leased,
      action: z.string().min(1).max(100),
      input: z.unknown().optional(),
    }),
  ),
  sessions: call<{ result: Record<string, unknown>; title?: string }>()(
    "/executions/:id/sessions",
    z.object({
      ...leased,
      action: z.string().min(1).max(100),
      input: z.unknown().optional(),
    }),
  ),
  operationsUrl: call<{ ok: boolean }>()(
    "/executions/:id/operations-url",
    z.object({ ...leased, url: z.string().min(1).max(500) }),
  ),
  messages: call<{
    items: {
      id: string;
      role: Message["role"];
      createdAt: string;
      content: string;
      contentLength: number;
    }[];
    total: number;
    nextOffset?: number;
  }>()(
    "/executions/:id/messages",
    z.object({
      ...leased,
      offset: z.number().int().min(0),
      limit: z.number().int().min(1).max(50),
    }),
  ),
  artifacts: call<
    | { items: ArtifactVersion[]; nextOffset?: number }
    | (Omit<Artifact, "stream"> & {
        binary: boolean;
        contentLength: number;
        nextOffset?: number;
      })
  >()(
    "/executions/:id/artifacts",
    z.object({ ...leased, artifact: agentArtifactSchema }),
  ),
  evidence: call<{
    ok: boolean;
    artifact?: {
      artifactId: string;
      id: string;
      version: number;
      name: string;
    };
  }>()(
    "/executions/:id/evidence",
    z.object({
      ...leased,
      checkpoint: checkpointReportSchema.optional(),
      /** Following main at the start of the turn. */
      follow: followReportSchema.optional(),
      /**
       * The turn's finished safe point (what it told the agent), saved in the
       * transaction that applies `follow`, so the baseline never moves
       * without the notice that described it.
       */
      turn: turnStateSchema
        .pick({ followed: true, main: true, update: true })
        .optional(),
      artifact: artifactWriteSchema.optional(),
      systemArtifact: systemArtifactSchema.optional(),
      environment: environmentReportSchema.optional(),
      integration: z
        .object({
          mainRevision: revision,
          conflictPaths: z.array(z.string().max(1000)).max(1000),
          baseBranch: branchNameSchema.optional(),
        })
        .optional(),
      /** The default branch the session's checkout was cloned from. */
      defaultBranch: branchNameSchema.optional(),
    }),
  ),
  projectDefinition: call<
    | EnvironmentDefinition
    | { savedToProject: false; proposal: { id: string; artifactId: string } }
  >()(
    "/executions/:id/project-definition",
    z.object({
      ...leased,
      definition: definitionSchema,
      revision: z
        .string()
        .regex(/^[0-9a-f]{7,64}$/)
        .optional(),
      validation: definitionValidationSchema
        .refine((v) => v.status === "passed" || v.status === "flagged")
        .optional(),
    }),
  ),
  operationHeartbeat: call<{ ok: boolean }>()(
    "/operations/:id/heartbeat",
    z.object(leased),
  ),
  operationComplete: call<{ ok: boolean }>()(
    "/operations/:id/complete",
    z.object({
      ...leased,
      status: z.enum(["succeeded", "failed"]),
      environment: environmentReportSchema.optional(),
      /** Following main when the operation woke the environment. */
      follow: followReportSchema.optional(),
      result: z.unknown().optional(),
      error: z.string().max(5000).optional(),
    }),
  ),
  projectData: call<ProjectData | undefined>()(
    "/projects/:id/data",
    savedDataSchema,
  ),
  /** Access to one of the project's sources, for reading or writing it. */
  sourceAccess: call<{ token?: string; expiresAt?: string }>()(
    "/projects/:id/sources/access",
    z.object({ sourceId: idSchema, access: z.enum(["read", "write"]) }),
  ),
  repositoryCredentials: call<{ token: string }>()(
    "/repository-creations/:id/credentials",
    z.object(leased),
  ),
  repositoryHeartbeat: call<{ ok: boolean }>()(
    "/repository-creations/:id/heartbeat",
    z.object(leased),
  ),
  repositoryProgress: call<RepositoryCreationState>()(
    "/repository-creations/:id/progress",
    z.object({
      ...leased,
      step: z.enum(["pending", "creating", "initializing"]),
      repository: createdRepositorySchema.optional(),
    }),
  ),
  repositoryComplete: call<{ ok: boolean }>()(
    "/repository-creations/:id/complete",
    z.object({
      ...leased,
      status: z.enum(["succeeded", "failed"]),
      error: z.string().max(5000).optional(),
    }),
  ),
  harnesses: call<{ ok: boolean }>()(
    "/harnesses",
    z.array(
      z.object({
        harness,
        version: z.string().max(200),
        checkedAt: z.string().max(100),
        models: z.array(
          z.object({
            id: z.string().max(200),
            name: z.string().max(200),
            efforts: z.array(z.enum(["low", "medium", "high", "xhigh", "max"])),
            description: z.string().max(2000).optional(),
          }),
        ),
      }),
    ),
  ),
  quotas: call<ProviderQuota>()("/quotas", quotaReportSchema),
  /** Apart from the quotas, which never wait for it. */
  quotaResets: call<{ ok: true }>()("/quota-resets", quotaResetsReportSchema),
  session: call<{
    session: Session;
    environment: Environment;
    project: Project;
  }>()("/session/:id", empty),
  /**
   * What the worker may release of a session's files (server/retention.ts):
   * the named executions it found on disk, and the native conversations a
   * later turn may still resume.
   */
  retention: call<SessionRetention>()(
    "/sessions/:id/retention",
    z.object({ executions: z.array(idSchema).max(20_000) }),
  ),
  environments: call<
    {
      environment: Environment;
      session: Session;
      project: {
        archived: boolean;
        allowContainerEngine: boolean;
        lastInteractionAt: string;
      };
    }[]
  >()("/environments", empty),
  /**
   * Images that unarchived sessions and projects name, including projects
   * without sessions, and every engine preload list, archived ones too:
   * preparing a restored session does not pull those.
   */
  imagesInUse: call<string[]>()("/images-in-use", empty),
  preview: call<{ updated: boolean }>()(
    "/environments/:id/preview",
    z.object({
      generation: z.number().int(),
      preview: previewStateSchema,
      startup: startupTimingSchema.optional(),
    }),
  ),
  /**
   * Whether a preview may stop now: nobody uses it and the session has no work
   * running. If so, it is recorded as stopped at once, so later visitors ask
   * for a start. A delivery's pre-merge step names itself as `work`: it is
   * the one running and asks before its tests.
   */
  previewStop: call<{ stop: boolean }>()(
    "/environments/:id/preview-stop",
    z.object({
      generation: z.number().int(),
      attempt: z.string().max(100),
      work: z
        .object({ id: z.string().max(100), leaseToken: z.string().max(200) })
        .optional(),
    }),
  ),
  sleep: call<{ ok: boolean }>()(
    "/environments/:id/sleep",
    z.object({ generation: z.number().int().optional() }),
  ),
  deliveries: call<DeliveryTarget[]>()("/deliveries", empty),
  deliveryFeedback: call<unknown>()(
    "/deliveries/:id/feedback",
    z.object({
      content: z.string().max(30_000),
      at: z.string().max(100).optional(),
      checks: checksSchema.optional(),
    }),
  ),
  deliveryClaim: call<DeliveryTarget & { leaseToken: string }>()(
    "/deliveries/:id/claim",
    empty,
  ),
  deliveryHeartbeat: call<{ ok: boolean }>()(
    "/deliveries/:id/heartbeat",
    z.object(leased),
  ),
  /** Records the single commit a main merge will push, before pushing it. */
  deliverySquash: call<{ ok: boolean }>()(
    "/deliveries/:id/squash",
    z.object({ ...leased, squash: squashSchema }),
  ),
  /** A reading of GitHub Actions on the commit a main merge pushed. */
  /**
   * A fact from outside the application (shared/signals.ts externalKinds),
   * raised once per dedupeKey however often it is reported.
   */
  signal: call<{ ok: boolean; duplicate: boolean }>()(
    "/signals",
    z.object({
      signal: z
        .object({
          kind: z.enum(externalKinds),
          dedupeKey: z.string().min(1).max(300),
        })
        .passthrough(),
    }),
  ),
  deliveryCi: call<{ ok: boolean }>()(
    "/deliveries/:id/ci",
    z.object({ report: ciReportSchema }),
  ),
  deliveryUpdate: call<Delivery>()(
    "/deliveries/:id",
    z.object({
      leaseToken: z.string().max(200).optional(),
      status: z
        .enum([
          "integrating",
          "draft",
          "checks",
          "blocked",
          "owner_review",
          "merged",
          "closed",
        ])
        .optional(),
      revision: z.string().max(100).optional(),
      mainRevision: revision.optional(),
      commitUrl: z.string().url().optional(),
      prUrl: z.string().url().optional(),
      prNumber: z.number().optional(),
      checks: checksSchema.optional(),
      error: z.string().max(5000).optional(),
      descriptionUpdateRequested: z.literal(false).optional(),
      descriptionError: z.string().max(5000).optional(),
    }),
  ),
};
export type AppCalls = typeof appCalls;

/** A session file as the editor reads and writes it. */
export interface SessionFile {
  path: string;
  content: string;
  version: string;
}
/** Application → worker, as POST /rpc with the session's current records. */
export const workerCalls = {
  repositoryInspect: call<CodeResult>()(
    "repository-inspect",
    repositoryInspectSchema,
  ),
  configure: call<EnvironmentReport>()(
    "configure",
    z.object({ definition: definitionSchema }),
  ),
  /** With the report of an unfinished update it recovered first, if any. */
  prepareManual: call<EnvironmentReport & { follow?: FollowReport }>()(
    "prepare-manual",
    empty,
  ),
  files: call<string[]>()(
    "files",
    z.object({ includeIgnored: z.boolean().optional() }),
  ),
  refresh: call<EnvironmentReport>()(
    "refresh",
    z.object({ force: z.boolean().optional() }),
  ),
  read: call<SessionFile>()(
    "read",
    z.object({ path: z.string().min(1).max(1000) }),
  ),
  write: call<SessionFile>()(
    "write",
    z.object({
      path: z.string().min(1).max(1000),
      content: z.string().max(1_000_000),
      version: z.string().max(100),
    }),
  ),
  /** The session's own work or, without any, the merge it `delivered`. */
  diff: call<{ content: string; revision?: string; merged?: string }>()(
    "diff",
    z.object({
      delivered: z.object({ from: revision, to: revision }).optional(),
    }),
  ),
  logs: call<{ name: string; content: string }[]>()("logs", empty),
  checkpoint: call<{
    revision: string;
    label: string;
    baseRevision?: string;
  }>()("checkpoint", z.object({ label: z.string().min(1).max(200) })),
  restore: call<EnvironmentReport>()(
    "restore",
    z.object({ revision, baseRevision: revision.optional() }),
  ),
  command: call<{ code: number; output: string }>()(
    "command",
    z.object({ script: z.string().min(1).max(20_000) }),
  ),
  interrupt: call<{ ok: boolean }>()("interrupt", empty),
  terminalClose: call<{ ok: boolean }>()("terminal-close", empty),
  sleep: call<EnvironmentReport | Record<string, never>>()("sleep", empty),
  /** Answers soon; `waiting` when tests or preparation have to finish first. */
  startPreview: call<{ waiting: boolean }>()(
    "start-preview",
    z.object({ retry: z.boolean().optional() }),
  ),
};
export type WorkerCalls = typeof workerCalls;
export type WorkerCallName = keyof WorkerCalls;
/** The body of an /rpc request: the call and the session's current records. */
export const rpcSchema = z.object({
  operation: z.enum(
    Object.values(workerCalls).map((c) => c.path) as [string, ...string[]],
  ),
  session: z.custom<Session>(
    (v) => !!v && idSchema.safeParse((v as Session).id).success,
  ),
  environment: z.custom<Environment>((v) => !!v && typeof v === "object"),
  project: z.custom<Project>((v) => !!v && typeof v === "object"),
  input: z.unknown().optional(),
});

/** Long operations the owner requests; the worker claims and runs them. */
export const operationInputs = {
  "repository-read": repositoryReadOperationSchema,
  prepare: empty,
  prove: z.object({ definition: definitionSchema }),
  refresh: z.object({ force: z.boolean().optional() }),
  "reset-data": empty,
  "save-data": empty,
} satisfies Record<Operation["kind"], z.ZodType>;

/** The agent's session tools: one request shape per operation. */
export const toolSchema = z.discriminatedUnion("operation", [
  catalogueTool,
  readTool,
  z.object({ operation: z.literal("diagnostics") }),
  z.object({ operation: z.literal("logs") }),
  z.object({ operation: z.literal("diff") }),
  z.object({ operation: z.literal("wait_preview") }),
  z.object({ operation: z.literal("validate") }),
  z.object({ operation: z.literal("artifact"), artifact: agentArtifactSchema }),
  z.object({
    operation: z.literal("command"),
    command: z.string().min(1).max(20_000),
  }),
  z.object({
    operation: z.literal("commit_message"),
    message: z.string().trim().min(1).max(120),
  }),
  z.object({
    operation: z.literal("summary"),
    content: z.string().trim().min(1).max(20_000),
  }),
  z.object({
    operation: z.literal("needs_owner"),
    needed: z.boolean(),
    reason: z.string().trim().max(needsOwnerReasonLimit).optional(),
  }),
  z.object({
    operation: z.literal("messages"),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(50).default(50),
  }),
  z.object({
    operation: z.literal("environment"),
    definition: definitionSchema.optional(),
    // Saves a definition whose test command still fails, for a later turn to fix.
    flag: z.object({ reason: z.string().trim().min(1).max(1000) }).optional(),
  }),
  z.object({
    operation: z.literal("resolve_conflicts"),
    paths: z.array(z.string().min(1).max(1000)).min(1).max(1000),
  }),
  z.object({
    operation: z.literal("operations_url"),
    url: z.string().min(1).max(500),
  }),
  z.object({
    operation: z.literal("workspace"),
    action: z.string().min(1).max(100),
    input: z.unknown().optional(),
  }),
  z.object({
    operation: z.literal("sessions"),
    action: z.string().min(1).max(100),
    input: z.unknown().optional(),
  }),
]);
export type ToolRequest = z.infer<typeof toolSchema>;
