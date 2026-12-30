import { z } from "zod";
import type { Entity } from "../contract/records.ts";
import type { ConnectionTables } from "../contract/connections.ts";
import type { Signal, TriggerKind, UntrustedPart } from "./signals.ts";
import { harnessIds, type HarnessId } from "./harnesses.ts";
export type Provider = HarnessId;
export type TurnMode = "plan" | "build" | "orchestrate";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const idSchema = z.string().regex(/^[a-zA-Z0-9-]{1,100}$/);
export const modelSchema = z.object({
  harness: z.enum(harnessIds),
  model: z.string().trim().max(200),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
});
export type Model = z.infer<typeof modelSchema>;
interface Service {
  name: string;
  image: string;
  port: number;
  user?: string;
  environment: Record<string, string>;
  volume?: string;
  mount?: string;
  health?: string[];
}
export interface EnvironmentDefinition {
  version: number;
  image: string;
  build?: { dockerfile: string; context: string };
  setup: string;
  start: string;
  test: string;
  testOnTurn?: boolean;
  /**
   * Runs once per delivery, as `test` does, after its review passed (or was
   * reused or skipped) and before anything is published.
   */
  testBeforeMerge?: string;
  /** Rebuild command for previews without a source watcher; restart afterwards. */
  refresh?: string;
  /** Watching development servers can skip the initial refresh; defaults to true. */
  refreshOnPrepare?: boolean;
  /**
   * Keeps the preview running as long as the environment, for applications
   * that are slow to start. Without it, the preview starts when needed.
   */
  previewAlwaysOn?: boolean;
  /** Reuse ignored dependency directories when these setup inputs and image match. */
  setupCache?: { inputs: string[]; directories: string[] };
  ports: number[];
  services: Service[];
  variables: Record<string, string>;
  idleMinutes: number;
  /** Persistent session data volumes mounted in the runtime container. */
  volumes?: { name: string; mount: string }[];
  /**
   * Tool caches shared by the project's sessions, each mounted at
   * /var/cache/workbench/<name>; point the tool there with a variable.
   */
  caches?: string[];
  /** Runs once after setup whenever the session's data starts empty. */
  seed?: string;
  /**
   * A session-private container engine (owner-gated). The runtime reaches it
   * through DOCKER_HOST; preloaded images are copied from the host engine.
   */
  engine?: boolean | { preload?: string[] };
}
/**
 * A definition's proof: setup and start in the session, then its test command
 * exactly as post-turn validation runs it, then its pre-merge tests as a
 * delivery runs them.
 */
export const definitionValidationSchema = z.object({
  /** Proof succeeded locally, but promoting this default needs owner Apply. */
  proposal: z.object({ id: idSchema, artifactId: idSchema }).optional(),
  /** The owner's proof this record belongs to. */
  id: z.string().max(100).optional(),
  status: z.enum(["running", "passed", "failed", "flagged"]),
  /** The step that failed. */
  step: z.enum(["setup", "start", "test", "testBeforeMerge"]).optional(),
  exitCode: z.number().int().optional(),
  /** The end of the failing step's output. */
  output: z.string().max(5000).optional(),
  /** Why a definition whose test fails was saved anyway. */
  reason: z.string().max(1000).optional(),
  by: z.enum(["agent", "owner"]).optional(),
  revision: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  at: z.string().max(100),
});
export type DefinitionValidation = z.infer<typeof definitionValidationSchema>;
interface ProjectTuning {
  by: "agent" | "owner";
  at: string;
  /** The session whose environment proved the definition, and its revision. */
  sessionId?: string;
  revision?: string;
  /**
   * Passed, or flagged: saved although its test command failed, to be fixed by
   * a later turn. Absent when nothing proved it (edited in project settings).
   */
  validation?: DefinitionValidation;
}
/** A project's saved default data, copied into each new session's volumes. */
export interface ProjectData {
  /** Replace the default with a session's data when it merges to main. */
  promoteOnMerge?: boolean;
  snapshot?: string;
  volumes?: string[];
  savedAt?: string;
  savedFrom?: string;
}
/**
 * Where a project's files come from, by profile. A Git source is a GitHub
 * repository, cloned and pushed directly; the UI calls it a repository.
 */
export interface ProjectSource {
  id: string;
  name: string;
  profile: "git_source";
  remote: string;
  /**
   * The remote's default branch, which main merges integrate and push to.
   * Learned when a merge resolves it; absent until then ("main" is shown).
   */
  defaultBranch?: string;
}
export interface Project extends Entity {
  ownerId: string;
  name: string;
  /**
   * The owner's built-in Workspace project: repo-free sessions whose agent can
   * read and act on every other project through the shared action layer.
   */
  scope?: "workspace";
  instructions: string;
  documents: { id: string; name: string; content: string; version: number }[];
  /** Where the project's code comes from; a session works on one of them. */
  sources: ProjectSource[];
  /** Owner-requested GitHub provisioning, independent of development sessions. */
  repositoryCreation?: RepositoryCreationState;
  definition: EnvironmentDefinition;
  /**
   * Who last settled the definition. Absent while it is the default, so a
   * project's first Build turn tunes it.
   */
  tuned?: ProjectTuning;
  lastInteractionAt: string;
  archivedAt?: string;
  /** When it last came back from the archive; its agents' /tmp starts empty. */
  restoredAt?: string;
  /** Owner-only: sessions may run a privileged, session-private engine. */
  allowContainerEngine?: boolean;
  /** Owner-only: Merge to main runs the independent review (absent = true). */
  reviewBeforeMerge?: boolean;
  /**
   * Owner-only: all of a session's work is meant to reach main, so a
   * successful Build turn the owner typed requests Merge to main for its
   * session, as the button does (`Domain.mergeAutomatically`).
   */
  autoMerge?: boolean;
  /** Archive eligible sessions after a direct or pull request merge (default true). */
  archiveOnMerge?: boolean;
  data?: ProjectData;
}
/** How far sub-sessions go: levels below a top-level session, and open ones per session. */
export const subSessionLimits = { depth: 3, open: 10 } as const;
export type SessionStatus =
  "idle" | "queued" | "working" | "question" | "blocked" | "review" | "paused";
