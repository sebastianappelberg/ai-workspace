// How the owner controls updates of the installation itself. The application
// has no privileges, so it only leaves files in its own data directory, and
// deploy/update.sh (as root, on a host) or scripts/local.ts (the local
// launcher) look only at whether they exist. So all it can choose is between
// this repository's main and its release tags, and when to install.
import {
  existsSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { Config } from "./auth.ts";
import { ensure } from "../contract/errors.ts";

/** Present: follow release tags. Absent, as on every older installation: main. */
export const followReleasesFile = "follow-releases";
/** Present: install only when asked. Absent: install updates by itself. */
export const manualUpdatesFile = "manual-updates";
export const updateRequestFile = "update-requested";
/** What the local launcher runs; a host's release has its own files for it. */
export const runningRevisionFile = "running-revision";
export const runningVersionFile = "running-version";

type Installation = Pick<Config, "dataDir">;
const has = (config: Installation, file: string) =>
  existsSync(resolve(config.dataDir, file));
export const followsReleases = (config: Installation) =>
  has(config, followReleasesFile);
export const updatesManually = (config: Installation) =>
  has(config, manualUpdatesFile);

const paused = (config: Config) =>
  config.hostUpdates === "launcher"
    ? Boolean(config.hostUpdatesPaused)
    : has(config, "updates-paused");

/** The file's only line, when it looks as expected. */
function line(path: string, expected: RegExp) {
  try {
    const value = readFileSync(path, "utf8").trim();
    return expected.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
const revisionLine = /^[a-f0-9]{7,64}$/;
const versionLine = /^v\d+\.\d+\.\d+$/;
function running(config: Config) {
  const local = config.hostUpdates === "launcher";
  const at = (file: string) => resolve(config.dataDir, file);
  return {
    revision: local
      ? line(at(runningRevisionFile), revisionLine)
      : config.hostRevision,
    // Read each time: a commit can be tagged while it runs.
    version: line(
      local ? at(runningVersionFile) : (config.hostVersionFile ?? ".version"),
      versionLine,
    ),
  };
}

/** What Settings shows; nothing on an installation that updates another way. */
export function hostStatus(config: Config) {
  if (!config.hostUpdates) return undefined;
  const releases = followsReleases(config);
  const { revision, version } = running(config);
  return {
    revision,
    ...(releases && version && { version }),
    local: config.hostUpdates === "launcher",
    follow: releases ? ("releases" as const) : ("main" as const),
    automatic: !updatesManually(config),
    paused: paused(config),
    requested: has(config, updateRequestFile),
  };
}

export function requestHostUpdate(config: Config) {
  ensure(config.hostUpdates, "This installation does not update this way", 404);
  ensure(!paused(config), "Updates are paused on this installation", 409);
  writeFileSync(resolve(config.dataDir, updateRequestFile), "", {
    mode: 0o600,
  });
}

/**
 * Whether the owner pressed Update now since the last time this was asked. The
 * removal itself says so, so no press is lost between a look and a removal.
 */
export function takeUpdateRequest(config: Installation) {
  try {
    unlinkSync(resolve(config.dataDir, updateRequestFile));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export const hostSettingsPatch = z
  .object({
    follow: z.enum(["releases", "main"]).optional(),
    automatic: z.boolean().optional(),
  })
  .strict();
/** Takes effect at the updater's next check; changing it installs nothing. */
export function changeHostSettings(
  config: Pick<Config, "dataDir" | "hostUpdates">,
  patch: z.infer<typeof hostSettingsPatch>,
) {
  ensure(config.hostUpdates, "This installation does not update this way", 404);
  const set = (file: string, present: boolean | undefined) => {
    if (present === undefined) return;
    const path = resolve(config.dataDir, file);
    if (present) writeFileSync(path, "", { mode: 0o600 });
    else rmSync(path, { force: true });
  };
  set(followReleasesFile, patch.follow && patch.follow === "releases");
  set(
    manualUpdatesFile,
    patch.automatic === undefined ? undefined : !patch.automatic,
  );
}
