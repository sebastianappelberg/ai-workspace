// Skills: reusable agent instructions the owner keeps in one library and
// turns on per session. Shared by the application, the worker and the UI.
import type { Skill, SkillFile } from "./types.ts";

/** An agent's proposed skill, which the owner saves from the artifact. */
export const skillMime = "application/vnd.workbench.skill+json";
export const skillFormat = "workbench-skill/1";
export const skillLimits = {
  name: 64,
  content: 64_000,
  /** Skills one session can have on at once. */
  active: 20,
  /** Supporting files beside a skill's instructions. */
  files: 20,
  fileContent: 64_000,
  filePath: 200,
};
/** What the UI and agents see of a skill without its instructions. */
export type SkillSummary = Pick<
  Skill,
  "id" | "name" | "version" | "updatedAt"
> & {
  /** The first line of its instructions, to tell skills apart in lists. */
  preview: string;
  fileCount: number;
};
export const skillSummary = (s: Skill): SkillSummary => ({
  id: s.id,
  name: s.name,
  preview: skillPreview(s.content),
  version: s.version,
  updatedAt: s.updatedAt,
  fileCount: s.files?.length ?? 0,
});
/** The first line of text in Markdown instructions, without its markup. */
export function skillPreview(content: string): string {
  const line =
    content
      .split(/\r?\n/)
      .map((l) =>
        l
          .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, "")
          .replace(/[*_`]/g, "")
          .trim(),
      )
      .find((l) => l && !/^(?:-{3,}|={3,})$/.test(l)) ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** A skill's name, typed after `/`: lowercase words joined by hyphens. */
export const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Turns any text into a valid skill name, or "" when nothing is left. */
export function skillName(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, skillLimits.name)
    .replace(/-+$/, "");
}
/**
 * The name field while the owner types: lowercase, with anything else
 * becoming one hyphen. A trailing hyphen stays so the next word can follow;
 * `skillName` tidies it on save.
 */
export function typedSkillName(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, skillLimits.name);
}

/**
 * Why a supporting file's path is unusable, or undefined when it is fine: a
 * relative path of plain segments that stays inside the skill's directory.
 */
export function skillFileProblem(path: string): string | undefined {
  if (!path || path.length > skillLimits.filePath)
    return `File paths need 1 to ${skillLimits.filePath} characters`;
  const segments = path.split("/");
  if (
    segments.some(
      (s) => !s || s === "." || s === ".." || !/^[\w.-]+$/.test(s),
    ) ||
    path.startsWith("/")
  )
    return `Use a relative path of letters, digits, dots, hyphens and underscores: ${path}`;
  if (path.toLowerCase() === "skill.md")
    return "SKILL.md holds the skill's own instructions";
  return undefined;
}

/**
 * Reads a SKILL.md file. Frontmatter is optional; its `name` becomes the
 * skill's name. Other fields, such as the `description` other tools use to
 * decide when a skill applies, are not needed: the owner turns skills on.
 */
export function parseSkillMarkdown(text: string): {
  name?: string;
  content: string;
} {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { content: text.trim() };
  let name: string | undefined;
  for (const raw of match[1].split(/\r?\n/)) {
    const field = /^name:\s*(.*)$/i.exec(raw);
    if (field) name = field[1].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return {
    ...(name && skillName(name) && { name: skillName(name) }),
    content: text.slice(match[0].length).trim(),
  };
}

/** A proposed skill, read from an artifact's JSON. */
export type SkillProposal = {
  name: string;
  content: string;
  files: SkillFile[];
};
export function parseSkillProposal(
  content: string,
): { proposal: SkillProposal } | { error: string } {
  let value: any;
  try {
    value = JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, "").trim());
  } catch {
    return { error: "This skill proposal isn’t valid JSON." };
  }
  if (!value || typeof value !== "object" || value.format !== skillFormat)
    return { error: `This proposal doesn’t use the ${skillFormat} format.` };
  const name = skillName(typeof value.name === "string" ? value.name : ""),
    body = typeof value.content === "string" ? value.content : "";
  if (!name || !body.trim())
    return { error: "A proposed skill needs a name and instructions." };
  const files: SkillFile[] = Array.isArray(value.files)
    ? value.files
        .filter(
          (f: any) =>
            f && typeof f.path === "string" && typeof f.content === "string",
        )
        .map((f: any) => ({ path: f.path, content: f.content }))
    : [];
  const problem = files.map((f) => skillFileProblem(f.path)).find(Boolean);
  if (problem) return { error: problem };
  return { proposal: { name, content: body, files } };
}

/**
 * The `/query` being typed at the caret, if any: a `/` at the start of the
 * text or after whitespace, followed by the query up to the caret, with no
 * second `/` (so paths such as `/repo/x` never match) and nothing but
 * whitespace or the end after the caret.
 */
export function skillTrigger(
  text: string,
  caret: number,
): { query: string; start: number; end: number } | undefined {
  if (caret < 1 || caret > text.length) return undefined;
  if (caret < text.length && !/\s/.test(text[caret])) return undefined;
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  const token = text.slice(start, caret);
  const match = /^\/([A-Za-z0-9-]*)$/.exec(token);
  if (!match) return undefined;
  return { query: match[1].toLowerCase(), start, end: caret };
}
/** The text with the trigger removed, and where the caret goes. */
export function removeTrigger(
  text: string,
  trigger: { start: number; end: number },
): { text: string; caret: number } {
  let start = trigger.start;
  const after = text.slice(trigger.end);
  // "fix /rev" leaves "fix", not "fix ".
  if (start > 0 && text[start - 1] === " " && (!after || after[0] === " "))
    start--;
  return { text: text.slice(0, start) + after, caret: start };
}

/**
 * Skills matching `query`, best first: the name starting with it, then a word
 * of the name, then the name containing it, then the first line of the
 * instructions. Without a query, active skills come first, then recently used
 * ones, then the rest by name.
 */
export function rankSkills<T extends SkillSummary>(
  skills: T[],
  query: string,
  { active = [], recent = [] }: { active?: string[]; recent?: string[] } = {},
): T[] {
  const q = query.trim().toLowerCase().replace(/^\//, "");
  const byName = (a: T, b: T) => a.name.localeCompare(b.name);
  if (!q) {
    const order = (s: T) => {
      const a = active.indexOf(s.id);
      if (a >= 0) return a;
      const r = recent.indexOf(s.id);
      return r >= 0 ? 1000 + r : Infinity;
    };
    return [...skills].sort((a, b) => order(a) - order(b) || byName(a, b));
  }
  const compact = q.replace(/[^a-z0-9]/g, "");
  const score = (s: T) => {
    if (s.name === q) return 0;
    if (s.name.startsWith(q)) return 1;
    if (s.name.split("-").some((w) => w.startsWith(q))) return 2;
    if (s.name.includes(q)) return 3;
    if (compact && s.name.replace(/-/g, "").includes(compact)) return 4;
    if (s.preview.toLowerCase().includes(q)) return 5;
    return Infinity;
  };
  return skills
    .map((s) => ({ s, rank: score(s) }))
    .filter((x) => x.rank < Infinity)
    .sort((a, b) => a.rank - b.rank || byName(a.s, b.s))
    .map((x) => x.s);
}