export interface Session extends Entity {
  ownerId: string;
  projectId: string;
  sourceId?: string;
  title: string;
  /** The worker is still to name the session after its opening request. */
  titlePending?: boolean;
  status: SessionStatus;
  model: Model;
  /** Independent review model for project sessions. Absent on Workspace, and
   * until the first review picks one while balancing (`balanceProviders`). */
  reviewModel?: Model;
  readOnly: boolean;
  writer: "agent" | "owner" | "handoff" | "delivery" | null;
  lastInteractionAt: string;
  activeExecutionId?: string;
  handoffExecutionId?: string;
  panelRevision: number;
  contextDocumentIds: string[];
  archivedAt?: string;
  /** When it last came back from the archive; its agents' /tmp starts empty. */
  restoredAt?: string;
  /** Who started this session, when not the owner. */
  origin?: Origin;
  /**
   * The session this one is a sub-session of: same owner and project, at most
   * `subSessionLimits.depth` levels below a top-level session.
   */
  parentId?: string;
  /**
   * The session stopped or was archived: outcomes of work it asked for
   * before this are no longer reported to it (Workspace follow-ups).
   */
  followUpsCancelledAt?: string;
  /**
   * Sub-sessions this session's turn awaits: once all have stopped, it
   * continues in one turn with their outcomes.
   */
  awaiting?: SubSessionAwait;
  /**
   * The session's parent awaits its latest turn, and the parent's
   * continuation tells the owner how it went, so its end alerts nobody
   * unless it asks the owner something or paused.
   */
  toParent?: boolean;
  /**
   * The execution of the session's latest turn, queued or claimed, when it
   * answers a message the owner typed or continues that job after its await
   * (`Message.ownerJob`): they hear when it finishes, even while an await an
   * earlier turn set (`awaiting.executionId`) still stands. Any other turn
   * that simply finished alerts nobody.
   */
  typedTurn?: string;
  /** Stop or manual control paused it, on purpose, so that alerts nobody. */
  stopped?: boolean;
  /** The run a provider limit ended when it paused the session. */
  limitedRun?: string;
  /**
   * That pause was left to the provider's one notice (`LimitNotice`), as the
   * session resumes by itself; or it no longer does, such as under a read-only
   * lock set since, which alerts the owner on its own.
   */
  limited?: "resumes" | "held";
  /**
   * The session's latest turn, queued or claimed, reports other sessions'
   * outcomes back to it. Those outcomes already alerted the owner, so its end
   * alerts nobody.
   */
  reportTurn?: boolean;
  /** Tokens spent naming the session. */
  titleUsage?: TokenUsage;
  /** Dedicated orchestration session: /repo is read-only, no runtime starts, and code changes go through sub-sessions. */
  orchestrate?: true;
}
/** What the session list shows and alerts need of a session's open delivery. */
export interface DeliverySignal {
  mode?: Delivery["mode"];
  status: Delivery["status"];
  /** Review findings still open. */
  findings: number;
  /** What is open is its failed pre-merge tests. */
  testsFailed?: boolean;
  /** The session's latest turn was one of this delivery's steps. */
  ownsLastTurn: boolean;
  /** It stopped because the owner's work changed files after its review. */
  changedByOwner: boolean;
  /** The parent's continuation tells the owner its outcome (`Delivery`). */
  toParent?: boolean;
}
/** A session as the workbench state lists it. */
export type ListedSession = Session & { delivery?: DeliverySignal };
/** A recent delivery that merged, so browser tabs can tell the owner. */
export interface RecentMerge {
  sessionId: string;
  title: string;
  mergedAt: string;
  parentId?: string;
}
/** How far an automation's runs may go: each level allows the ones before it. */
export const grants = [
  "read",
  "build",
  "review_fix",
  "draft_pr",
  "merge_main",
] as const;
export type Grant = (typeof grants)[number];
/**
 * Who started a piece of work, when not the owner directly. Trusted: set by
 * the workbench, inherited by repairs and system messages from their parent
 * execution or delivery, never inferred from model text. Absent = the owner.
 */
export type Origin =
  /** A Workspace session's agent started or sent it. */
  | {
      kind: "workspace";
      sessionId: string;
      executionId?: string;
      /** Report the turn's outcome back to the Workspace session. */
      reportBack?: { requestedAt: string; reportedAt?: string };
    }
  /** A report-back turn in a Workspace session, retelling other sessions' outcomes. */
  | { kind: "report"; workspaceSessionId: string }
  /** An automation's run; `grant` is what the automation allowed when it started. */
  | {
      kind: "automation";
      automationId: string;
      runId: string;
      grant: Grant;
      depth: number;
      /**
       * Delegated by a Workspace session working for the run: it keeps the
       * run's authority, and may report back to that session.
       */
      via?: WorkspaceVia;
    };
/** The Workspace session (and turn) that started or sent a piece of work. */
export type WorkspaceVia = {
  sessionId: string;
  executionId?: string;
  /** Report the turn's outcome back to the Workspace session. */
  reportBack?: { requestedAt: string; reportedAt?: string };
};
/**
 * The Workspace session work was delegated by, with its report-back request:
 * the Workspace's own, or one working for an automation's run.
 */
export const workspaceVia = (origin?: Origin): WorkspaceVia | undefined =>
  origin?.kind === "workspace"
    ? origin
    : origin?.kind === "automation"
      ? origin.via
      : undefined;
