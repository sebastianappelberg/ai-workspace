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
    readonly status: number,
    /** Why an input was refused, field by field, when the server says. */
    readonly fields?: { field?: string; message: string }[],
  ) {
    super(message);
  }
}
export async function api<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const value = await r.json();
  if (!r.ok)
    throw new ApiError(
      value.error || `Request failed (${r.status})`,
      r.status,
      Array.isArray(value.fields) ? value.fields : undefined,
    );
  return value;
}
