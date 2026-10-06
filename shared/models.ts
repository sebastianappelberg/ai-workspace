import type { Effort } from "./types.ts";
export const efforts: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export function modelDisplayName(id: string): string {
  const match = /^claude-([a-z]+)-(\d+(?:-\d+)*?)(?:-\d{8})?(\[1m\])?$/.exec(
    id,
  );
  if (!match) return id;
  const [, family, version, context] = match;
  return `${family[0].toUpperCase()}${family.slice(1)} ${version.replaceAll("-", ".")}${context ? " (1M context)" : ""}`;
}
