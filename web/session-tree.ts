// Sessions as the sidebar lists them: each sub-session right under its parent,
// oldest first, one level of indentation per level.
import type { Session } from "../shared/types.ts";

export function sessionTree<
  S extends Pick<Session, "id" | "parentId" | "createdAt">,
>(sessions: S[]): { session: S; depth: number }[] {
  const listed = new Set(sessions.map((s) => s.id));
  const children = new Map<string, S[]>();
  for (const s of sessions)
    if (s.parentId && listed.has(s.parentId))
      children.set(s.parentId, [...(children.get(s.parentId) ?? []), s]);
  const rows: { session: S; depth: number }[] = [];
  const add = (s: S, depth: number) => {
    rows.push({ session: s, depth });
    for (const c of (children.get(s.id) ?? []).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    ))
      add(c, depth + 1);
  };
  // A sub-session whose parent isn't listed (archived) stands on its own.
  for (const s of sessions)
    if (!s.parentId || !listed.has(s.parentId)) add(s, 0);
  return rows;
}

/**
 * The rows the sidebar shows when the owner folded some subtrees: each folded
 * session keeps its row and carries what it hides, so its count and any
 * attention its sub-sessions need still show.
 */
export function foldTree<S extends Pick<Session, "id">>(
  rows: { session: S; depth: number }[],
  folded: ReadonlySet<string>,
): { session: S; depth: number; children: number; hidden?: S[] }[] {
  const shown: { session: S; depth: number; children: number; hidden?: S[] }[] =
    [];
  let fold: (typeof shown)[number] | undefined;
  rows.forEach((row, i) => {
    if (fold && row.depth > fold.depth) {
      fold.hidden!.push(row.session);
      return;
    }
    fold = undefined;
    const children = rows.slice(i + 1).findIndex((r) => r.depth <= row.depth);
    const below = children === -1 ? rows.length - i - 1 : children;
    const value = {
      ...row,
      children: below,
      ...(below && folded.has(row.session.id) && { hidden: [] as S[] }),
    };
    shown.push(value);
    if (value.hidden) fold = value;
  });
  return shown;
}
