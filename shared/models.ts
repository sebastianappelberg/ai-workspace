import type {
  Effort,
  HarnessCatalog,
  HarnessModel,
  RunRole,
  Settings,
  SettingsRole,
} from "./types";

export type Harness = Settings["roles"]["planning"]["harness"];
/** The Settings role that configures a run role. */
export const settingsRole = (role: RunRole): SettingsRole =>
  role === "plan_review" || role === "code_review"
    ? "review"
    : role === "implementation"
      ? "implementation"
      : role === "conversation"
        ? "conversation"
        : "planning";

export const efforts: Effort[] = ["low", "medium", "high", "xhigh", "max"];
export const effortNames: Record<Effort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

// Claude Code has no model listing. Its aliases always resolve to the newest
// model of that family in the installed CLI; runs record the resolved model.
const claudeModels: [string, string][] = [
  ["fable", "Latest Fable"],
  ["opus", "Latest Opus"],
  ["sonnet", "Latest Sonnet"],
  ["haiku", "Latest Haiku"],
  ["claude-fable-5-1", "Claude Fable 5.1"],
  ["claude-opus-5-5", "Claude Opus 5.5"],
  ["claude-sonnet-5", "Claude Sonnet 5"],
  ["claude-haiku-4-5-20251001", "Claude Haiku 4.5"],
];
export const claudeCatalog = (supported: Effort[] = efforts): HarnessModel[] =>
  claudeModels.map(([id, name]) => ({ id, name, efforts: supported }));

// Used until the worker reports the catalog of the harness it actually runs.
export const fallbackModels: Record<Harness, HarnessModel[]> = {
  codex: [
    ["gpt-6-astra", "GPT-6-Astra"],
    ["gpt-6-sol", "GPT-6-Sol"],
    ["gpt-6-luna", "GPT-6-Luna"],
    ["gpt-5.6-sol", "GPT-5.6-Sol"],
    ["gpt-5.6-terra", "GPT-5.6-Terra"],
    ["gpt-5.6-luna", "GPT-5.6-Luna"],
    ["gpt-5.5", "GPT-5.5"],
  ].map(([id, name]) => ({ id, name, efforts })),
  claude: claudeCatalog(),
};

export function harnessModels(
  harness: Harness,
  catalogs: HarnessCatalog[] = [],
): HarnessModel[] {
  const reported = catalogs.find((catalog) => catalog.harness === harness);
  return reported?.models.length ? reported.models : fallbackModels[harness];
}
