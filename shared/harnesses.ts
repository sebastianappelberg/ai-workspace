// The native agent harnesses the workbench runs, and what the application and
// the UI need to know about each. Everything a harness does in the worker is
// its adapter in server/harness/.
export const harnessIds = ["codex", "claude", "antigravity"] as const;
export type HarnessId = (typeof harnessIds)[number];

export interface HarnessInfo {
  /** The subscription and provider, as the owner sees it. */
  name: string;
  /** The command-line product in the agent image. */
  product: string;
  /** The variable that sets the provider's initial default model. */
  modelEnv: string;
  /** The catalog model offered first when no model is chosen yet. */
  preferredModel?: string;
  /** Refuses a run with an effort its model lacks, and picks a default when
   * given none, so only an effort the catalog confirms is passed. */
  strictEffort?: boolean;
  /** Names the quota that stands for the provider when it reports several and
   * none is its own, such as one per model group. */
  mainQuota?: string;
}

export const harnessInfo: Record<HarnessId, HarnessInfo> = {
  codex: { name: "Codex", product: "Codex", modelEnv: "CODEX_MODEL" },
  claude: {
    name: "Claude",
    product: "Claude Code",
    modelEnv: "CLAUDE_MODEL",
    preferredModel: "opus",
  },
  antigravity: {
    name: "Antigravity",
    product: "Antigravity CLI",
    modelEnv: "AGY_MODEL",
    preferredModel: "gemini-4-hydrogen",
    strictEffort: true,
    mainQuota: "gemini",
  },
};

export const isHarness = (value: unknown): value is HarnessId =>
  (harnessIds as readonly unknown[]).includes(value);

/** A record with one entry per harness. */
export const perHarness = <T>(make: (id: HarnessId) => T) =>
  Object.fromEntries(harnessIds.map((id) => [id, make(id)])) as Record<
    HarnessId,
    T
  >;
