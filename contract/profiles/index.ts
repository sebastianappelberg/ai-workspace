// Profiles: the fixed sets of operations the core understands, whatever the
// integration behind them. An integration offers one or more, each with the
// operations it implements (contract/integration.ts). A new profile is a core
// change, made only when the core has to act on a result itself.
import { actionsOperations, actionsOutputs } from "./actions.ts";
import { platformOperations, platformOutputs } from "./platform.ts";
import { queuesOperations, queuesOutputs } from "./queues.ts";

export const profileOperations = {
  platform: platformOperations,
  queues: queuesOperations,
  actions: actionsOperations,
};
export type ProfileName = keyof typeof profileOperations;
/** Every profile's output schema, by operation. */
export const profileOutputs = {
  ...platformOutputs,
  ...queuesOutputs,
  ...actionsOutputs,
};
export type ProfileOperation = keyof typeof profileOutputs;