/** Sub-sessions a parent's turn awaits, to continue once all have stopped. */
export interface SubSessionAwait {
  sessionIds: string[];
  requestedAt: string;
  /** The turn that awaits; the continuation keeps its mode and authority. */
  executionId: string;
  mode: TurnMode;
  origin?: Origin;
}
/** How one awaited sub-session stood when its parent continued. */
export interface SubSessionReport {
  sessionId: string;
  title: string;
  outcome:
    | "question"
    | "finished"
    | "failed"
    | "paused"
    | "archived"
    | "merged"
    | "stopped"
    | "draft_ready";
  /** One redacted line: the reply's opening sentence or the delivery's result. */
  gist?: string;
  /** What the agent reads about it, part of the message's `content`. */
  detail: string;
}
export interface Message extends Entity {
  projectId: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  attachments: string[];
  executionId?: string;
  requestId?: string;
  state: "queued" | "complete" | "streaming";
  intent: "discuss" | "edit" | "review" | "review_fix" | "deliver" | "merge";
  mode?: TurnMode;
  /** Sent by a Workspace agent, a report-back or an automation, not the owner. */
  origin?: Origin;
  /**
   * The owner sent it from a session's message box or the new-session form,
   * not a feature that writes requests for them (such as Make operable).
   */
  typed?: true;
  /** Its turn carries on, after an await, a job the owner typed. */
  ownerJob?: true;
  /** Asked from another session: the session the owner was viewing. */
  focus?: { sessionId: string };
  /** Written by the parent session's agent through its sessions tool, not the owner. */
  fromSession?: { sessionId: string };
  /** The merge a project's `autoMerge` requested, not the owner. */
  automatic?: true;
  /** A project session's continuation after the sub-sessions it awaited. */
  report?: true;
  /**
   * How each awaited sub-session stood, so the owner sees it at a glance
   * while `content` holds what the agent reads.
   */
  reports?: SubSessionReport[];
  /**
   * Text from outside the workbench the turn is about (a log, CI output),
   * never part of `content`. Agents receive it as context.untrusted.
   */
  untrusted?: UntrustedPart[];
  /**
   * An agent reply's text generation: it changes whenever the text was
   * replaced rather than extended, so readers holding an earlier text know a
   * length no longer locates what they lack.
   */
  replyGeneration?: number;
}
export const previewStateSchema = z.object({
  /**
   * none: the project has no preview. stopped: nothing is wrong and nothing
   * runs; it starts when someone needs it.
   */
  status: z.enum(["none", "stopped", "starting", "ready", "failed"]),
  /**
   * Identifies the prepared preview this describes, so a late report about an
   * earlier one is ignored. Stopping and starting it again keeps it.
   */
  attempt: z.string().max(100).optional(),
  error: z.string().max(5000).optional(),
});
export type PreviewState = z.infer<typeof previewStateSchema>;
/** Whether a preview answers now. Records from before `preview` have none. */
export const previewOpen = (e: { preview?: PreviewState }) =>
  !e.preview || e.preview.status === "ready";
/** Whether an environment has an application to start and open. */
export const hasPreview = (d: Pick<EnvironmentDefinition, "start" | "ports">) =>
  !!d.start.trim() && d.ports.length > 0;
/** Used within the time an environment may idle, counted from its use alone. */
export const previewInUse = (
  e: Pick<Environment, "previewUsedAt" | "definition">,
) =>
  !!e.previewUsedAt &&
  Date.now() - Date.parse(e.previewUsedAt) < e.definition.idleMinutes * 60_000;
export const startupTimingSchema = z.object({
  startedAt: z.string().datetime(),
  /** Start milestones, measured from preparation (parallel steps can overlap). */
  steps: z
    .array(
      z.object({
        name: z.string().max(200),
        elapsedMs: z.number().nonnegative(),
      }),
    )
    .max(40),
  workspaceMs: z.number().nonnegative().optional(),
  previewMs: z.number().nonnegative().optional(),
});
export type StartupTiming = z.infer<typeof startupTimingSchema>;
/**
 * How a session follows its repository's default branch (server/follow-machine.ts).
 * The application records what the worker reported at the last safe point.
 */
export interface Upstream {
  sourceId: string;
  /** The resolved default branch (main, master, ...). */
  branch: string;
  /** The default-branch commit the session is based on. */
  revision?: string;
  /** The latest default-branch commit the worker observed. */
  seenRevision?: string;
  /** The default-branch commit the agent was last told about. */
  reportedRevision?: string;
  /** The session's base when the agent was last told (it may not have taken reportedRevision). */
  reportedBase?: string;
  checkedAt?: string;
  status: UpstreamStatus;
  heldBy?: "delivery" | "draft_pr";
  conflictPaths?: string[];
  /** Redacted. */
  error?: string;
  /** Consecutive failures to update to `failedRevision`. */
  failures?: number;
  failedRevision?: string;
  lastUpdate?: { from: string; to: string; commits: number; at: string };
}
export type UpstreamStatus =
  | "current"
  | "behind"
  | "conflicted"
  | "deferred"
  | "held"
  | "failed"
  | "unreachable"
  | "rewritten";
export interface Environment extends Entity {
  projectId: string;
  sessionId: string;
  status: "new" | "preparing" | "ready" | "sleeping" | "failed";
  definition: EnvironmentDefinition;
  branch: string;
  baseRevision?: string;
  revision?: string;
  /** `url` opens the service directly in its own browser tab. */
  services: { port: number; target: string; url?: string }[];
  error?: string;
  lastUsedAt: string;
  /** The preview's last request or visible panel; absent, nobody used it. */
  previewUsedAt?: string;
  generation: number;
  previewRevision?: string;
  preview?: PreviewState;
  startup?: StartupTiming;
  /** The owner's latest save of this session's definition to the project. */
  validation?: DefinitionValidation;
  /** Following the repository's default branch; absent until the first safe point. */
  upstream?: Upstream;
  /** Hash of the project definition this session last adopted (`definitionHash`). */
  definitionBasis?: string;
  /** The session tuned its own definition, which is not the project's. */
  localDefinition?: { by: "owner" | "agent"; at: string };
  /** The latest environment operation the owner requested, and how it went. */
  operation?: {
    id: string;
    kind: Operation["kind"];
    status: Operation["status"];
    error?: string;
  };
}
export interface Execution extends Entity {
  /** Trusted origin inherited by repairs, never inferred from model text. */
  origin?: Origin;
  projectId: string;
  sessionId: string;
  messageId: string;
  harness: Provider;
  model: string;
  actualModel?: string;
  effort?: Effort;
  status: "queued" | "running" | "succeeded" | "failed" | "paused";
  /** `test` runs a delivery's pre-merge tests and opens its preview: no model. */
  kind: "turn" | "review" | "repair" | "integration" | "test";
  integrationReply?: boolean;
  editable: boolean;
  /** Turn mode recorded when queued (defaults to editable ? "build" : "plan" for older records). */
  mode?: TurnMode;
  parentExecutionId?: string;
  deliveryId?: string;
  reviewAndFix?: boolean;
  attempt: number;
  /** When it last ran; unlike `updatedAt`, re-saving the record leaves it. */
  ranAt?: string;
  /**
   * The order in which the session's executions ran, set at every claim: a
   * resumed older one runs after what ran meanwhile. Times can tie.
   */
  runOrder?: number;
  leaseToken?: string;
  leaseExpiresAt?: string;
  interruptRequested?: boolean;
  progress: string;
  error?: string;
  /** The turn ended asking the owner a question. */
  question?: boolean;
  retryAt?: string;
  /** `retryAt` is when the provider's limit resets, not the hourly retry. */
  resetKnown?: boolean;
  /**
   * How long provider limits have made this work wait, in milliseconds: every
   * limit's wait up to its `retryAt`, this one included, since someone last
   * asked for it. The steps the workbench queues after it carry it on.
   */
  limitWaitMs?: number;
  /**
   * The owner or an agent stopped it, or its automation gave its place to
   * later runs: only Resume continues it.
   */
  resumeHeld?: boolean;
  reviewedRevision?: string;
  /** Number of recorded harness activity entries. */
  activityCount?: number;
  /** Tokens the harness reported, summed over attempts. */
  usage?: TokenUsage;
  /** What the workbench supplied to the latest attempt that ran the harness. */
  context?: ExecutionContext;
  /**
   * The turn's progress, saved as it happens (server/protocol.ts TurnState):
   * the provider's result, fix rounds, the agent's commit subject, summary
   * and definition attempts. A retry or resume continues from it.
   */
  turn?: Record<string, unknown>;
  /** Times recovery requeued it after its worker stopped; at most once. */
  autoResumes?: number;
}
/**
 * A long environment operation the owner requested. The worker claims it under
 * a lease, like a turn; the session takes no other work until it finishes.
 */
