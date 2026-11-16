// What every adapter is: the runner's side of one kind of connection. An
// adapter runs operations, each a job the application asked for, and answers
// with the operation's output as `contract/runner-protocol.ts` defines it. It
// never holds a credential itself: the runner hands it what the job names.
import type { EgressOptions } from "../egress.ts";
import type { Vault } from "../vault.ts";
import type { Passkeys } from "../passkeys.ts";
import type { Approved } from "../approvals.ts";
import type {
  JobInputs,
  JobOperation,
  JobOutput,
} from "../../contract/runner-protocol.ts";

export interface Context {
  vault: Vault;
  passkeys: Passkeys;
  egress: EgressOptions;
  /** The vault entry the job names: a connection's token or an app's key. */
  credential?: string;
  /**
   * A write's approval, already checked: the adapter runs these items, with
   * these inputs, and nothing else.
   */
  approval?: Approved;
  /** Reports output as it goes, for an operation such as `apply`. */
  report(output: JobOutput): Promise<void>;
  /** How long to wait before sending a failed request again. */
  retryMs: number;
}
/**
 * Runs one operation. An operation that reports as it goes answers nothing
 * at the end; any other answers its output, and reports its own failures.
 */
export type Handler<O extends JobOperation> = (
  input: JobInputs[O],
  ctx: Context,
) => Promise<JobOutput<O> | void> | JobOutput<O>;
export interface Adapter {
  id: string;
  /** What it signs in with: nothing, the project's key, or a token. */
  auth: "none" | "key" | "token";
  run: { [O in JobOperation]?: Handler<O> };
}
