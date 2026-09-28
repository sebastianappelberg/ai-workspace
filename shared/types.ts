export interface Entity {
  id: string;
  createdAt: string;
  updatedAt: string;
}
export interface Project extends Entity {
  name: string;
  description: string;
  direction: string;
  color: string;
  links: { label: string; url: string }[];
}
/** Something that can fail or be discussed, frozen as evidence for later work. */
export interface SourceRef {
  kind: "run" | "repository" | "monitor" | "attention" | "conversation";
  id: string;
  title: string;
  evidence: string;
  capturedAt: string;
}
export interface Conversation extends Entity {
  diagnosticRunId?: string;
  sources?: SourceRef[];
  projectId: string;
  repositoryId?: string;
  title: string;
  wrappedAt?: string;
  documentId?: string;
  wrapDraft?: string;
  /** Set on a work item's plan chat, which is hidden from the conversation list. */
  workItemId?: string;
  modelChoices?: ModelChoices;
}
export interface Message extends Entity {
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  runId?: string;
  /** Draft work items created from action blocks in this reply. */
  workItemIds?: string[];
  /** Questions a planning agent asked, offered to the owner as choices. */
  questions?: PlanQuestion[];
  /** The plan revision this planning reply produced. */
  planRevision?: number;
}
export interface PlanQuestion {
  question: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}
/** What a planning agent infers about a work item while shaping its plan. */
export interface PlanDetails {
  title?: string;
  dependsOn?: string[];
  documentIds?: string[];
  nextMilestone?: string;
}
export interface Document extends Entity {
  projectId: string;
  title: string;
  revision: number;
}
export interface Revision extends Entity {
  documentId: string;
  number: number;
  content: string;
  sourceMessageIds: string[];
  commit?: string;
}
export type WorkStatus =
  | "draft"
  | "planning"
  | "plan_review"
  | "awaiting_approval"
  | "queued"
  | "implementing"
  | "code_review"
  | "delivering"
  /** A draft pull request while its CI checks run. */
  | "checking"
  /** Ready for the owner's review on GitHub; merging accepts it. */
  | "in_review"
  /** The pull request was merged. */
  | "delivered"
  /** The pull request was closed without merging. */
  | "closed"
  | "paused"
  | "failed";
export interface WorkItem extends Entity {
  projectId: string;
  title: string;
  /** Archived work stays available as read-only history. */
  archivedAt?: string;
  description: string;
  status: WorkStatus;
  repositoryId?: string;
  documentIds: string[];
  dependsOn: string[];
  plan: string;
  planApprovedAt?: string;
  baseCommit?: string;
  headCommit?: string;
  reviewedCommit?: string;
  branch?: string;
  pullRequest?: string;
  pullRequestNumber?: number;
  /** What the workspace last observed on the pull request. */
  pullRequestState?: PullRequestState;
  /** Pull request feedback up to this time has been handed to the implementer. */
  feedbackCursor?: string;
  feedback?: string;
  nextMilestone?: string;
  resumeStatus?: WorkStatus;
  sources?: SourceRef[];
  /** An agent's open question; the paused run continues once it is answered. */
  question?: string;
  /** The plan chat: a conversation in which the owner and planner shape the plan. */
  conversationId?: string;
  planRevision?: number;
  /** The independent review of the current plan; cleared when the plan changes. */
  planReviewRunId?: string;
  /** Automatic plan revisions for review findings since the owner's last turn. */
  planRounds?: number;
  findingsAcknowledgedAt?: string;
  /** Automatic repairs since the owner last started implementation. */
  repairRounds?: number;
  /** The next implementation run merges current upstream first. */
  integrateUpstream?: boolean;
  modelChoices?: ModelChoices;
}
export interface PullRequestCheck {
  id: string;
  /** The same check across reruns, where the id changes. */
  key: string;
  name: string;
  status: "pending" | "passed" | "failed";
  url?: string;
  /** A GitHub Actions job, which the workspace can run again. */
  rerunnable?: boolean;
}
export interface PullRequestState {
  state: "open" | "merged" | "closed";
  draft: boolean;
  headCommit: string;
  conflicting: boolean;
  checks: PullRequestCheck[];
  previewUrl?: string;
  /** When the workspace pushed the head commit it is waiting on. */
  pushedAt: string;
  /** Failed checks run again once for this head commit: check id, key and when. */
  rerun?: { id: string; key: string; at: string }[];
  observedAt?: string;
  /** Why the pull request could not be read, when it could not. */
  error?: string;
}
/** One read of a pull request by the worker, as it reports it. */
export interface PullRequestObservation {
  state: PullRequestState["state"];
  draft: boolean;
  headCommit: string;
  conflicting: boolean;
  checks: (PullRequestCheck & { log?: string })[];
  /** Comments and reviews by people, not bots. */
  feedback: {
    id: string;
    author: string;
    createdAt: string;
    body: string;
    path?: string;
    line?: number;
  }[];
  previewUrl?: string;
}
export interface Repository extends Entity {
  projectId: string;
  name: string;
  path: string;
  remote: string;
  defaultBranch: string;
  setupStatus: "pending" | "ready";
}
export type RunRole =
  | "repository_setup"
  | "conversation"
  | "planning"
  | "plan_review"
  | "implementation"
  | "code_review"
  | "delivery";