export interface Operation extends Entity {
  projectId: string;
  sessionId: string;
  kind:
    | "prepare"
    | "prove"
    | "refresh"
    | "reset-data"
    | "save-data"
    | "repository-read";
  input: Record<string, unknown>;
  status: "queued" | "running" | "succeeded" | "failed";
  leaseToken?: string;
  leaseExpiresAt?: string;
  error?: string;
  result?: unknown;
}
export interface RepositoryCreationState {
  id: string;
  owner: string;
  name: string;
  description: string;
  private: boolean;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  step: "pending" | "creating" | "initializing";
  repository?: { id: string; name: string; remote: string };
  error?: string;
}
/** A project-scoped operation; it needs no session or development runtime. */
export interface RepositoryCreation extends Entity, RepositoryCreationState {
  projectId: string;
  ownerId: string;
  useExisting?: boolean;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
const tokens = z.number().int().nonnegative().max(1e12);
/** Tokens a harness reported, in one shape for both providers. */
export const tokenUsageSchema = z.object({
  /** Prompt tokens neither read from nor written to the prompt cache. */
  input: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  /** Includes reasoning tokens. */
  output: tokens,
  reasoning: tokens,
  /** Model requests, when the harness reports them. */
  calls: tokens.optional(),
  /** The largest prompt of a single request. */
  peakContext: tokens.optional(),
  /** The last request's prompt: how full the conversation ended. */
  closing: tokens.optional(),
  /** The first request's prompt and how much of it the cache served. */
  opening: z.object({ prompt: tokens, cacheRead: tokens }).optional(),
});
export type TokenUsage = z.infer<typeof tokenUsageSchema>;
/** Why a turn began a new native conversation in a continuing session. */
export const freshReasonSchema = z.enum([
  "merged",
  "provider",
  "cold",
  "build",
  "recovered",
  "repair",
  "missing",
]);
export type FreshReason = z.infer<typeof freshReasonSchema>;
const contextPartSchema = z.object({
  name: z.string().max(300),
  bytes: tokens,
  /** Tool calls that returned these bytes. */
  calls: tokens.optional(),
});
export type ContextPart = z.infer<typeof contextPartSchema>;
const conversationItem = z.object({
  name: z.string().max(300),
  when: z.enum(["earlier", "current"]),
  /** Estimated tokens. */
  tokens,
});
/** One source of a conversation's tokens, before this run or during it. */
const conversationPartSchema = conversationItem.extend({ items: tokens });
export type ConversationPart = z.infer<typeof conversationPartSchema>;
const conversationLogSchema = z.object({
  /** The harness system prompt sent with every request, when its log has it. */
  system: tokens.optional(),
  parts: z.array(conversationPartSchema).max(100),
  /** The largest single items, such as one tool result. */
  largest: z.array(conversationItem).max(20),
  /** The harness compacted the conversation; only what followed is counted. */
  compacted: z.boolean().optional(),
  /** Compactions during this turn, and the context size before the latest. */
  compaction: z
    .object({ count: tokens, preTokens: tokens.optional() })
    .optional(),
});
export type ConversationLog = z.infer<typeof conversationLogSchema>;
export const executionContextSchema = z.object({
  /** Size of /context/context.json. */
  bytes: tokens,
  promptBytes: tokens,
  /** Continued the provider's native conversation instead of starting fresh. */
  resumed: z.boolean(),
  /** Why a continuing session started a new conversation here. */
  freshStart: freshReasonSchema.optional(),
  messages: tokens,
  artifacts: tokens,
  /** context.json's top-level sections, largest first. */
  sections: z.array(contextPartSchema).max(50).optional(),
  /** context.json's largest single items, such as one artifact. */
  largest: z.array(contextPartSchema).max(50).optional(),
  /** What the native conversation held after the run, from the harness's log. */
  conversation: conversationLogSchema.optional(),
});
export type ExecutionContext = z.infer<typeof executionContextSchema>;
export type ActivityKind =
  "thinking" | "message" | "tool" | "output" | "error" | "event";
/** One harness stream event, as the agent reported it while working. */
export interface Activity extends Entity {
  projectId: string;
  sessionId: string;
  executionId: string;
  seq: number;
  attempt: number;
  kind: ActivityKind;
  title: string;
  detail?: string;
}
export interface Artifact extends Entity {
  /** Stable identity shared by every version. id identifies one exact version. */
  artifactId: string;
  /** Trusted evidence stream; never inferred from the display title. */
  stream?: string;
  projectId: string;
  sessionId: string;
  executionId?: string;
  kind:
    | "plan"
    | "document"
    | "diff"
    | "test"
    | "review"
    | "attachment"
    | "log"
    | "screenshot"
    | "summary";
  name: string;
  content: string;
  mime: string;
  revision?: string;
  /** Reviews: the base judged against; a main merge's is the integrated main. */
  baseRevision?: string;
  version: number;
  /** A Workspace proposal the owner applied. */
  appliedAt?: string;
}
/** Attachments and screenshots store their bytes base64-encoded. */
export const binaryArtifact = (a: Pick<Artifact, "kind">) =>
  a.kind === "attachment" || a.kind === "screenshot";
/** Text content up to this length travels in a session view. */
export const inlineArtifactLimit = 16_384;
/** The exit code a recorded test run reports first, if it reports one. */
export function testExitCode(content: string) {
  const code = /^Exit code: (-?\d+)/.exec(content);
  return code ? Number(code[1]) : undefined;
}
/**
 * The newest version of an artifact as a session view carries it: content
 * only for small text, so opening and refreshing a session never resends
 * images or long documents. Read `/api/artifacts/:id` for the rest, or
 * `/api/artifacts/:id/content` for the bytes of an image.
 */
export type ViewArtifact = ArtifactVersion &
  Pick<Artifact, "mime"> &
  // Text artifacts carry the rest of their record; images only the above.
  Partial<Omit<Artifact, keyof ArtifactVersion | "mime">> & {
    /** Length of the stored content: base64 characters for binary kinds. */
    contentLength: number;
    /** Tests: the exit code the run reports. */
    exitCode?: number;
  };
/** An artifact version without its content, for version pickers and turn links. */
export type ArtifactVersion = Pick<
  Artifact,
  | "id"
  | "artifactId"
  | "kind"
  | "name"
  | "version"
  | "executionId"
  | "createdAt"
>;
interface Checkpoint extends Entity {
  projectId: string;
  sessionId: string;
  revision: string;
  label: string;
  executionId?: string;
  /** The session's base revision at this checkpoint; restoring it restores the base. */
  baseRevision?: string;
  /** The session followed its default branch here. */
  update?: CheckpointUpdate;
}
export interface CheckpointUpdate {
  branch: string;
  from: string;
  to: string;
  commits: number;
  kind: "before" | "after";
}
/**
 * One thing a review found, rated against the review bar: P0 and P1 block only
 * when the change introduced or worsened them, P2 and P3 never do.
 */
export interface ReviewFinding {
  /** Stable within a delivery: "F1", "F2"… */
  id: string;
  severity: "P0" | "P1" | "P2" | "P3";
  /** Introduced or made worse by the reviewed change; false when pre-existing. */
  introduced: boolean;
  /** Location, scenario, impact and the necessary fix. */
  text: string;
  /** What shows it: a check that failed, or exact steps. */
  evidence?: string;
}
/** A re-review's account of an item that blocked in the round before. */
export interface PriorFinding {
  id: string;
  status: "fixed" | "not-fixed" | "withdrawn";
  /** Why a withdrawn item no longer applies. */
  why?: string;
}
/**
 * One parsed review of a delivery, without its text: the ids and ratings it
 * gave, its account of the round before, what it judged, and the exact
 * review artifact version holding the full items.
 */
export interface ReviewRound {
  reviewExecutionId: string;
  revision: string;
  /** The base it judged against; a main merge's is the integrated main. */
  baseRevision?: string;
  artifactVersion?: string;
  /** `late` is only on rounds stored by an earlier protocol: an item that didn't block. */
  items: (Pick<ReviewFinding, "id" | "severity" | "introduced"> & {
    late?: boolean;
  })[];
  prior?: Pick<PriorFinding, "id" | "status">[];
}
export interface ReviewVerdict {
  passed: boolean;
  /** Blocking, actionable defects only. Empty for a passing review. */
  findings: string[];
  /** Everything the review rated; `findings` and `passed` are derived from them. */
  items: ReviewFinding[];
  /** A re-review's account of the last round's blockers. */
  prior?: PriorFinding[];
  notes?: string[];
  summary?: string;
  validation?: string[];
}
/** A revision whose pre-merge tests passed, under this definition and data (hash and generation). */
export interface TestedCode {
  revision: string;
  definition: string;
}
export interface Delivery extends Entity {
  /** Origin of the currently authorized delivery cycle, inherited by automatic work. */
  origin?: Origin;
  /** The parent session whose agent asked for that cycle, when one did. */
  fromSession?: Message["fromSession"];
  /**
   * The session's parent awaited it when the delivery reached its current
   * status, so the parent's continuation, not the outcome itself, tells the
   * owner. Stored with the status (`putDelivery`), because the same
   * transaction may end the await.
   */
  toParent?: boolean;
  projectId: string;
  sessionId: string;
  requestedBy: string;
  mode?: "draft_pr" | "merge_main";
  /** The repository's default branch a main merge integrated and pushes to. */
  baseBranch?: string;
  mainRevision?: string;
  conflictPaths?: string[];
  /** This delivery's independent reviews, oldest first (`withRound`). */
  rounds?: ReviewRound[];
  awaitingStep?: "integration" | "repair";
  reviewReused?: boolean;
  /**
   * The reused review judged this same change on an older main: the code and
   * main it saw. The project's tests must pass on the integrated code before
   * it is published.
   */
  reviewCarried?: { revision: string; mainRevision: string };
  /**
   * A main merge requested while its project merged without independent
   * review: integration goes straight to the push.
   */
  unreviewed?: boolean;
  commitUrl?: string;
  status:
    | "integrating"
    | "awaiting_input"
    | "reviewing"
    | "repairing"
    | "testing"
    | "ready"
    | "draft"
    | "checks"
    | "blocked"
    | "owner_review"
    | "merged"
    | "closed";
  /** When it first became merged; later updates leave this alone. */
  mergedAt?: string;
  revision?: string;
  reviewedRevision?: string;
  reviewExecutionId?: string;
  /** The code and definition its pre-merge tests last passed for. */
  tested?: TestedCode;
  /**
   * This main merge took its branch's landing slot (server/domain/landing.ts).
   * Stored because the status can't tell a merge integrating or in review
   * again in its slot from one on its first round. It counts only while the
   * merge goes on by itself (`landingOrder`), so a leftover mark holds nothing.
   * False once another merge took the slot from it: it must take it again
   * before it integrates.
   */
  landing?: boolean;
  /** `findings` holds its failed pre-merge tests, not a review's blockers. */
  testsFailed?: boolean;
  findings: string[];
  notes?: string[];
  summary?: string;
  validation?: string[];
  descriptionUpdateRequested?: boolean;
  descriptionError?: string;
  /** Automatic repairs counted in the current owner request. */
  repairs: number;
  /** The automatic repairs the request allows, as stored when it started. */
  maxRepairs: number;
  prUrl?: string;
  prNumber?: number;
  checks?: { name: string; status: string; conclusion?: string }[];
  error?: string;
  lastFeedbackAt?: string;
  /**
   * The one automatic retry a delivery gets: running from when it starts,
   * spent once the owner has retried since. Absent means still available.
   */
  autoRetry?: "running" | "spent";
  /** The worker publishing it holds this lease while it pushes. */
  leaseToken?: string;
  leaseExpiresAt?: string;
  /**
   * The single commit a main merge lands as, recorded before it is pushed so
   * a push whose response was lost is still recognized.
   */
  squash?: {
    revision: string;
    mainRevision: string;
    reviewedRevision: string;
    date: string;
    message: string;
  };
  /** GitHub Actions on the commit a main merge pushed (server/ci.ts). */
  ci?: CiReport;
  /** The worker still follows `ci`; cleared once it settles or times out. */
  ciWatching?: boolean;
}
/** A failed GitHub Actions job, as the trusted worker read it. Untrusted CI output. */
export interface CiFailure {
  workflow: string;
  job: string;
  /** GitHub's job (and check run) id, so a later reading keeps what this one read. */
  jobId?: number;
  /** The failed steps' names, in order. */
  steps: string[];
  url: string;
  /** Check-run annotations, where `::error::` lines end up. */
  annotations: string[];
  /** The job log's last lines, bounded and redacted. */
  log?: string;
}
/** GitHub Actions on a commit the workbench delivered. */
export interface CiReport {
  revision: string;
  /**
   * pending while looking for runs or while they are queued or running; none
   * when no workflow ran (or the repository has none, see `workflows`);
   * timed_out when the worker stopped following runs that had not finished;
   * incomplete when every run read passed but GitHub reported more runs on
   * the commit than the workbench reads, so it can't be called passed.
   */
  status: "pending" | "passed" | "failed" | "timed_out" | "none" | "incomplete";
  startedAt: string;
  checkedAt?: string;
  completedAt?: string;
  runs: { name: string; url: string; status: string; conclusion?: string }[];
  failures: CiFailure[];
  /** Why the last reading failed, if it did; following continues. */
  error?: string;
  /** Some runs, jobs, annotations or log lines were left out to stay bounded. */
  truncated?: boolean;
  /**
   * Whether the repository has a GitHub Actions workflow that could run on
   * the commit, once checked: none means no active workflow and no workflow
   * file in the commit, so there was nothing to follow.
   */
  workflows?: "none" | "present";
}
export interface Settings extends Entity {
  providers: Record<Provider, Model>;
  /** Provider whose default model new sessions start with. */
  defaultProvider: Provider;
  /** New sessions, and the first review in each without a review model, use
   * the provider with the most quota to spare instead; `defaultProvider` and
   * `review` then settle ties and missing quotas. */
  balanceProviders?: boolean;
  /** Model new automation runs inherit unless their action overrides it. */
  automation: Model;
  review: Model;
  capacity: number;
  /** No automation starts new runs while set; runs in progress continue. */
  automationsPaused?: boolean;
}
export interface HarnessModel {
  id: string;
  name: string;
  efforts: Effort[];
  /** The provider's summary, which tells its fast models apart. */
  description?: string;
}
export interface HarnessCatalog extends Entity {
  harness: Provider;
  version: string;
  models: HarnessModel[];
  checkedAt: string;
}
export interface QuotaWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt?: string;
}
export interface ProviderQuota extends Entity {
  provider: Provider;
  buckets: {
    id: string;
    name?: string;
    /** Words of the model ids it covers, when it is for a group of models. */
    models?: string[];
    windows: QuotaWindow[];
  }[];
  /** Banked resets the owner can redeem early; absent when unknown. This and
   * the owner's latest use of one are added when the owner reads the state. */
  resets?: QuotaResets;
  resetAttempt?: Omit<QuotaResetAttempt, "ref" | "login">;
  checkedAt?: string;
  error?: string;
}
export interface QuotaResets {
  available: number;
  /** When the next one expires, when known. */
  expiresAt?: string;
  /** The provider would accept one now. */
  usable: boolean;
  /** When the one it would use expires, when known. */
  useBy?: string;
  /** When the reading that says so began. */
  checkedAt: string;
  /** Stands for the subscription and reset shown, without naming either; the
   * owner's confirmation returns it, so nothing else is used. */
  offer: string;
}
/**
 * How using a reset ended. `not_sent`: the provider was never asked.
 * `unclear`: it was, or may have been, without a readable answer.
 */
