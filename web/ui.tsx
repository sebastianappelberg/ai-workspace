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
  constructor(
    message: string,
    /** The response's status, or 0 when no response arrived. */
    readonly status: number,
    /** Why an input was refused, field by field, when the server says. */
    readonly fields?: { field?: string; message: string }[],
  ) {
    super(message);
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
 * A response body's JSON, or undefined when the body is empty. A body that
 * stopped arriving is an unreachable workbench, and one that isn't JSON is an
 * unreadable answer: neither passes for an empty one.
 */
export async function readJson(r: Response): Promise<any> {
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
    throw new ApiError(
      "The workbench sent an unreadable answer. Try again.",
      r.status,
    );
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
export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(statusMessage(0), 0);
  }
  // A failed answer that explains nothing itself still says its status.
  const value = await readJson(r).catch((error) => {
    if (r.ok) throw error;
  });
  if (!r.ok)
    throw new ApiError(
      (typeof value?.error === "string" && value.error) ||
        statusMessage(r.status),
      r.status,
      Array.isArray(value?.fields) ? value.fields : undefined,
    );
  return value as T;
}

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