export interface Run extends Entity {
  agentStarted?: boolean;
  repositoryId?: string;
  workItemId?: string;
  conversationId?: string;
  projectId: string;
  role: RunRole;
  purpose?: "wrap";
  harness: "codex" | "claude" | "system";
  model: string;
  effort: string;
  status: "queued" | "running" | "succeeded" | "failed" | "paused";
  attempt: number;
  sessionId?: string;
  checkpoint: string;
  output: string;
  actualModel?: string;
  startedAt?: string;
  finishedAt?: string;
  leaseUntil?: string;
  leaseToken?: string;
  retryAt?: string;
  baseCommit?: string;
  headCommit?: string;
  reviewPassed?: boolean;
  containerName?: string;
  progress?: RunProgress;
  /** Why the run stopped, when the workspace knows it. */
  stopReason?: StopReason;
  /** The run that continued this one on another harness or model. */
  supersededBy?: string;
}
export type StopReason =
  | "quota"
  | "interrupted"
  | "session_reset"
  | "auth"
  | "no_verdict";
/** A bounded, human-readable summary of what a running agent is doing. */
export interface RunProgress {
  steps: string[];
  total: number;
  updatedAt: string;
  /** The agent's reply as it is being written. */
  reply?: string;
  /** The plan file as the planning agent edits it. */
  plan?: string;
}
export interface Attention extends Entity {
  projectId: string;
  kind: "incident" | "approval" | "acceptance" | "run" | "reply";
  subjectId: string;
  title: string;
  detail: string;
  readAt?: string;
  resolvedAt?: string;
}
export type Health =
  | "unknown"
  | "healthy"
  | "failing"
  | "missing"
  | "stale"
  | "running";
export interface Monitor extends Entity {
  projectId: string;
  name: string;
  kind: "http" | "heartbeat" | "job";
  url?: string;
  schedule?: string;
  timezone: string;
  graceSeconds: number;
  maxRuntimeSeconds: number;
  intervalSeconds: number;
  tokenHash?: string;
  status: Health;
  consecutiveFailures: number;
  lastObservedAt?: string;
  lastSuccessAt?: string;
  lastStartedAt?: string;
  lastRunId?: string;
  nextExpectedAt?: string;
  enabled: boolean;
}
export interface Observation extends Entity {
  monitorId: string;
  event: "success" | "failure" | "heartbeat" | "start" | "complete";
  runId?: string;
  output: string;
  statusCode?: number;
}
export interface Gap extends Entity {
  start: string;
  end?: string;
  reason: string;
}
export interface Artifact extends Entity {
  projectId: string;
  workItemId?: string;
  runId?: string;
  name: string;
  path: string;
  mime: string;
}
/** A role as Settings configures it; both review kinds share "review". */
export type SettingsRole =
  | "conversation"
  | "planning"
  | "implementation"
  | "review";
export interface RoleConfig {
  harness: "codex" | "claude";
  model: string;
  effort: string;
}
/**
 * A harness and model chosen for one role of a work item or conversation,
 * used for its later runs of that role instead of Settings.
 */
export interface ModelChoice extends RoleConfig {
  chosenAt: string;
  /** Chosen automatically by the role's fallback, not by the owner. */
  fallback?: boolean;
}
export type ModelChoices = Partial<Record<SettingsRole, ModelChoice>>;
export interface Settings extends Entity {
  concurrency: number;
  roles: Record<SettingsRole, RoleConfig>;
  /** Where a role continues when its harness hits a usage limit or sign-in expires. */
  fallbacks?: Partial<Record<SettingsRole, RoleConfig>>;
  maxReviewAttempts: number;
}
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export interface HarnessModel {
  id: string;
  name: string;
  efforts: Effort[];
  defaultEffort?: Effort;
}
// Reported by the worker from the agent image it runs. The ID is the harness.
export interface HarnessCatalog extends Entity {
  harness: "codex" | "claude";
  version: string;
  models: HarnessModel[];
  checkedAt: string;
  updateError?: string;
}
export interface Tables {
  projects: Project;
  conversations: Conversation;
  messages: Message;
  documents: Document;
  revisions: Revision;
  workItems: WorkItem;
  repositories: Repository;
  runs: Run;
  attention: Attention;
  monitors: Monitor;
  observations: Observation;
  gaps: Gap;
  artifacts: Artifact;
  settings: Settings;
  harnesses: HarnessCatalog;
  meta: Entity & { value: string };
}
export type WorkspaceState = { [K in keyof Tables]: Tables[K][] } & {
  github: GitHubConnectionState;
  user: { login: string };
  workerOnline: boolean;
};
export interface GitHubConnectionState {
  status:
    | "disconnected"
    | "connecting"
    | "awaiting_authorization"
    | "connected"
    | "error";
  login?: string;
  userCode?: string;
  expiresAt?: string;
  message?: string;
}
