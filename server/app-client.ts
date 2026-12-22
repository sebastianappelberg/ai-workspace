// The worker's typed client for the application's worker API
// (server/protocol.ts appCalls).
import { setTimeout as delay } from "node:timers/promises";
import { DomainError } from "../contract/errors.ts";
import {
  appCalls,
  type AppCalls,
  type Input,
  type Output,
} from "./protocol.ts";

export type AppCall = <K extends keyof AppCalls>(
  name: K,
  ...[input, id]: AppCalls[K]["path"] extends `${string}:id${string}`
    ? [input: Input<AppCalls[K]>, id: string]
    : [input?: Input<AppCalls[K]>]
) => Promise<Output<AppCalls[K]>>;

/**
 * `abandon` ends a call's retries once its result no longer matters; it is
 * asked after each refused connection.
 */
export function createAppClient(
  url: string,
  token: string,
  abandon: (name: keyof AppCalls) => boolean = () => false,
): AppCall {
  return (async (name: keyof AppCalls, input: unknown = {}, id?: string) => {
    const path = appCalls[name].path.replace(
      ":id",
      encodeURIComponent(id ?? ""),
    );
    let r: Response;
    for (let attempt = 0; ; attempt++) {
      try {
        r = await fetch(`${url}/api/worker${path}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(30_000),
        });
        break;
      } catch (error) {
        // A refused connection never reached the application, so it is safe to
        // retry while the application restarts during local development.
        if (
          attempt >= 30 ||
          abandon(name) ||
          (error as { cause?: { code?: string } }).cause?.code !==
            "ECONNREFUSED"
        )
          throw error;
        await delay(500);
      }
    }
    const value = await r.json();
    if (!r.ok)
      throw new DomainError(
        value?.error || `Worker API returned ${r.status}`,
        r.status,
      );
    return value;
  }) as AppCall;
}
