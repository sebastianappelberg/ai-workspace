// Removes images the workbench itself pulled for environment definitions once
// nothing has used them for a while. The host's Docker may serve others, so an
// image is recorded only if this worker's pull demonstrably downloaded it (one
// that was missing loses its earlier record before that pull), and whenever a
// fact is missing, the image stays. A pass takes these steps, in this order:
//
// 1. Gather the facts: what the application's records, the sessions' stored
//    definitions and everyone's containers use, and what refers to each
//    recorded image. A fact that can't be had makes the pass incomplete.
// 2. Update the records. Use, or not knowing whether there is use, resets an
//    image's timer; only a complete pass starts one. The record goes if the
//    image is gone, its name moved, or another tag or digest refers to it.
// 3. Save, even if nothing changed: that shows that saving works. A record that
//    can't be saved or read is deleted, and if that fails too, this process
//    removes nothing more. A pass whose save fails ends here.
// 4. In a complete pass, remove what is due, by its ID and without force, after
//    another look at its record and at what refers to it. What can't go after
//    all, such as when Docker refuses, starts its period over.
// 5. Save again, without the images removed.
//
// Reading, changing and saving the records never waits in between, so a pass
// and `ensureImage` can't undo each other's changes; a pass leaves a record
// alone that changed since it began.
//
// The owner's bar: a case needs handling only if everyday use of the workbench
// plausibly leads to it, not if it takes simulated faults or precisely timed
// actions by another Docker client. The worst outcome of the limits below is
// pulling the exact same image again.
//
// Accepted limits:
// - A session that starts an image by digest or ID doesn't restart the period
//   of a record of it by tag, even at the moment that period ends.
// - Another tag, or a moved one, first seen in the last look before a removal
//   restarts the period instead of dropping the record.
// - Docker has no atomic check-and-remove, so another client can tag the image
//   between the last look and its removal. It also doesn't tell that someone
//   else pulled the same image again.
// - Use that begins and ends while the worker is down, or between two passes
//   without the worker starting a container, is never seen. A definition that
//   names an image only once a pass has gathered its facts doesn't stop that
//   pass from removing it.
// - If a record could be neither saved nor deleted, and never could be until
//   the worker restarts, its old timers count again after that.
import {
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { redact } from "../../contract/redact.ts";
import { idSchema } from "../../shared/types.ts";
import { definitionImages, engineOf } from "../validation.ts";
import type { RuntimeHost } from "./types.ts";

/** How long an image the workbench pulled stays after its last use. */
export const pulledImageGrace = 14 * 24 * 60 * 60_000;

interface PulledImage {
  /** The image ID the pull brought. */
  id: string;
  /** When a complete pass first saw it unused, without use since. */
  unusedSince?: string;
}

const recordFile = (host: RuntimeHost) =>
  resolve(host.config.root, "pulled-images.json");

/** Hosts whose record could be neither saved nor deleted: it counts as none. */
const outdated = new WeakSet<RuntimeHost>();

/** Without its record an image stays, so a doubtful record is deleted. */
function discard(host: RuntimeHost, error: unknown) {
  console.error(`Record of pulled images: ${redact(String(error))}`);
  try {
    rmSync(recordFile(host), { force: true });
  } catch {
    outdated.add(host);
  }
}

/** Pulled images by normalized reference. */
function records(host: RuntimeHost): Map<string, PulledImage> {
  if (outdated.has(host)) return new Map();
  try {
    const saved: Record<string, PulledImage> = JSON.parse(
      readFileSync(recordFile(host), "utf8"),
    );
    return new Map(
      Object.entries(saved).filter(([, x]) => typeof x?.id === "string"),
    );
  } catch (error) {
    // Counting it as none only now could miss a reset that has to be saved.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      discard(host, error);
    return new Map();
  }
}

/** Whether the records were saved. */
function save(host: RuntimeHost, all: Map<string, PulledImage>) {
  const file = recordFile(host);
  try {
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(all)), {
      mode: 0o600,
    });
    renameSync(`${file}.tmp`, file);
    return true;
  } catch (error) {
    discard(host, error);
    return false;
  }
}

function record(host: RuntimeHost, name: string, image?: PulledImage) {
  const all = records(host);
  if (image) all.set(name, image);
  else all.delete(name);
  save(host, all);
}

const unchanged = (a?: PulledImage, b?: PulledImage) =>
  !!a && !!b && a.id === b.id && a.unusedSince === b.unusedSince;

