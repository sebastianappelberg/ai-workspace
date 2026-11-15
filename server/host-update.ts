// The owner's Update now button on a hosted installation. The application has
// no privileges, so it only leaves a file in its own data directory:
// deploy/ai-workspace-update.path starts deploy/update.sh as root when the file
// appears. The file holds nothing, so all it can ask for is an update to main.
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Config } from "./auth.ts";
import { ensure } from "../contract/errors.ts";

const paused = (config: Config) =>
  existsSync(resolve(config.dataDir, "updates-paused"));
const requestFile = (config: Config) =>
  resolve(config.dataDir, "update-requested");

/** What the button shows; nothing on an installation that updates another way. */
export function hostStatus(config: Config) {
  if (!config.hostUpdates) return undefined;
  return {
    revision: config.hostRevision,
    paused: paused(config),
    requested: existsSync(requestFile(config)),
  };
}

export function requestHostUpdate(config: Config) {
  ensure(config.hostUpdates, "This installation does not update this way", 404);
  ensure(!paused(config), "Updates are paused on this installation", 409);
  writeFileSync(requestFile(config), "", { mode: 0o600 });
}
