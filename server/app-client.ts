// The worker's typed client for the application's worker API
// (server/protocol.ts appCalls).
import { createWriteStream, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { DomainError } from "../contract/errors.ts";
import {
  appCalls,
  artifactContentCall,
  type AppCalls,
  type Input,
  type Output,
} from "./protocol.ts";

export type ArtifactDownloader = (
  executionId: string,
  leaseToken: string,
  artifactId: string,
  destination: string,
) => Promise<void>;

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

/**
 * Streams a binary artifact's decoded bytes directly to `destination`, retrying
 * refused connections while the application restarts.
 */
export function createArtifactDownloader(
  url: string,
  token: string,
  abandon: () => boolean = () => false,
): ArtifactDownloader {
  return async (executionId, leaseToken, artifactId, destination) => {
    const path = artifactContentCall.path.replace(
      ":id",
      encodeURIComponent(executionId),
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
          body: JSON.stringify({ leaseToken, id: artifactId }),
          signal: AbortSignal.timeout(30_000),
        });
        break;
      } catch (error) {
        if (
          attempt >= 30 ||
          abandon() ||
          (error as { cause?: { code?: string } }).cause?.code !==
            "ECONNREFUSED"
        )
          throw error;
        await delay(500);
      }
    }
    if (!r.ok) {
      let message = `Worker API returned ${r.status}`;
      try {
        const value = await r.json();
        if (value?.error) message = value.error;
      } catch {
        // Keep the HTTP status message if the error body is not JSON.
      }
      throw new DomainError(message, r.status);
    }
    if (!r.body) {
      writeFileSync(destination, Buffer.alloc(0), { mode: 0o644 });
      return;
    }
    await pipeline(
      Readable.fromWeb(r.body as unknown as WebReadableStream<Uint8Array>),
      createWriteStream(destination, { mode: 0o644 }),
    );
  };
}