export type QuotaResetOutcome =
  | "used"
  | "already_used"
  | "not_needed"
  | "unavailable"
  | "not_sent"
  | "unclear";
export interface QuotaResetAttempt {
  /** Sent with every try of this attempt, so it uses one reset at most. */
  id: string;
  /** The provider's name for the reset, the same in every try. */
  ref?: string;
  /** The subscription it was confirmed for, by an opaque name. */
  login: string;
  /** When that reset expires, when known: nothing is sent from then on. */
  useBy?: string;
  at: string;
  status: QuotaResetOutcome | "pending";
  doneAt?: string;
}
/** What using a provider's resets needs, kept from the browser and agents. */
export interface QuotaResetRecord extends Entity {
  provider: Provider;
  /** The latest reading; without resets, they are unknown. */
  reading?: {
    checkedAt: string;
    resets?: Omit<QuotaResets, "checkedAt" | "offer"> & {
      ref?: string;
      login: string;
    };
  };
  /** Every use, oldest first, so none is ever taken for a new one. */
  attempts?: QuotaResetAttempt[];
}
/** A subscription sign-in the worker runs for the owner (server/logins.ts). */
export interface HarnessLoginState {
  harness: Provider;
  status:
    | "starting"
    | "awaiting_user"
    | "verifying"
    | "succeeded"
    | "failed"
    | "cancelled";
  /** The provider's page to open, once the harness has printed it. */
  url?: string;
  /** Codex shows a one-time code to enter on that page. */
  userCode?: string;
  /** Claude shows a code on its page for the owner to paste back. */
  needsCode?: boolean;
  message?: string;
  at: string;
  /** Increases with each change the worker makes, so the newest one wins. */
  version?: number;
}
export interface GitHubConnectionState {
  status:
    | "disconnected"
    | "connecting"
    | "awaiting_authorization"
    | "verifying"
    | "connected"
    | "error";
  login?: string;
  userCode?: string;
  expiresAt?: string;
  message?: string;
  /** When the connected account's repository list was last loaded. */
  repositoriesAt?: string;
  /** Scopes the saved credential lacks (such as `workflow`); reconnect to grant them. */
  missingScopes?: string[];
}
/** A repository the connected GitHub account can reach, offered when adding projects. */
export interface GitHubRepository {
  /** owner/name */
  name: string;
  remote: string;
  private: boolean;
  description?: string;
}
interface DocumentRevision extends Entity {
  projectId: string;
  documentId: string;
  name: string;
  content: string;
  version: number;
}
/** One action a workspace session's agent took through the shared action layer. */
export interface WorkspaceAction extends Entity {
  projectId: string;
  sessionId: string;
  executionId: string;
  action: string;
  /** What the action did, in a sentence. */
  title: string;
  target: { projectId?: string; sessionId?: string };
  /** The inverse action, when the action can be undone. */
  undo?: { action: string; input: Record<string, unknown> };
  /** The values the action set, so undo can tell whether they changed since. */
  applied?: Record<string, unknown>;
  undoneAt?: string;
}
/** A browser or installed app the owner receives push notifications on. */
export interface PushSubscription extends Entity {
  ownerId: string;
  /** The push service's address for this browser (server/push.ts checks it). */
  endpoint: string;
  /** The browser's message encryption keys, base64url. */
  p256dh: string;
  auth: string;
  /** Which device it is, from its user agent. */
  label: string;
  lastSentAt?: string;
  lastError?: string;
}
/** A notification waiting to reach the owner's push subscriptions. */
export interface PushNotice extends Entity {
  ownerId: string;
  /** The session it is about; operations notices are about a project instead. */
  sessionId?: string;
  projectId?: string;
  title: string;
  body: string;
  tag: string;
  url: string;
  /** Subscriptions that already received it. */
  delivered: string[];
  attempts: number;
  nextAttemptAt: string;
  /** Its body with `{when}` where the device writes this time as its own. */
  timed?: { at: string; body: string };
}
/**
 * What the owner was last told about a provider's limit that paused sessions
 * which resume by themselves: one record per owner and provider, which push
 * and browser tabs both follow (server/limit-notices.ts).
 */
