import type { UntrustedPart } from "../../shared/signals.ts";
import type {
  ActivityKind,
  Artifact,
  CheckpointUpdate,
  Delivery,
  ExecutionContext,
  Message,
  Model,
  Origin,
  TokenUsage,
  TurnMode,
} from "../../shared/types.ts";
import type { settleVerdict } from "../../shared/review.ts";
import type { PublicationUpdate } from "../delivery-machine.ts";
import type { Completion } from "../protocol.ts";
import type { entity } from "../store.ts";

/** What the Workspace's ask does for a run without a project of its own. */
export type AskWorkspace = (
  owner: string,
  b: {
    content: string;
    requestId: string;
    mode?: TurnMode;
    model?: Model;
    origin?: Origin;
    untrusted?: UntrustedPart[];
  },
) => { sessionId: string };

export interface CreateSessionInput {
  projectId: string;
  sourceId?: string;
  prompt: string;
  model?: Model;
  reviewModel?: Model;
  readOnly?: boolean;
  mode?: TurnMode;
  intent?: Message["intent"];
  requestId: string;
  /** Who starts it, when not the owner: then `intent` is required. */
  origin?: Origin;
  focus?: { sessionId: string };
  /** Outside text its first turn is about, kept apart from the prompt. */
  untrusted?: UntrustedPart[];
  /** Files for its first turn, with base64 content. */
  attachments?: { name: string; mime: string; content: string }[];
  /** The owner typed the prompt (Message `typed`). */
  typed?: boolean;
  /** Starts it as a sub-session of this session of the same project. */
  parentId?: string;
  /** The parent's agent wrote the prompt (Message `fromSession`). */
  fromSession?: { sessionId: string };
}

export interface MessageInput {
  content: string;
  attachments: string[];
  requestId: string;
  intent?: Message["intent"];
  mode?: TurnMode;
  /** Who sent it, when not the owner: then `intent` is required. */
  origin?: Origin;
  /** Asked from another session: the one the owner was viewing. */
  focus?: { sessionId: string };
  /** Outside text the turn is about, given to the agent apart from `content`. */
  untrusted?: UntrustedPart[];
  /** Sent from an archived session's message box: restores it first. */
  restore?: boolean;
  /** The owner typed it (Message `typed`). */
  typed?: boolean;
  /** Another session's agent wrote it (Message `fromSession`). */
  fromSession?: { sessionId: string };
}

export type ArtifactInput = Omit<
  Artifact,
  | keyof ReturnType<typeof entity>
  | "artifactId"
  | "projectId"
  | "sessionId"
  | "version"
> & { artifactId?: string };

export interface CheckpointInput {
  revision: string;
  label: string;
  executionId?: string;
  baseRevision?: string;
  update?: CheckpointUpdate;
}

export interface ActivityInput {
  kind: ActivityKind;
  title: string;
  detail?: string;
}

export interface CompleteResult {
  status: "succeeded" | "failed" | "paused";
  output: string;
  sessionId?: string;
  actualModel?: string;
  error?: string;
  retryAt?: string;
  resetAt?: string;
  revision?: string;
  differs?: boolean;
  /** As the worker sent it, before `settleVerdict`; items may be missing. */
  review?: Parameters<typeof settleVerdict>[0];
  question?: boolean;
  mainRevision?: string;
  conflictPaths?: string[];
  reusedReviewId?: string;
  reviewCarried?: boolean;
  tests?: Completion["tests"];
  usage?: TokenUsage;
  context?: ExecutionContext;
}

export type DeliveryUpdateInput = PublicationUpdate & Partial<Delivery>;

export interface DeliveryFeedbackInput {
  content: string;
  checks?: Delivery["checks"];
  at?: string;
}
