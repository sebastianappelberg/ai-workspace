import { z } from "zod";
import { ensure } from "../domain.ts";
import { definitionSchema } from "../validation.ts";
import { DomainError } from "../../contract/errors.ts";
import type { Tables } from "../../shared/types.ts";
import { digest, projectUpdate, type WorkspaceHelpers } from "./shared.ts";

type ProjectDoc = { id?: string; name: string; content: string };

interface ProjectView {
  name: string;
  instructions: string;
  documents: ProjectDoc[];
  sources: unknown[];
  definition: Record<string, unknown>;
  [key: string]: unknown;
}

// An update_project proposal's parts: "definition.<key>", "document:<id>",
// "new document:<name>", or a whole field. A value read from the project
// view `current` gives, or from the proposal's input; null when absent.
// Several documents under a new document's name match neither its value
// nor its absence, so the proposal is stale.
function partValue(v: Record<string, unknown>, key: string) {
  if (key.startsWith("definition.")) {
    const def = v.definition as Record<string, unknown> | undefined;
    return def?.[key.slice(11)] ?? null;
  }
  if (!key.includes(":")) return v[key] ?? null;
  const id = key.slice(key.indexOf(":") + 1);
  const docsList = Array.isArray(v.documents)
    ? (v.documents as ProjectDoc[])
    : [];
  const ds = docsList
    .filter((x) => (key.startsWith("new ") ? x.name === id : x.id === id))
    .map((d) => ({ name: d.name, content: d.content }));
  return ds.length > 1 ? ds : (ds[0] ?? null);
}

export function createProposalParts(helpers: WorkspaceHelpers) {
  const { current } = helpers;

  const projectView = (owner: string, id: string): ProjectView =>
    current(owner, {
      kind: "project",
      id,
      fields: {},
    }) as unknown as ProjectView;

  /** What an update_project proposal changes: each part, as a key. */
  function projectParts(
    owner: string,
    raw: Record<string, unknown>,
    b: z.output<typeof projectUpdate>,
  ) {
    const p = projectView(owner, b.projectId);
    const keys = ["name", "instructions", "sources"].filter((k) => k in b);
    const rawDef =
      raw.definition && typeof raw.definition === "object"
        ? (raw.definition as Record<string, unknown>)
        : {};
    const removed = Array.isArray(raw.removeDefinitionFields)
      ? (raw.removeDefinitionFields as string[])
      : [];
    for (const k of [...Object.keys(rawDef), ...removed])
      keys.push(`definition.${k}`);
    if (b.documents) {
      const ids = b.documents.map((d) => d.id);
      ensure(
        new Set(ids).size === ids.length,
        "Document identifiers must be unique",
      );
      // A reorder, or a new document sharing a name, keeps the whole list.
      const kept = p.documents.filter((d) => ids.includes(d.id));
      const all: ProjectDoc[] = [...p.documents, ...b.documents];
      if (
        kept.map((d) => d.id).join() !==
          ids
            .filter((id): id is string => !!id && kept.some((d) => d.id === id))
            .join() ||
        b.documents.some(
          (d) =>
            !kept.some((x) => x.id === d.id) &&
            all.some((x) => x.id !== d.id && x.name === d.name),
        )
      )
        keys.push("documents");
      else {
        for (const d of b.documents) {
          const known = p.documents.find((x) => x.id === d.id);
          if (!known) keys.push(`new document:${d.name}`);
          else if (known.name !== d.name || known.content !== d.content)
            keys.push(`document:${d.id}`);
        }
        for (const d of p.documents)
          if (d.id && !ids.includes(d.id)) keys.push(`document:${d.id}`);
      }
    }
    return Object.fromEntries(keys.map((k) => [k, digest(partValue(p, k))]));
  }

  /**
   * What Apply writes: the input, or for a proposal with parts, its parts
   * over the project as it is now. Untouched definition keys and documents
   * keep their current values and places; new documents are appended.
   */
  function proposalWrite(
    owner: string,
    p: Tables["proposals"],
  ): Record<string, unknown> {
    if (!p.parts) return p.input;
    const b = p.input as z.output<typeof projectUpdate>;
    const v = projectView(owner, b.projectId);
    const out: Record<string, unknown> = { ...b };
    if (b.definition) {
      const defInput = b.definition as Record<string, unknown>;
      const definition: Record<string, unknown> = { ...v.definition };
      for (const key of Object.keys(p.parts))
        if (key.startsWith("definition.")) {
          const k = key.slice(11);
          if (k in defInput) definition[k] = defInput[k];
          else delete definition[k];
        }
      out.definition = definitionSchema.parse(definition);
    }
    if (b.documents && !p.parts.documents) {
      let documents: ProjectDoc[] = [...v.documents];
      for (const key of Object.keys(p.parts)) {
        const id = key.slice(key.indexOf(":") + 1);
        if (key.startsWith("document:")) {
          const d = b.documents.find((x) => x.id === id);
          documents = d
            ? documents.map((x) => (x.id === id ? d : x))
            : documents.filter((x) => x.id !== id);
        } else if (
          key.startsWith("new document:") &&
          !documents.some((x) => x.name === id)
        ) {
          const added = b.documents.find((x) => x.name === id);
          if (added) documents = [...documents, added];
        }
      }
      out.documents = documents;
    }
    return out;
  }

  function projectPartsTarget(
    owner: string,
    p: Tables["proposals"],
  ): "pending" | "stale" | "in_effect" {
    const v = projectView(owner, p.input.projectId as string);
    let open = false;
    for (const [key, hash] of Object.entries(p.parts!)) {
      const value = digest(partValue(v, key));
      if (value === digest(partValue(p.input, key))) continue;
      if (value !== hash) return "stale";
      open = true;
    }
    if (!open) return "in_effect";
    try {
      const w = projectUpdate.parse(proposalWrite(owner, p));
      const ids = (w.documents ?? []).map((d) => d.id);
      return new Set(ids).size === ids.length ? "pending" : "stale";
    } catch (e) {
      if (e instanceof z.ZodError || e instanceof DomainError) return "stale";
      throw e;
    }
  }

  return { projectParts, proposalWrite, projectPartsTarget };
}
