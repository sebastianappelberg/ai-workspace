// Snippets (shared/snippets.ts): the owner's reusable text, used as {{Name}}
// in project instructions, automation instructions and messages, and filled
// in when that text is used: project instructions when a turn is claimed
// (Domain.claim), a message when it is stored (Domain.message, which also
// covers an automation's run, since its instructions start its session).
// Filled-in text must still fit the limit of the field it is in, so a change
// to a snippet is checked against every place that uses it.
import { z } from "zod";
import { entity, type Store } from "./store.ts";
import { ensure } from "../contract/errors.ts";
import {
  fillSnippets,
  renameSnippet,
  snippetKey,
  snippetLimits,
  snippetNameForbidden,
  snippetPreview,
  usesSnippet,
} from "../shared/snippets.ts";
import type {
  Snippet,
  SnippetName,
  SnippetUse,
  SnippetView,
} from "../shared/types.ts";

const name = z
  .string()
  .trim()
  .min(1, "Give the snippet a name")
  .max(snippetLimits.name)
  .refine(
    (v) => !snippetNameForbidden.test(v),
    "A snippet name can't hold braces or line breaks",
  );
const text = z
  .string()
  .trim()
  .min(1, "Give the snippet some text")
  .max(snippetLimits.text);
export const snippetCreateSchema = z.object({ name, text }).strict();
export const snippetPatchSchema = z
  .object({ name: name.optional(), text: text.optional() })
  .strict();
export type SnippetCreate = z.input<typeof snippetCreateSchema>;
export type SnippetPatch = z.input<typeof snippetPatchSchema>;

/** The most each field may hold once its snippets are filled in. */
export const filledLimits = {
  project: 100_000,
  automation: 20_000,
  message: 100_000,
} as const;

/** The text with the owner's snippets filled in. */
export function fill(store: Store, owner: string, value: string) {
  if (!value.includes("{{")) return value;
  return fillSnippets(value, store.all("snippets", { ownerId: owner }));
}
/** Refuses text that would be too long once its snippets are filled in. */
export function ensureFits(
  store: Store,
  owner: string,
  value: string,
  max: number,
  what: string,
) {
  const filled = fill(store, owner, value);
  ensure(
    filled.length <= max,
    `${what} would be ${filled.length.toLocaleString("en")} characters with snippets filled in; the most is ${max.toLocaleString("en")}`,
  );
  return filled;
}

export function createSnippets(store: Store) {
  const own = (owner: string) =>
    store
      .all("snippets", { ownerId: owner })
      .sort((a, b) => a.name.localeCompare(b.name));
  /** Where a name is used: archived projects too, since they can come back. */
  function usedIn(owner: string, snippetName: string): SnippetUse {
    return {
      projects: store
        .all("projects", { ownerId: owner })
        .filter((p) => usesSnippet(p.instructions ?? "", snippetName))
        .map((p) => ({ id: p.id, name: p.name })),
      automations: store
        .all("automations", { ownerId: owner })
        .filter((a) => usesSnippet(a.action.prompt, snippetName))
        .map((a) => ({ id: a.id, name: a.name, projectId: a.projectId })),
    };
  }
  const inUse = (u: SnippetUse) => u.projects.length + u.automations.length > 0;
  function get(owner: string, id: string) {
    const s = store.get("snippets", id);
    ensure(s && s.ownerId === owner, "Snippet not found", 404);
    return s;
  }
  const view = (s: Snippet): SnippetView => ({
    ...s,
    usedIn: usedIn(s.ownerId, s.name),
  });
  function list(owner: string) {
    return own(owner).map(view);
  }
  /** Names for completion: no text, so the state stays small. */
  function names(owner: string): SnippetName[] {
    return own(owner).map((s) => ({
      id: s.id,
      name: s.name,
      preview: snippetPreview(s.text),
    }));
  }
  /** Names are unique without case, and a snippet's text holds no other. */
  function check(
    owner: string,
    value: { name: string; text: string },
    id?: string,
  ) {
    const others = own(owner).filter((s) => s.id !== id);
    ensure(
      !others.some((s) => snippetKey(s.name) === snippetKey(value.name)),
      `There is already a snippet named “${value.name}”`,
      409,
    );
    const nested = [...others, value].find((s) =>
      usesSnippet(value.text, s.name),
    );
    ensure(
      !nested,
      `Snippets can't contain other snippets: remove {{${nested?.name}}} from the text`,
    );
  }
  /** Every place that uses the name still fits its limit once filled in. */
  function fits(owner: string, snippetName: string) {
    const used = usedIn(owner, snippetName);
    for (const ref of used.projects) {
      const p = store.require("projects", ref.id);
      ensureFits(
        store,
        owner,
        p.instructions,
        filledLimits.project,
        `The instructions of ${p.name}`,
      );
    }
    for (const ref of used.automations) {
      const a = store.require("automations", ref.id);
      ensureFits(
        store,
        owner,
        a.action.prompt,
        filledLimits.automation,
        `The instructions of automation “${a.name}”`,
      );
    }
  }
  function changed(s: Snippet) {
    store.event("snippet.updated", { id: s.id });
  }
  function create(owner: string, input: SnippetCreate) {
    const b = snippetCreateSchema.parse(input);
    check(owner, b);
    return store.transaction(() => {
      const s = store.put("snippets", { ...entity(), ownerId: owner, ...b });
      // Text that already said {{Name}} uses it from now on.
      fits(owner, s.name);
      changed(s);
      return view(s);
    });
  }
  /** Renaming rewrites every {{Name}} that used it, in the same change. */
  function update(owner: string, id: string, input: SnippetPatch) {
    const b = snippetPatchSchema.parse(input);
    const before = get(owner, id);
    const next = { ...before, ...b };
    check(owner, next, id);
    return store.transaction(() => {
      if (next.name !== before.name) {
        const used = usedIn(owner, before.name);
        for (const ref of used.projects) {
          const p = store.require("projects", ref.id);
          store.put("projects", {
            ...p,
            instructions: renameSnippet(p.instructions, before.name, next.name),
          });
          store.event("project.updated", { id: p.id }, p.id);
        }
        for (const ref of used.automations) {
          const a = store.require("automations", ref.id);
          store.put("automations", {
            ...a,
            action: {
              ...a.action,
              prompt: renameSnippet(a.action.prompt, before.name, next.name),
            },
          });
          store.event("automation.updated", { id: a.id }, a.projectId);
        }
      }
      const s = store.put("snippets", next);
      fits(owner, s.name);
      changed(s);
      return view(s);
    });
  }
  /** A snippet in use stays: removing it would leave {{Name}} behind. */
  function remove(owner: string, id: string) {
    const s = get(owner, id);
    const used = usedIn(owner, s.name);
    ensure(
      !inUse(used),
      `“${s.name}” is used in ${[
        ...used.projects.map((p) => `the instructions of ${p.name}`),
        ...used.automations.map((a) => `automation “${a.name}”`),
      ].join(", ")}; take it out there first`,
      409,
    );
    return store.transaction(() => {
      store.remove("snippets", s.id);
      changed(s);
      return { id: s.id, deleted: true };
    });
  }
  return { list, names, get, create, update, remove, usedIn, inUse };
}
export type Snippets = ReturnType<typeof createSnippets>;