export interface LimitNotice extends Entity {
  ownerId: string;
  provider: Provider;
  /** Collecting paused sessions until then, to tell the owner once. */
  dueAt?: string;
  /** When the owner was last told, and what. */
  sentAt?: string;
  sessions?: number;
  /** When the last with a known reset resumes; absent when none is known. */
  resetAt?: string;
  /** Some have no known reset and retry hourly. */
  unknown?: boolean;
  /** Others resume well before `resetAt`. */
  staggered?: boolean;
}
/**
 * Work the workbench starts by itself when a signal arrives (shared/signals.ts).
 * The owner writes it; each run is an ordinary new session.
 */
export interface Automation extends Entity {
  ownerId: string;
  projectId: string;
  name: string;
  enabled: boolean;
  trigger: {
    kind: TriggerKind;
    /** Facts the signal must have, such as {checkId: "reachable"}. */
    filter?: Record<string, string>;
  };
  /** schedule.fired: a five-field cron in a time zone, and the last slot run. */
  schedule?: { cron: string; tz: string; lastSlot?: string };
  action: { prompt: string; mode: TurnMode; model?: Model };
  /** How far a run may go: merge_main runs end with a merge to main. */
  grant: Grant;
  limits: {
    /** Runs in progress at once. */
    concurrent: number;
    /** Runs started per day (UTC). */
    perDay: number;
    /** Skip while the model's provider has less than this percent left. */
    quotaFloor?: number;
    /** Signals caused by runs chained deeper than this are skipped. */
    maxDepth: number;
  };
  /** Created by the workbench: the Settings switch edits it. */
  builtIn?: "fix-failed-updates";
}
/**
 * Text the owner writes once and uses anywhere they write, as {{Name}}
 * (shared/snippets.ts): filled in when the text it is in is used.
 */
