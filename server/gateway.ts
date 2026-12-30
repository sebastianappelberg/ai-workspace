import type {
  Session,
  Environment,
  HarnessLoginState,
  Project,
  Provider,
  QuotaResetOutcome,
} from "../shared/types.ts";
import { DomainError } from "../contract/errors.ts";
/** How it ended and, once the worker asked the provider, when. */
export interface QuotaResetAnswer {
  outcome: QuotaResetOutcome;
  doneAt?: string;
}
/**
 * Short environment calls to the worker (server/protocol.ts workerCalls). The
 * worker acts on the records sent with each call; the application has already
 * checked who may make it. Long work runs as claimed operations instead.
 */
export interface Gateway {
  call(
    operation: string,
    session: Session,
    environment: Environment,
    input?: unknown,
    project?: Project,
  ): Promise<unknown>;
  /** Starts, answers or cancels a subscription sign-in on the worker. */
  login?(input: {
    action: "start" | "input" | "cancel";
    harness: Provider;
    code?: string;
  }): Promise<HarnessLoginState | { ok: true }>;
  /** Uses one banked quota reset on the worker; never throws. */
  useReset?(input: {
    provider: Provider;
    requestId: string;
    ref?: string;
    login: string;
    /** From when on it must not reach the provider, in milliseconds. */
    sendBefore: number;
  }): Promise<QuotaResetAnswer>;
}
export class WorkerGateway implements Gateway {
  url: string;
  private token: string;
  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }
  async call(
    operation: string,
    session: Session,
    environment: Environment,
    input: unknown = {},
    project?: Project,
  ) {
    let r: Response;
    try {
      r = await fetch(`${this.url}/rpc`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation,
          session,
          environment,
          project,
          input,
        }),
        signal: AbortSignal.timeout(
          // Starting the runtime for manual editing, and rebuilding the
          // preview after a manual change, can run setup or build commands.
          ["prepare-manual", "refresh"].includes(operation) ? 600_000 : 120_000,
        ),
      });
    } catch {
      throw new DomainError(
        "Environment worker is unavailable. Start the worker, then retry.",
        503,
      );
    }
    const value = await r.json();
    if (!r.ok)
      throw new DomainError(
        value.error || "Environment operation failed",
        r.status,
      );
    return value as HarnessLoginState | { ok: true };
  }
  async login(
    input: NonNullable<Parameters<NonNullable<Gateway["login"]>>[0]>,
  ) {
    let r: Response;
    try {
      r = await fetch(`${this.url}/logins`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new DomainError(
        "The agent worker is unavailable. Start it, then sign in again.",
        503,
      );
    }
    const value = await r.json();
    if (!r.ok) throw new DomainError(value.error || "Sign-in failed", r.status);
    return value as HarnessLoginState | { ok: true };
  }
  async useReset(
    input: Parameters<NonNullable<Gateway["useReset"]>>[0],
  ): Promise<QuotaResetAnswer> {
    try {
      const r = await fetch(`${this.url}/quota-resets`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(120_000),
      });
      // The worker refuses only before it asks the provider.
      if (!r.ok) return { outcome: "not_sent" };
      return (await r.json()) as QuotaResetAnswer;
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause;
      return {
        outcome: cause?.code === "ECONNREFUSED" ? "not_sent" : "unclear",
      };
    }
  }
}
