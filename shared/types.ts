export type Provider = "codex" | "claude";
export type TurnMode = "plan" | "build";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export interface Entity {
  id: string;
  createdAt: string;
  updatedAt: string;
}
export interface Model {
  harness: Provider;
  model: string;
  effort: Effort;
}
export interface Service {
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
  /** Rebuild command for previews without a source watcher; restart afterwards. */
  refresh?: string;
  ports: number[];
  services: Service[];
  variables: Record<string, string>;
  idleMinutes: number;
}
export interface Project extends Entity {
  ownerId: string;
  name: string;
  instructions: string;
  documents: { id: string; name: string; content: string; version: number }[];
  repositories: { id: string; remote: string; name: string }[];
  definition: EnvironmentDefinition;
  lastInteractionAt: string;
}
export type SessionStatus =
  | "idle"
  | "queued"
  | "working"
  | "question"
  | "blocked"
  | "review"
  | "paused";
export interface Session extends Entity {
  ownerId: string;
  projectId: string;
  repositoryId?: string;
  title: string;
  status: SessionStatus;
  model: Model;
  readOnly: boolean;
  writer: "agent" | "owner" | "handoff" | "delivery" | null;
  lastInteractionAt: string;
  activeExecutionId?: string;
  handoffExecutionId?: string;
  panelRevision: number;
  contextDocumentIds: string[];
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
}
export interface Environment extends Entity {
  projectId: string;
  sessionId: string;
  status: "new" | "preparing" | "ready" | "sleeping" | "failed";
  definition: EnvironmentDefinition;
  branch: string;
  baseRevision?: string;
  revision?: string;
  services: { port: number; target: string }[];
  error?: string;
  lastUsedAt: string;
  generation: number;
  previewRevision?: string;
}
export interface Execution extends Entity {
  projectId: string;
  sessionId: string;
  messageId: string;
  harness: Provider;
  model: string;
  actualModel?: string;
  effort: Effort;
  status: "queued" | "running" | "succeeded" | "failed" | "paused";
  kind: "turn" | "review" | "repair" | "integration";
  integrationReply?: boolean;
  editable: boolean;
  sessionIdNative?: string;
  parentExecutionId?: string;
  deliveryId?: string;
  reviewAndFix?: boolean;
  attempt: number;
  leaseToken?: string;
  leaseExpiresAt?: string;
  interruptRequested?: boolean;
  progress: string;
  error?: string;
  retryAt?: string;
  checkpointId?: string;
  reviewedRevision?: string;
}
export interface Artifact extends Entity {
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
  version: number;
}
export interface Checkpoint extends Entity {
  projectId: string;
  sessionId: string;
  revision: string;
  label: string;
  executionId?: string;
}
export interface ReviewVerdict {
  passed: boolean;
  /** Blocking, actionable defects only. Empty for a passing review. */
  findings: string[];
  notes?: string[];
  summary?: string;
  validation?: string[];
}
export interface Delivery extends Entity {
  projectId: string;
  sessionId: string;
  requestedBy: string;
  mode?: "draft_pr" | "merge_main";
  mainRevision?: string;
  conflictPaths?: string[];
  awaitingStep?: "integration" | "repair";
  reviewReused?: boolean;
  commitUrl?: string;
  status:
    | "integrating"
    | "awaiting_input"
    | "reviewing"
    | "repairing"
    | "ready"
    | "draft"
    | "checks"
    | "blocked"
    | "owner_review"
    | "merged"
    | "closed";
  revision?: string;
  reviewedRevision?: string;
  reviewExecutionId?: string;
  findings: string[];
  notes?: string[];
  summary?: string;
  validation?: string[];
  descriptionUpdateRequested?: boolean;
  descriptionError?: string;
  repairs: number;
  maxRepairs: number;
  prUrl?: string;
  prNumber?: number;
  checks?: { name: string; status: string; conclusion?: string }[];
  error?: string;
  lastFeedbackAt?: string;
}
export interface Settings extends Entity {
  providers: Record<Provider, Model>;
  review: Model;
  capacity: number;
}
export interface HarnessModel {
  id: string;
  name: string;
  efforts: Effort[];
}
export interface HarnessCatalog extends Entity {
  harness: Provider;
  version: string;
  models: HarnessModel[];
  checkedAt: string;
  updateError?: string;
}
export interface QuotaWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt?: string;
}
export interface ProviderQuota extends Entity {
  provider: Provider;
  buckets: { id: string; name?: string; windows: QuotaWindow[] }[];
  checkedAt?: string;
  error?: string;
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
}
export interface DocumentRevision extends Entity {
  projectId: string;
  documentId: string;
  name: string;
  content: string;
  version: number;
}
export interface Tables {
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
  meta: Entity & { value: string };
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
  artifacts: Artifact[];
  checkpoints: Checkpoint[];
  executions: Omit<Execution, "leaseToken">[];
  delivery?: Delivery;
  /** Latest agent-maintained summary of the session's changes. */
  summary?: Artifact;
  cursor: number;
}
export interface Job {
  execution: Execution;
  session: Session;
  project: Project;
  environment: Environment;
  messages: Message[];
  artifacts: Artifact[];
  summary?: Artifact;
  delivery?: Delivery;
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
