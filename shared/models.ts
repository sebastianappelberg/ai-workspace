import type { Effort, HarnessCatalog, Model } from "./types.ts";
export const efforts: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * The selection with an effort its model accepts, by what the catalogs list:
 * none for a model without effort levels, and a listed one in place of a
 * missing or unsupported one. A model no catalog lists yet stays as it is.
 * A selection that needs no change is returned itself.
 */
export function supportedModel(
  selection: Model,
  catalogs: Pick<HarnessCatalog, "harness" | "models">[],
): Model {
  const { harness, model, effort } = selection;
  const listed = catalogs
    .find((c) => c.harness === harness)
    ?.models.find((m) => m.id === model)?.efforts;
  if (!listed || (effort ? listed.includes(effort) : !listed.length))
    return selection;
  const fallback = listed.includes("high") ? "high" : listed[0];
  return { harness, model, ...(fallback && { effort: fallback }) };
}

/** An override is the whole selection; absence inherits the automation default. */
export const automationModel = (
  action: { model?: Model },
  fallback: Model,
): Model => action.model ?? fallback;

export function modelDisplayName(id: string): string {
  const match = /^claude-([a-z]+)-(\d+(?:-\d+)*?)(?:-\d{8})?(\[1m\])?$/.exec(
    id,
  );
  if (!match) return id;
  const [, family, version, context] = match;
  return `${family[0].toUpperCase()}${family.slice(1)} ${version.replaceAll("-", ".")}${context ? " (1M context)" : ""}`;
}
