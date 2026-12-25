import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import type { LucideIcon } from "lucide-react";

/** An icon drawn at the workbench's size and stroke, hidden from assistive technology. */
export function Icon({
  icon: Component,
  className = "",
}: {
  icon: LucideIcon;
  className?: string;
}) {
  return (
    <Component
      className={`ui-icon ${className}`}
      size={20}
      strokeWidth={1.8}
      aria-hidden="true"
      focusable="false"
    />
  );
}
export class ApiError extends Error {
  /** The response's status, or 0 when no response arrived. */
  readonly status: number;
  /** Why an input was refused, field by field, when the server says. */
  readonly fields?: { field?: string; message: string }[];
  constructor(
    message: string,
    status: number,
    fields?: { field?: string; message: string }[],
  ) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}
/**
 * An answer that arrived but could not be read, or was not the snapshot
 * asked for, such as a gateway's page in place of the workbench's JSON.
 * Asking again may well get the real one.
 */
export class UnreadableAnswer extends ApiError {
  constructor(status: number) {
    super("The workbench sent an unreadable answer. Try again.", status);
  }
}
/**
 * Whether a failure means the workbench could not answer at all: no response
 * reached the browser, or the proxy in front of it answered for it while the
 * application restarts.
 */
export function unreachable(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.status === 0 || (error.status >= 502 && error.status <= 504))
  );
}
/**
 * Whether a failure may pass if the read is simply tried again: an
 * unreachable workbench, a server error, a request it asked to slow down or
 * one that timed out on the way (408).
 */
export function transient(error: unknown) {
  return (
    unreachable(error) ||
    error instanceof UnreadableAnswer ||
    (error instanceof ApiError &&
      (error.status >= 500 || error.status === 429 || error.status === 408))
  );
}
/**
 * A response body's JSON, or undefined when the body is empty. A body that
 * stopped arriving is an unreachable workbench, and one that isn't JSON is an
 * unreadable answer: neither passes for an empty one.
 */
export async function readJson(r: Response): Promise<unknown> {
  let text: string;
  try {
    text = await r.text();
  } catch {
    throw new ApiError(statusMessage(0), 0);
  }
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new UnreadableAnswer(r.status);
  }
}
/** What to tell the owner about a failed response that explains nothing itself. */
export function statusMessage(status: number) {
  if (status === 0) return "Can't reach the workbench. Check your connection.";
  if (status >= 502 && status <= 504)
    return "The workbench is restarting. It will reconnect shortly.";
  if (status === 401) return "Your sign-in has expired. Sign in again.";
  if (status === 403) return "You don't have access to this.";
  if (status === 404) return "Not found.";
  if (status === 429) return "Too many requests. Try again shortly.";
  if (status >= 500) return `The workbench failed to answer (${status}).`;
  return `Request failed (${status}).`;
}
/**
 * Calls the workbench with a JSON body, or a file (a Blob) sent as itself.
 * With a deadline, an answer that has not fully arrived by then, headers and
 * body alike, is abandoned as an unreachable workbench, so a stalled read
 * reaches its caller's retry instead of waiting forever.
 */
export async function api<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
  { deadline }: { deadline?: number } = {},
): Promise<T> {
  const abort = deadline ? new AbortController() : undefined,
    timer = abort && setTimeout(() => abort.abort(), deadline);
  try {
    let r: Response;
    try {
      r = await fetch(`/api${path}`, {
        method,
        headers:
          body instanceof Blob
            ? { "Content-Type": body.type || "text/plain" }
            : body
              ? { "Content-Type": "application/json" }
              : undefined,
        body:
          body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
        signal: abort?.signal,
      });
    } catch {
      throw new ApiError(statusMessage(0), 0);
    }
    // A failed answer that explains nothing itself still says its status.
    const value = await readJson(r).catch((error) => {
      if (r.ok) throw error;
    });
    if (!r.ok) {
      const errBody =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as {
              error?: unknown;
              fields?: { field?: string; message: string }[];
            })
          : undefined;
      throw new ApiError(
        (typeof errBody?.error === "string" && errBody.error) ||
          statusMessage(r.status),
        r.status,
        Array.isArray(errBody?.fields) ? errBody.fields : undefined,
      );
    }
    return value as T;
  } finally {
    clearTimeout(timer);
  }
}
/** How long an automatic read may take before it is retried. */
export const readDeadline = 30_000;

/** A native select with the workbench chevron, so it looks the same in every
 *  browser instead of using each platform's own arrow. */
export function Select({ className = "", ...props }: ComponentProps<"select">) {
  return (
    <span className={`select ${className}`}>
      <select {...props} />
      <Icon icon={ChevronDown} />
    </span>
  );
}
