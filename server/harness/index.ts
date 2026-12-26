// Every harness the worker can run, by id. Worker modules ask this registry
// instead of branching on a harness's name.
import { harnessIds, type HarnessId } from "../../shared/harnesses.ts";
import type { HarnessAdapter } from "./common.ts";
import { codex } from "./codex.ts";
import { claude } from "./claude.ts";
import { agy } from "./antigravity.ts";

export const harnesses: Record<HarnessId, HarnessAdapter> = {
  codex,
  claude,
  antigravity: agy,
};

/** The adapter for a known harness id, or undefined for any other value. */
export const adapterOf = (id: unknown): HarnessAdapter | undefined =>
  typeof id === "string" && Object.hasOwn(harnesses, id)
    ? harnesses[id as HarnessId]
    : undefined;

/** The adapters in the shared list's order. */
export const adapters = () => harnessIds.map((id) => harnesses[id]);

/** `-e` arguments pointing every harness at its directory in /home/agent. */
export const harnessEnvArgs = () =>
  adapters().flatMap((a) =>
    Object.entries(a.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
  );

export type {
  ActivityEntry,
  Auth,
  ConversationMeasure,
  ConversationRunUsage,
  CredentialRule,
  HarnessAdapter,
  MeterState,
  Release,
  RunSpec,
  StreamEvent,
  Tokens,
  Turn,
} from "./common.ts";
export { asRecord, firstLine, withRequests } from "./common.ts";
// Parsers the tests and older callers reach by name.
export {
  codexConversation,
  codexConversationReader,
  codexDelegationArgs,
  codexRolloutUsage,
  codexRolloutUsageReader,
} from "./codex.ts";
export {
  agyLogin,
  agyRelease,
  agyTokens,
  parseAgyModels,
} from "./antigravity.ts";
export {
  claudeCatalogProbe,
  claudeConversation,
  claudeConversationReader,
  parseClaudeModels,
} from "./claude.ts";
