import type { Session, Environment } from "../shared/types.ts";
import { DomainError } from "./domain.ts";
export interface Gateway {
  call(
    operation: string,
    session: Session,
    environment: Environment,
    input?: unknown,
  ): Promise<any>;
}
export class WorkerGateway implements Gateway {
  constructor(
    public url: string,
    private token: string,
  ) {}
  async call(
    operation: string,
    session: Session,
    environment: Environment,
    input: unknown = {},
  ) {
    let r: Response;
    try {
      r = await fetch(`${this.url}/rpc`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ operation, session, environment, input }),
        signal: AbortSignal.timeout(
          // Preparation and refresh may run setup or build commands; a
          // proof also runs the test command.
          operation === "prove"
            ? 1_800_000
            : ["prepare", "prepare-manual", "refresh"].includes(operation)
              ? 600_000
              : 120_000,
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
    return value;
  }
}