export interface Snippet extends Entity {
  ownerId: string;
  name: string;
  text: string;
}
/** Where a snippet is used: project instructions and automation instructions. */
export interface SnippetUse {
  projects: { id: string; name: string }[];
  automations: { id: string; name: string; projectId: string }[];
}
/** A snippet as Settings lists it. */
export type SnippetView = Snippet & { usedIn: SnippetUse };
/** A snippet as completion offers it, without its text. */
export interface SnippetName {
  id: string;
  name: string;
  preview: string;
}
/** One time an automation matched a signal: started, or skipped with a reason. */
export interface AutomationRun extends Entity {
  ownerId: string;
  automationId: string;
  projectId: string;
  /** The signal it ran on: its only stored form. */
  signal: Signal;
  sessionId?: string;
  /** What the run asked for after its turn succeeded, by its grant. */
  requested?: "review_fix" | "draft_pr" | "merge_main";
  deliveryId?: string;
  status:
    "pending" | "started" | "skipped" | "succeeded" | "failed" | "needs_owner";
  reason?: string;
  finishedAt?: string;
}
/** An automation as the owner's views list it. */
export type AutomationView = Automation & {
  lastRun?: AutomationRun;
  /** The next scheduled slot, for an enabled schedule. */
  nextAt?: string;
  /** Why an enabled schedule isn't running, and since when. */
  attention?: { since: string; message: string };
};
/** A run as the Runs view lists it. */
export type RunView = AutomationRun & {
  automationName?: string;
  signalLabel: string;
  sessionTitle?: string;
};
/** A push subscription as the owner's settings list it. */
export type PushDevice = Pick<
  PushSubscription,
  "id" | "label" | "createdAt" | "lastSentAt" | "lastError"
