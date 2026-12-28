// The session's installed node_modules, mounted read-only over the snapshot an
// independent review reads, so that its agent can run the project's checks.
//
// Project code can write the checkout they are in, also while the review
// starts, so it could replace a directory with a link to anywhere on the host
// after any check made here. A bind mount would follow it. Instead a volume
// names the checkout, whose own path project code can't change, and each
// directory is mounted as a subpath of it: Docker resolves a subpath inside
// its volume, refuses one that leads out, and holds what it resolved while it
// mounts it.
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { installedDependencies } from "./storage.ts";
import { checkoutVolume, type RuntimeHost } from "./types.ts";

export interface ReviewDependencies {
  /** Docker --mount values, for a container with the snapshot at /repo. */
  mounts: string[];
  /** Why installed dependencies could not be mounted. */
  unavailable?: string;
}

/** A --mount value: CSV, so that any character of a path stays in its field. */
export const mountValue = (fields: string[]) =>
  fields
    .map((f) => (/[",\s]/.test(f) ? `"${f.replaceAll('"', '""')}"` : f))
    .join(",");

/**
 * Whether Docker itself, not the program in the container, ended a run that
 * never started. With dependencies mounted that can be their doing: subpaths
 * need Docker 26, and project code may have removed or replaced a directory.
 */
export const mountsRefused = (run: {
  code: number;
  stdout: string;
  stderr: string;
}) =>
  !run.stdout &&
  (run.code === 125 ||
    // Docker gives a path it can't find the exit code of a missing command.
    ([126, 127].includes(run.code) && /^docker: /m.test(run.stderr)));

/** False too when a parent was just replaced with a file or a looping link. */
function isDirectory(path: string) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether the snapshot can take a mount at `path`: the commit has the folder
 * it goes in, reached without a link, and nothing of its own there.
 */
function mountable(snapshot: string, path: string) {
  const parents = path.split("/").slice(0, -1);
  return (
    parents.every((_, i) =>
      isDirectory(resolve(snapshot, ...parents.slice(0, i + 1))),
    ) && !lstatSync(resolve(snapshot, path), { throwIfNoEntry: false })
  );
}

/** The checkout as Docker's own machine names it. */
export const engineDevice = (path: string, platform = process.platform) =>
  // Docker Desktop translates a Windows path in a bind, not in a volume.
  platform === "win32"
    ? path
        .replace(
          /^([a-z]):/i,
          (_, drive: string) => `/run/desktop/mnt/host/${drive.toLowerCase()}`,
        )
        .replaceAll("\\", "/")
    : path;

/**
 * Prepares the mounts, with their mount points in the snapshot, which is
 * read-only in the container. Docker makes the mounts only as the container
 * starts, and may refuse them then: see `mountsRefused`. Nothing that goes
 * wrong here stops the review, which then runs without them.
 */
export async function reviewDependencies(
  host: RuntimeHost,
  id: string,
  snapshot: { repo: string; git: string },
): Promise<ReviewDependencies> {
  try {
    return { mounts: await prepareMounts(host, id, snapshot) };
  } catch (error) {
    return { mounts: [], unavailable: redact(String(error)).slice(-2000) };
  }
}

async function prepareMounts(
  host: RuntimeHost,
  id: string,
  snapshot: { repo: string; git: string },
) {
  const listed = await installedDependencies(host, id);
  if ("failed" in listed) throw new Error(listed.failed);
  const paths = listed.paths
    .map((path) => path.slice(0, -1))
    .filter(
      (path) =>
        basename(path) === "node_modules" &&
        // Line breaks don't survive Docker's CSV.
        !/\p{Cc}/u.test(path) &&
        isDirectory(resolve(host.repo(id), path)) &&
        mountable(snapshot.repo, path),
    );
  if (!paths.length) return [];
  const volume = host.name(id, checkoutVolume);
  const mounts = paths.map((path) =>
    mountValue([
      "type=volume",
      `src=${volume}`,
      `dst=/repo/${path}`,
      "readonly",
      "volume-nocopy",
      `volume-subpath=${path}`,
    ]),
  );
  const device = engineDevice(host.repo(id));
  // Made anew, as an existing volume keeps the path it was made with.
  // Removing it removes only its name.
  await host.run("docker", ["volume", "rm", volume]);
  await host.docker([
    "volume",
    "create",
    ...host.labelArgs(id),
    ...["type=none", "o=bind", `device=${device}`].flatMap((option) => [
      "--opt",
      option,
    ]),
    volume,
  ]);
  // Creating succeeds without effect when the old one couldn't be removed.
  const named = await host.docker([
    "volume",
    "inspect",
    "--format",
    '{{index .Options "device"}}',
    volume,
  ]);
  ensure(
    named.trim() === device.trim(),
    "The session's checkout volume still names another folder",
  );
  for (const path of paths) mkdirSync(resolve(snapshot.repo, path));
  // As in the session's checkout, they are no change to the commit.
  const exclude = resolve(snapshot.git, "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(exclude, "node_modules/\n");
  return mounts;
}