/** For how long an image was unused; undefined without a date a pass wrote. */
function unusedFor({ unusedSince }: PulledImage) {
  const since = Date.parse(unusedSince ?? "");
  const unused = Date.now() - since;
  return unused >= 0 && new Date(since).toISOString() === unusedSince
    ? unused
    : undefined;
}

const due = (image: PulledImage) => (unusedFor(image) ?? 0) >= pulledImageGrace;

/** `docker.io/library/postgres` and `postgres:latest` are the same image. */
function parse(reference: string) {
  const [named, digest] = reference.split("@");
  const [, path, tag = "latest"] = /^(.*?)(?::([^:/]+))?$/.exec(named)!;
  const repository = path
    .replace(/^(index\.)?docker\.io\//, "")
    .replace(/^library\//, "");
  return {
    repository,
    digest,
    name: digest ? `${repository}@${digest}` : `${repository}:${tag}`,
  };
}

/**
 * Whether a reference may mean the recorded image. A digest and a tag of one
 * repository may be the same image, so they count as such, and an image can
 * also be named by its ID.
 */
function mayName(reference: string, name: string, id: string) {
  const [a, b] = [parse(reference), parse(name)];
  return (
    a.name === b.name ||
    (a.repository === b.repository && !!(a.digest || b.digest)) ||
    id.replace("sha256:", "").startsWith(reference.replace("sha256:", ""))
  );
}

/** The ID an image has now, "missing", or undefined when Docker can't say. */
async function imageId(host: RuntimeHost, reference: string) {
  const r = await host.run("docker", [
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    reference,
  ]);
  if (r.code === 0) return r.stdout.trim() || undefined;
  return /no such image/i.test(r.stderr) ? "missing" : undefined;
}

/**
 * Whether `name` is all that refers to an image, beside the digest a tag was
 * pulled by; undefined when Docker can't say.
 */
async function onlyNamed(host: RuntimeHost, name: string, id: string) {
  const r = await host.run("docker", [
    "image",
    "inspect",
    "--format",
    "[{{json .RepoTags}},{{json .RepoDigests}}]",
    id,
  ]);
  if (r.code) return /no such image/i.test(r.stderr) ? false : undefined;
  const [tags, digests] = (JSON.parse(r.stdout) as (string[] | null)[]).map(
    (references) => (references ?? []).map(parse),
  );
  const { repository, digest } = parse(name);
  const [named, others] = digest ? [digests, tags] : [tags, digests];
  return (
    named.length === 1 &&
    named[0].name === name &&
    others.length <= (digest ? 0 : 1) &&
    others.every((other) => other.repository === repository)
  );
}

const locked = <T>(host: RuntimeHost, name: string, fn: () => Promise<T>) =>
  host.lock(`pulled-image:${name}`, fn);

/**
 * Pulls a definition's image if it is missing, as `docker run` would, and
 * records that the workbench did. Called before starting a container with it:
 * this restarts the image's grace period, so a removal can't come between.
 */
export async function ensureImage(host: RuntimeHost, reference: string) {
  const { name, repository } = parse(reference);
  await locked(host, name, async () => {
    const present = await imageId(host, reference);
    if (present !== "missing") {
      const known = records(host).get(name);
      if (known?.unusedSince) record(host, name, { id: known.id });
      return;
    }
    // Whatever comes now is not what an earlier pull brought.
    record(host, name);
    // The tag can be missing while its image is there, under another name.
    const before = await host.run("docker", [
      "image",
      "ls",
      "--all",
      "--quiet",
      "--no-trunc",
    ]);
    const pulled = await host.run("docker", ["pull", reference]);
    if (pulled.code)
      throw new Error(
        `Could not pull the image ${reference}: ${redact(pulled.stderr || pulled.stdout).slice(-3000)}`,
      );
    // Docker says so when someone else's pull got there first. The digest is
    // what this pull brought, even if the tag has moved on since.
    const digest = /^Digest: (\S+)$/m.exec(pulled.stdout)?.[1];
    if (
      before.code ||
      before.truncated ||
      !digest ||
      !pulled.stdout.includes("Downloaded newer image")
    )
      return;
    const id = await imageId(host, `${repository}@${digest}`);
    if (!id || id === "missing" || before.stdout.includes(id)) return;
    record(host, name, { id });
  });
}

/**
 * The images sessions' stored definitions use, and whether all could be read.
 * Unlike `sessionStates`, this tells a missing state from an unreadable one.
 */
function sessionImages(host: RuntimeHost, archived: Set<string>) {
  const images: string[] = [];
  let complete = true;
  const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
  const attempt = (what: string, read: () => void) => {
    try {
      read();
    } catch (error) {
      complete = false;
      console.error(
        `No pulled image is removed, as ${what} can't be read: ${redact(String(error))}`,
      );
    }
  };
  const sessions = resolve(host.config.root, "sessions");
  attempt("the list of sessions", () => {
    for (const id of exists(sessions) ? readdirSync(sessions) : [])
      if (idSchema.safeParse(id).success)
        attempt(`the runtime state of session ${id}`, () => {
          const state = host.state(id);
          if (!state) {
            if (exists(resolve(host.directory(id), "runtime.json")))
              throw new Error("runtime.json is unreadable");
            return;
          }
          const named = [
            ...(archived.has(id) ? [] : definitionImages(state.definition)),
            // Preparation never pulls these, so a restored session needs them.
            ...(engineOf(state.definition)?.preload ?? []),
          ];
          if (named.some((image) => typeof image !== "string"))
            throw new Error("its definition is damaged");
          images.push(...named);
        });
  });
  return { images, complete };
}

/**
 * What a pass knows of a recorded image, "unknown" if that is too little to
 * call it unused, and whether Docker answered everything about it.
 */
async function inspect(
  host: RuntimeHost,
  name: string,
  id: string,
  references: { images: string[]; complete: boolean },
) {
  const ours = await onlyNamed(host, name, id).catch(() => undefined);
  // Includes stopped containers and those of images built on this one.
  const containers = await host
    .run("docker", ["ps", "--all", "--quiet", "--filter", `ancestor=${id}`])
    .catch(() => undefined);
  const complete = ours !== undefined && containers?.code === 0;
  const used =
    !!containers?.stdout.trim() ||
    references.images.some((reference) => mayName(reference, name, id));
  const state =
    ours === false
      ? "not ours"
      : used
        ? "used"
        : complete && references.complete
          ? "unused"
          : "unknown";
  return { state, complete } as const;
}

/**
 * Removes recorded images nothing has used for `pulledImageGrace`, in the steps
 * above. `inUse` names the images the application's records use, or is
 * undefined if it can't say; the definitions stored for sessions, the
 * configured images and everyone's containers are added here.
 */
export async function prunePulledImages(
  host: RuntimeHost,
  inUse: string[] | undefined,
  archivedSessions: Iterable<string>,
) {
  // 1. Gather the facts.
  const sessions = sessionImages(host, new Set(archivedSessions));
  const references = {
    images: [
      ...(inUse ?? []),
      host.config.image,
      host.engineImage(),
      ...sessions.images,
    ],
    complete: !!inUse && sessions.complete,
  };
  const before = records(host);
  const facts = new Map<string, Awaited<ReturnType<typeof inspect>>>();
  for (const [name, { id }] of before)
    facts.set(name, await inspect(host, name, id, references));
  const complete =
    references.complete && [...facts.values()].every((x) => x.complete);

  // 2. Update the records.
  const all = records(host);
  for (const [name, image] of all) {
    if (!unchanged(image, before.get(name))) continue;
    const { id } = image;
    const state = facts.get(name)?.state;
    if (state === "not ours") all.delete(name);
    else if (state !== "unused") all.set(name, { id });
    else if (unusedFor(image) === undefined)
      all.set(
        name,
        complete ? { id, unusedSince: new Date().toISOString() } : { id },
      );
  }

  // 3. Save.
  if (!save(host, all) || !complete) return [];

  // 4. Remove what is due.
  const removed = new Map<string, PulledImage>();
  for (const [name, image] of all)
    if (due(image))
      await locked(host, name, async () => {
        const { id } = image;
        const ours = await onlyNamed(host, name, id).catch(() => undefined);
        // A session may have started with it, or a save failed, meanwhile.
        if (!unchanged(records(host).get(name), image)) return;
        const r = ours && (await host.run("docker", ["image", "rm", id]));
        if (r && r.code === 0) removed.set(name, image);
        // Something uses it by now, or that can't be ruled out.
        else record(host, name, { id });
      }).catch((error) =>
        console.error(`Pulled image ${name}: ${redact(String(error))}`),
      );

  // 5. Save again, but keep a record made since by pulling it anew.
  if (removed.size) {
    const left = records(host);
    for (const [name, image] of removed)
      if (unchanged(left.get(name), image)) left.delete(name);
    save(host, left);
  }
  return [...removed.keys()];
}