>;
/** The application's records, and the connections module's, which it stores. */
export interface Tables extends ConnectionTables {
  proposals: WorkspaceProposal;
  documentRevisions: DocumentRevision;
  projects: Project;
  sessions: Session;
  messages: Message;
  environments: Environment;
  executions: Execution;
  artifacts: Artifact;
  checkpoints: Checkpoint;
  deliveries: Delivery;
  settings: Settings;
  harnesses: HarnessCatalog;
  quotas: ProviderQuota;
  quotaResets: QuotaResetRecord;
  activity: Activity;
  actions: WorkspaceAction;
  operations: Operation;
  repositoryCreations: RepositoryCreation;
  pushSubscriptions: PushSubscription;
  pushes: PushNotice;
  limitNotices: LimitNotice;
  automations: Automation;
  runs: AutomationRun;
  snippets: Snippet;
}
/** Server-compiled owner approval, deliberately absent from agent context. */
interface WorkspaceProposal extends Entity {
  ownerId: string;
  projectId: string;
  sessionId: string;
  executionId: string;
  artifactId: string;
  action: string;
  input: Record<string, unknown>;
  beforeHash: string;
  /**
   * An update_project proposal's parts (a definition key, a document, or a
   * whole field) with a hash of each one's value at publication. Proposals
   * without it go stale when their whole snapshot changes.
   */
  parts?: Record<string, string>;
  before: unknown;
  after: unknown;
  appliedAt?: string;
  /** The owner discarded it from the inbox, so it can't be applied. */
  discardedAt?: string;
  result?: Record<string, unknown>;
}
export interface Event {
  cursor: number;
  projectId?: string;
  sessionId?: string;
  type: string;
  data: unknown;
  createdAt: string;
}
export interface SessionView {
  session: Session;
  environment: Environment;
  messages: Message[];
  messageOffset: number;
  /** The newest version of each artifact and every attachment. */
  artifacts: ViewArtifact[];
  /** Recent artifact versions, without content. */
  artifactIndex: ArtifactVersion[];
  checkpoints: Checkpoint[];
  executions: Omit<Execution, "leaseToken" | "turn">[];
  delivery?: Delivery;
  /** The delivery waits its turn, after this session's merge. */
  landsAfter?: { sessionId: string; title: string };
  /** Latest agent-maintained summary of the session's changes. */
  summary?: Artifact;
  /** Workspace sessions: the actions their agent took. */
  actions?: WorkspaceAction[];
  cursor: number;
}
/** A running execution's progress and the part of its reply a reader lacks. */
export interface SessionLive {
  execution: SessionView["executions"][number];
  reply?: {
    message: Message;
    /**
     * Whether `message.content` is the whole reply, replacing what the reader
     * holds, rather than the text after its `from` offset.
     */
    reset: boolean;
  };
  cursor: number;
}
/** An artifact as a claimed turn carries it: binary content omitted and long text tailed. */
export type ClaimArtifact = Artifact & { contentLength?: number };
export interface Job {
  execution: Execution;
  session: Session;
  project: Project;
  environment: Environment;
  messages: Message[];
  artifacts: ClaimArtifact[];
  /** Latest plan heads, including those outside the recent content window. */
  plans?: ArtifactVersion[];
  summary?: Artifact;
  delivery?: Delivery;
  /** The native conversation to continue, and what it was already given. */
  continuation?: {
    nativeId: string;
    history?: { messageIds: string[]; artifactIds: string[] };
  };
  /** Why this turn begins a new conversation in a continuing session. */
  freshStart?: { reason: FreshReason; revision?: string };
  /** Stored messages older than `messages`, which the agent can page. */
  olderMessages?: number;
  /** The summary describes work that has since been merged. */
  summaryMerged?: boolean;
  /** GitHub Actions on the latest commit this session delivered. Untrusted CI output. */
  ci?: CiReport & { deliveryId: string };
  /** Whether and how this turn follows the default branch (server/follow-machine.ts). */
  follow?: FollowJob;
  /** Worker-side: what following the default branch found, for the agent's context. */
  main?: MainContext;
  /** The session's open delivery, for a turn that isn't one of its steps. */
  pendingDelivery?: {
    mode: NonNullable<Delivery["mode"]>;
    status: Delivery["status"];
    error?: string;
  };
}
/** The application's decision, made when it claims a turn or a wake. */
export interface FollowJob {
  /**
   * follow: move the code; hold: only observe main; skip: nothing to follow;
   * resolve: only finish the update a Build turn left conflicted (a draft
   * PR's resolving step), without reading the remote.
   */
  code: "follow" | "hold" | "skip" | "resolve";
  /** resolve: leave conflicts for this turn's agent; defer: only probe. */
  conflicts: "resolve" | "defer";
  heldBy?: Upstream["heldBy"];
  reason?: string;
  /** The project's definition, for a session without its own tuning to adopt. */
  adopt?: { definition: EnvironmentDefinition; basis: string };
  /** Locally tuned: the project's definition changed in these fields. */
  projectChanged?: string[];
}
/** `context.main`: how the default branch moved since the agent last heard. */
export interface MainContext {
  branch: string;
  revision?: string;
  since?: string;
  commits: number;
  /** How many of `commits` the session's code already holds (a wake adopted them). */
  adopted?: number;
  /** How many of `commits` an earlier turn already mentioned, before the session took them. */
  described?: number;
  untrustedCommitSubjects?: string[];
  areas?: { path: string; files: number }[];
  status: UpstreamStatus | "updated";
  conflictPaths?: string[];
  heldBy?: Upstream["heldBy"];
  error?: string;
  checkedAt?: string;
  definition?: {
    adopted?: boolean;
    changed?: string[];
    removedVolumes?: string[];
    projectChanged?: string[];
  };
}
export const defaultDefinition = (): EnvironmentDefinition => ({
  version: 1,
  image: "workspace-agent:local",
  setup: "",
  start: "",
  test: "",
  ports: [5173],
  services: [],
  variables: {},
  idleMinutes: 60,
});
/** Workspace sessions have no repository or application to preview. */
export const workspaceDefinition = (): EnvironmentDefinition => ({
  ...defaultDefinition(),
  ports: [],
});
/**
 * The branch a session's main merge targets: the delivery's integrated
 * branch, else the repository's learned default branch, else "main".
 */
export const baseBranch = (
  project: Pick<Project, "sources">,
  session: Pick<Session, "sourceId">,
  delivery?: Pick<Delivery, "baseBranch">,
) =>
  delivery?.baseBranch ??
  project.sources?.find((r) => r.id === session.sourceId)?.defaultBranch ??
  "main";
