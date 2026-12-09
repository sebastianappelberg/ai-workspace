// Shared runner-job identifiers and leased report shapes used across the
// connections schedulers and the top-level jobs dispatcher.
import type {
  JobOperation,
  JobOutput,
} from "../../contract/runner-protocol.ts";

/** An operation's output with the lease it was reported under. */
export type Leased<O extends JobOperation> = {
  [K in O]: { leaseToken: string } & JobOutput<K>;
}[O];
/** An operation's output with its name, for schedulers that run several. */
export type Report<O extends JobOperation> = {
  [K in O]: { kind: K; leaseToken: string } & JobOutput<K>;
}[O];
/** What's checked on a resource of its own: an app, a site. */
export type CheckOperation =
  "key" | "probe" | "health" | "conformance" | "logs" | "queues" | "catalogue";
/** Everything run about one resource. */
export type ResourceOperation = CheckOperation | "deployments" | "build-log";

/** What a job is about; its id is `{kind}:{record id}`. */
export type JobKind =
  | "resource"
  | "connection"
  | "credential"
  | "read"
  | "batch"
  | "passkey"
  | "access";
export const jobId = (kind: JobKind, id: string) => `${kind}:${id}`;
