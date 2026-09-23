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
export interface Conversation extends Entity {
  diagnosticRunId?: string;
  projectId: string;
  repositoryId?: string;
  title: string;
  wrappedAt?: string;
  documentId?: string;
  wrapDraft?: string;
}
export interface Message extends Entity {
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  runId?: string;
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
  | "verifying"
  | "code_review"
  | "awaiting_acceptance"
  | "accepted"
  | "delivering"
  | "delivered"
  | "paused"
  | "failed";
export interface WorkItem extends Entity {
  projectId: string;
  title: string;
  description: string;
  status: WorkStatus;
  repositoryId?: string;
  documentIds: string[];
  dependsOn: string[];
  plan: string;
  planApprovedAt?: string;
  acceptedAt?: string;
  baseCommit?: string;
  headCommit?: string;
  verifiedCommit?: string;
  reviewedCommit?: string;
  branch?: string;
  pullRequest?: string;
  feedback?: string;
  nextMilestone?: string;
  resumeStatus?: WorkStatus;
  productionChange: boolean;
  productionApprovedAt?: string;
}
export interface Repository extends Entity {
  projectId: string;
  name: string;
  path: string;
  remote: string;
  defaultBranch: string;
  verification: string[];
  setupStatus?: "pending" | "ready" | "needs_input";
  setupSummary?: string;
  setupQuestion?: string;
}
export type RunRole =
  | "repository_setup"
  | "conversation"
  | "planning"
  | "plan_review"
  | "implementation"
  | "verification"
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
}
export interface Attention extends Entity {
  projectId: string;
  kind: "incident" | "approval" | "acceptance" | "run";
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
export interface Settings extends Entity {
  concurrency: number;
  roles: Record<
    "conversation" | "planning" | "implementation" | "review",
    { harness: "codex" | "claude"; model: string; effort: string }
  >;
  maxReviewAttempts: number;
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
