// Check and signal states shared by operations and hosting platforms.
/** What a check last concluded, after its debounce. */
export type CheckState = "ok" | "degraded" | "down" | "unknown";
/** What the owner sees: a check's state, or why it can't be trusted right now. */
export type SignalState = CheckState | "stale" | "blocked";
