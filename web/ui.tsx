import type { ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import type { LucideIcon } from "lucide-react";

export {
  ApiError,
  UnreadableAnswer,
  unreachable,
  transient,
  readJson,
  statusMessage,
  api,
  readDeadline,
} from "./api.ts";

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
