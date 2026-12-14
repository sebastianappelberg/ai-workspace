// GitHub, with the credential of the projects' sources: the repositories
// projects use, looked up by name, their tags and releases, and, under the
// owner's approval, a new tag or release. A tag is never moved or deleted:
// one that exists already is reported as done or as a conflict. Only named
// fields of an answer go further.
import { redact } from "../../contract/redact.ts";
import type {
  ApplyInput,
  JobInputs,
  JobOutput,
  PlatformResourceReport,
  ResourceIdentity,
} from "../../contract/runner-protocol.ts";
import type {
  Adapter,
  AdapterContext,
  Api,
  ApiResponse,
} from "../../contract/integration.ts";
import { commitSha, refName, releaseNotesMost } from "./description.ts";

/** What GitHub's REST API expects of every request. */
export const githubHeaders = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "workbench-operations-runner",
};
/** The most repositories looked up at once. */
const lookups = 6;
/** The most of one list read, and the page size of the releases read. */
const pageMost = 100;
const releasePage = 30;
/** Annotated tags pointing at tags: far more than any real chain. */
const peelMost = 100;
/** How often one write is tried before it counts as failed or unknown. */
const attempts = 3;
const listBytes = 5 * 1024 * 1024;
const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 200) =>
  typeof value === "string" ? value.slice(0, max) : undefined;
const login = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const repoName = /^[\w.-]{1,100}$/;
const fullSha = /^[0-9a-f]{40}$/;
const short = (sha: string) => sha.slice(0, 7);
const sameCommit = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();
const enc = encodeURIComponent;
/** A tag in a path, its parts encoded and its slashes kept. */
const refPath = (tag: string) => tag.split("/").map(enc).join("/");

type Failure =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  /** Renamed or transferred: GitHub redirects to where it is now. */
  | "moved"
  | "conflict"
  | "unprocessable"
  | "unreachable";
export class GitHubError extends Error {
  constructor(
    readonly kind: Failure,
    message: string,
  ) {
    super(message);
  }
}
interface Answer {
  status: number;
  body: unknown;
}
/** What GitHub said about a refused request, in a sentence. */
function said(body: unknown) {
  if (!isObject(body)) return "";
  const parts = [
    text(body.message, 300),
    ...(Array.isArray(body.errors) ? body.errors : [])
      .slice(0, 5)
      .map((e) =>
        isObject(e) ? (text(e.message, 200) ?? text(e.code, 60)) : text(e),
      ),
  ].filter(Boolean);
  return parts.length ? `: ${clip(parts.join("; "), 400)}` : "";
}
/**
 * One request to GitHub's API. Answers the status and parsed body of a 2xx;
 * anything else is a GitHubError saying what went wrong.
 */
async function request(
  api: Api,
  method: string,
  path: string,
  body?: unknown,
  options: { maxBytes?: number; accept?: string } = {},
): Promise<Answer> {
  let response: ApiResponse;
  let raw: string;
  try {
    response = await api.fetch(
      path,
      {
        method,
        headers: {
          ...githubHeaders,
          ...(options.accept && { Accept: options.accept }),
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
      { maxBytes: options.maxBytes ?? 1024 * 1024 },
    );
    raw = await response.text();
  } catch (error) {
    throw new GitHubError(
      "unreachable",
      `GitHub couldn't be reached: ${clip(error, 300)}`,
    );
  }
  let parsed: unknown = raw;
  if (!options.accept)
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
  const status = response.status;
  if (status >= 200 && status < 300) return { status, body: parsed };
  const why = said(parsed);
  const limited =
    status === 429 ||
    (status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
  if (limited)
    throw new GitHubError(
      "unreachable",
      `GitHub's rate limit was reached${why}`,
    );
  if (status >= 300 && status < 400)
    throw new GitHubError(
      "moved",
      `GitHub answered that it moved (HTTP ${status})${why}`,
    );
  if (status === 401)
    throw new GitHubError(
      "unauthorized",
      `GitHub no longer accepts the sources' credential: connect GitHub again${why}`,
    );
  if (status === 403)
    throw new GitHubError("forbidden", `GitHub refused the request${why}`);
  if (status === 404 || status === 410 || status === 451)
    throw new GitHubError("not_found", `Not found on GitHub${why}`);
  if (status === 409)
    throw new GitHubError("conflict", `GitHub reported a conflict${why}`);
  if (status === 422)
    throw new GitHubError("unprocessable", `GitHub refused it${why}`);
  throw new GitHubError("unreachable", `GitHub answered HTTP ${status}${why}`);
}
const get = (api: Api, path: string, maxBytes?: number) =>
  request(api, "GET", path, undefined, { maxBytes });
const post = (api: Api, path: string, body: unknown) =>
  request(api, "POST", path, body);
/** Said of the repository itself: gone, renamed or out of the credential's reach. */
const repositoryLevel = (error: unknown): error is GitHubError =>
  error instanceof GitHubError &&
  (error.kind === "not_found" ||
    error.kind === "forbidden" ||
    error.kind === "moved");

/** The repository a job names, as `owner/name` parts, or nothing. */
function repositoryOf(r: ResourceIdentity | undefined) {
  if (!r || r.resourceType !== "repository") return undefined;
  if (!login.test(r.externalAccountId) || !repoName.test(r.name))
    return undefined;
  return {
    owner: r.externalAccountId,
    name: r.name,
    path: `/repos/${enc(r.externalAccountId)}/${enc(r.name)}`,
  };
}
type Repository = NonNullable<ReturnType<typeof repositoryOf>>;

export const adapter: Adapter = {
  id: "github-repos",
  run: {
    resources: (input, ctx) => listRepositories(input, ctx),
    read: (input, ctx) => runRead(input, ctx),
    apply: (input, ctx) => runWrites(input, ctx),
  },
};

/**
 * Exactly the repositories asked for, each looked up by name. One that's
 * missing, or the credential can't see, is simply not reported.
 */
async function listRepositories(
  input: JobInputs["resources"],
  ctx: AdapterContext,
): Promise<JobOutput<"resources">> {
  const credentialVersion = input.credentialVersion ?? 0;
  const none = {
    accounts: [],
    proven: [],
    missing: [],
    resources: [],
    complete: [],
  };
  if (!ctx.api.hasCredential)
    return {
      credentialVersion,
      outcome: "credential_missing",
      message: "There's no credential for the projects' sources.",
      ...none,
    };
  const asked = [
    ...new Set(
      (input.repositories ?? []).flatMap((full) => {
        const [owner, name, ...rest] = full.split("/");
        return !rest.length &&
          login.test(owner ?? "") &&
          repoName.test(name ?? "")
          ? [`${owner}/${name}`]
          : [];
      }),
    ),
  ].slice(0, 500);
  const found: PlatformResourceReport[] = [];
  try {
    let next = 0;
    const worker = async () => {
      while (next < asked.length) {
        const [owner, name] = asked[next++].split("/");
        const report = await lookUp(ctx.api, owner, name);
        if (report) found.push(report);
      }
    };
    await Promise.all(Array.from({ length: lookups }, worker));
  } catch (error) {
    const e = error instanceof GitHubError ? error : undefined;
    return {
      credentialVersion,
      outcome: e?.kind === "unauthorized" ? "unauthorized" : "unreachable",
      message: clip(e?.message ?? error, 2000),
      ...none,
    };
  }
  found.sort((a, b) =>
    `${a.externalAccountId}/${a.name}`.localeCompare(
      `${b.externalAccountId}/${b.name}`,
    ),
  );
  const owners = [...new Set(found.map((r) => r.externalAccountId))];
  return {
    credentialVersion,
    outcome: "ok",
    accounts: owners.slice(0, 50).map((id) => ({ id, name: id })),
    proven: [],
    missing: [],
    complete: [],
    resources: found,
  };
}
async function lookUp(
  api: Api,
  owner: string,
  name: string,
): Promise<PlatformResourceReport | undefined> {
  let body: unknown;
  try {
    ({ body } = await get(api, `/repos/${enc(owner)}/${enc(name)}`));
  } catch (error) {
    // Missing, renamed, or out of the credential's reach: not reported,
    // and never a reason to drop the others.
    if (repositoryLevel(error)) return undefined;
    throw error;
  }
  if (!isObject(body) || !isObject(body.owner)) return undefined;
  const account = body.owner.login;
  const repo = body.name;
  if (typeof account !== "string" || !login.test(account)) return undefined;
  if (typeof repo !== "string" || !repoName.test(repo)) return undefined;
  const modifiedOn =
    typeof body.pushed_at === "string" &&
    !Number.isNaN(Date.parse(body.pushed_at))
      ? new Date(body.pushed_at).toISOString()
      : undefined;
  return {
    type: "repository",
    externalAccountId: account,
    name: repo,
    repository: { provider: "github", owner: account, name: repo },
    domains: [],
    details: { ...(modifiedOn && { modifiedOn }) },
  };
}

/** A list, page by page, until it has `limit` or GitHub has no more. */
async function list<T>(
  api: Api,
  path: string,
  limit: number,
  pageSize: number,
  map: (entry: unknown) => T | undefined,
) {
  const out: T[] = [];
  const size = Math.min(pageSize, limit);
  let more = false;
  for (let page = 1; out.length < limit && !more; page++) {
    const { body } = await get(
      api,
      `${path}?per_page=${size}&page=${page}`,
      listBytes,
    );
    if (!Array.isArray(body))
      throw new GitHubError("unreachable", "GitHub's answer isn't a list.");
    for (const entry of body) {
      const value = map(entry);
      if (value === undefined) continue;
      // One left out to honour the limit: there's more.
      if (out.length < limit) out.push(value);
      else more = true;
    }
    if (body.length < size) break;
    // A full page: GitHub may have more past it.
    if (out.length >= limit) more = true;
  }
  return { items: out, more };
}
const tagOf = (entry: unknown) => {
  if (!isObject(entry) || !isObject(entry.commit)) return undefined;
  const name = text(entry.name, 250);
  const commit = text(entry.commit.sha, 64);
  return name && commit ? { name, commit } : undefined;
};
const releaseOf = (entry: unknown) => {
  if (!isObject(entry)) return undefined;
  const tag = text(entry.tag_name, 250);
  if (!tag) return undefined;
  return {
    tag,
    name: text(entry.name, 250) ?? "",
    draft: entry.draft === true,
    prerelease: entry.prerelease === true,
    ...(typeof entry.published_at === "string" && {
      publishedAt: entry.published_at.slice(0, 40),
    }),
    ...(typeof entry.html_url === "string" && {
      url: entry.html_url.slice(0, 500),
    }),
  };
};
const limitOf = (value: unknown, fallback: number, most: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1
    ? Math.min(value, most)
    : fallback;

async function runRead(
  work: JobInputs["read"],
  ctx: AdapterContext,
): Promise<JobOutput<"read">> {
  if (!ctx.api.hasCredential)
    return {
      outcome: "credential_missing",
      message: "There's no credential for the projects' sources.",
    };
  const repo = repositoryOf(work.resource);
  if (!repo)
    return { outcome: "invalid", message: "No GitHub repository was named." };
  const input = work.input ?? {};
  try {
    if (work.operation === "tags") {
      const { items, more } = await list(
        ctx.api,
        `${repo.path}/tags`,
        limitOf(input.limit, 30, 200),
        pageMost,
        tagOf,
      );
      return done({ tags: items, ...(more && { more: true }) });
    }
    if (work.operation === "releases") {
      const { items, more } = await list(
        ctx.api,
        `${repo.path}/releases`,
        limitOf(input.limit, 30, 100),
        releasePage,
        releaseOf,
      );
      return done({ releases: items, ...(more && { more: true }) });
    }
    return {
      outcome: "not_found",
      message: `GitHub has no read "${clip(work.operation, 64)}".`,
    };
  } catch (error) {
    if (!(error instanceof GitHubError))
      return { outcome: "unreachable", message: clip(error) };
    // Gone, renamed or out of the credential's reach: said of the repository.
    const missing =
      repositoryLevel(error) &&
      (await repositoryGone(ctx.api, repo).catch(() => undefined));
    if (missing) return { outcome: "not_found", message: missing };
    return {
      outcome:
        error.kind === "unauthorized" || error.kind === "forbidden"
          ? "unauthorized"
          : error.kind === "not_found"
            ? "not_found"
            : "unreachable",
      message: clip(error.message),
    };
  }
}
const done = (output: Record<string, unknown>): JobOutput<"read"> => ({
  outcome: "ok",
  output,
  outputBytes: Buffer.byteLength(JSON.stringify(output)),
});

type ItemOutcome = {
  status:
    "done" | "already_done" | "conflict" | "refused" | "unknown" | "failed";
  message?: string;
  errors?: { field?: string; message: string }[];
  output?: Record<string, unknown>;
  /**
   * GitHub refused the credential, so the rest would be refused too: why,
   * for each of them.
   */
  stop?: string;
  /** Said of the input alone, so true however often it's sent. */
  settled?: boolean;
};
/**
 * What's wrong with the repository itself, or nothing while it's there for
 * the credential: a 404 or 403 on it means it was deleted or made private
 * since it was linked, a redirect that it was renamed or transferred.
 */
async function repositoryGone(api: Api, repo: Repository) {
  try {
    await get(api, repo.path, 64 * 1024);
    return undefined;
  } catch (error) {
    if (!repositoryLevel(error)) throw error;
    return error.kind === "moved"
      ? `The repository ${repo.owner}/${repo.name} was renamed or transferred on GitHub; point the project's source at its new name.`
      : `The repository ${repo.owner}/${repo.name} wasn't found on GitHub, or the sources' credential can't access it.`;
  }
}
/**
 * Whether a 404 means the thing asked for isn't there: only while the
 * repository itself is, so a repository gone isn't taken for an absence.
 * Anything else is thrown again.
 */
async function absent(api: Api, repo: Repository, error: unknown) {
  if (!(error instanceof GitHubError) || error.kind !== "not_found")
    throw error;
  const gone = await repositoryGone(api, repo);
  if (gone) throw new GitHubError("not_found", gone);
  return true;
}
/**
 * One item's writes across its tries. `unsure` is set while a write may
 * have been made without the adapter knowing: just before one is sent, and
 * from the start when an interrupted approval resumes. Only GitHub's
 * answer, or a fresh look that finds nothing made, clears it; while it's
 * set, an item that can't be settled is unknown, never failed or refused.
 */
interface Progress {
  /** Something was sent. */
  any: boolean;
  unsure: boolean;
  /** The approval ran before and was interrupted: this may have been sent. */
  resuming: boolean;
  /** The commit a release's tag was at when first read. */
  commit?: string;
  /** A release was sent: it's never sent a second time. */
  releaseSent?: boolean;
}
const invalid = (field: string, message: string): ItemOutcome => ({
  status: "refused",
  message: `Nothing was sent: ${field} ${message}.`,
  errors: [{ field, message }],
  settled: true,
});
const mayHaveBeenMade = (progress: Progress, why: string) =>
  `${progress.resuming && !progress.any ? "This approval was interrupted" : "GitHub's answer was lost"}, so it may have been made, and it couldn't be checked: ${why}`.slice(
    0,
    500,
  );
/**
 * A resumed approval never sends a write again. GitHub takes no
 * idempotency key for a tag or a release, so the approval is the anchor: an
 * interrupted run may have sent any item it hadn't reported, and one that
 * has been removed since would be made a second time. Resumed, each item
 * only checks: already done when GitHub shows it at the same commit, and
 * otherwise unknown, for the owner to check.
 */
const notResent = (what: string): ItemOutcome => ({
  status: "unknown",
  message: `This approval was interrupted and GitHub doesn't show ${what}, so it may have been sent and removed since; a resumed approval never sends again. Check the repository.`,
});
/** A write, unsure until GitHub answers it one way or the other. */
async function send(api: Api, progress: Progress, path: string, body: unknown) {
  progress.any = true;
  progress.unsure = true;
  try {
    const answer = await post(api, path, body);
    progress.unsure = false;
    return answer;
  } catch (error) {
    // Refused outright, nothing was made; lost, or GitHub failing on its
    // side, and it may have been.
    if (error instanceof GitHubError && error.kind !== "unreachable")
      progress.unsure = false;
    throw error;
  }
}

/**
 * Runs an approval's items, as signed, each reported as it ends. Every
 * write checks what's there first, so running it again, after a restart or
 * a lost answer, finds what the first run made and changes nothing. When
 * an interrupted approval resumes, any of its items may have been sent, so
 * none is reported failed or refused until GitHub shows nothing was made.
 */
async function runWrites(
  work: ApplyInput,
  ctx: AdapterContext,
): Promise<JobOutput<"apply">> {
  const approval = ctx.approval;
  const repo = repositoryOf(work.resource);
  if (!approval || approval.kind !== "write" || !repo)
    return {
      kind: "finished",
      outcome: "refused",
      message:
        "No approved write names a GitHub repository, so nothing was sent.",
    };
  const resuming = approval.state === "resume";
  let stopped = ctx.api.hasCredential
    ? undefined
    : "There's no credential for the projects' sources, so nothing was sent.";
  for (const index of work.pending) {
    const item = approval.items.find((x) => x.index === index);
    const input = isObject(item?.input.input) ? item.input.input : undefined;
    const outcome: ItemOutcome = stopped
      ? resuming
        ? {
            status: "unknown",
            message: `This approval was interrupted, so it may have been made, and it couldn't be checked: ${stopped}`,
          }
        : { status: "failed", message: stopped }
      : !item || !input
        ? { status: "failed", message: "This item can't be sent to GitHub." }
        : await attempt(ctx, repo, resuming, (progress) =>
            item.operation === "create_tag"
              ? createTag(ctx.api, repo, input, progress)
              : item.operation === "create_release"
                ? createRelease(ctx.api, repo, input, progress)
                : Promise.resolve<ItemOutcome>({
                    status: "failed",
                    message: `GitHub has no write "${clip(item.operation, 64)}".`,
                    settled: true,
                  }),
          );
    if (outcome.stop) stopped = outcome.stop;
    const { stop: _stop, settled: _settled, ...result } = outcome;
    await ctx.report({ kind: "item", index, ...result });
  }
  return { kind: "finished", outcome: "ok" };
}
/**
 * One write, tried again while GitHub can't be reached. Each try starts by
 * reading what's there, so one that went through is found, not repeated.
 */
async function attempt(
  ctx: AdapterContext,
  repo: Repository,
  resuming: boolean,
  write: (progress: Progress) => Promise<ItemOutcome>,
): Promise<ItemOutcome> {
  const progress: Progress = { any: false, unsure: resuming, resuming };
  let last = "";
  // One more try than usual when the last one lost a write's answer, so
  // it's checked at least once.
  for (let n = 0; n < attempts || (n === attempts && progress.unsure); n++) {
    if (n) await new Promise((ok) => setTimeout(ok, ctx.retryMs * n));
    try {
      const outcome = await write(progress);
      // Anything but done on what GitHub has now, while what was sent before
      // may have been made (a lost answer, or any item of a resumed
      // approval): unknown.
      if (
        (progress.unsure || progress.resuming) &&
        !outcome.settled &&
        outcome.status !== "done" &&
        outcome.status !== "already_done" &&
        outcome.status !== "unknown"
      )
        return {
          status: "unknown",
          message: mayHaveBeenMade(progress, outcome.message ?? ""),
        };
      return outcome;
    } catch (error) {
      if (!(error instanceof GitHubError) || error.kind === "unreachable") {
        last = clip(error);
        continue;
      }
      // Not found or refused: the repository itself may be gone, which is
      // what the owner needs to hear, whatever was asked of it.
      const missing =
        repositoryLevel(error) &&
        (await repositoryGone(ctx.api, repo).catch(() => undefined));
      const why = missing || clip(error.message);
      const stop =
        error.kind === "unauthorized" ? { stop: clip(error.message) } : {};
      // A write that may have been made, and checking it failed: unknown,
      // whatever stopped the check.
      if (progress.unsure)
        return {
          status: "unknown",
          message: mayHaveBeenMade(progress, why),
          ...stop,
        };
      if (missing)
        return {
          status: progress.any ? "failed" : "refused",
          message: missing,
        };
      return { status: "failed", message: why, ...stop };
    }
  }
  return progress.unsure
    ? { status: "unknown", message: mayHaveBeenMade(progress, last) }
    : { status: "failed", message: last || "GitHub couldn't be reached." };
}

/** A commit GitHub has, by its full SHA, or nothing when it hasn't. */
async function resolveCommit(api: Api, repo: Repository, commit: string) {
  try {
    const { body } = await request(
      api,
      "GET",
      `${repo.path}/commits/${enc(commit)}`,
      undefined,
      { accept: "application/vnd.github.sha", maxBytes: 4096 },
    );
    const sha = String(body).trim().toLowerCase();
    // A branch whose name looks like a SHA isn't the commit asked for.
    return fullSha.test(sha) && sha.startsWith(commit.toLowerCase())
      ? sha
      : undefined;
  } catch (error) {
    // GitHub answers 422 for a commit it doesn't have, or an abbreviation
    // more than one commit starts with; a 404 is the repository's, unless
    // the repository is there after all.
    if (error instanceof GitHubError && error.kind === "unprocessable")
      return undefined;
    if (await absent(api, repo, error)) return undefined;
    throw error;
  }
}
/**
 * What refs/tags/{tag} points to, annotated tags peeled until what they
 * tag isn't a tag, or nothing when there's no such tag.
 */
async function tagTarget(
  api: Api,
  repo: Repository,
  tag: string,
): Promise<{ sha: string; type: string } | undefined> {
  let body: unknown;
  try {
    ({ body } = await get(api, `${repo.path}/git/ref/tags/${refPath(tag)}`));
  } catch (error) {
    if (await absent(api, repo, error)) return undefined;
    throw error;
  }
  // Only this exact ref: GitHub never answers another, but a list would be
  // refs that start with the name.
  if (
    !isObject(body) ||
    body.ref !== `refs/tags/${tag}` ||
    !isObject(body.object)
  )
    return undefined;
  let target = { sha: String(body.object.sha), type: String(body.object.type) };
  const seen = new Set<string>();
  while (target.type === "tag") {
    // A loop, or a chain no one makes: an error, not the tag's commit.
    if (seen.has(target.sha) || seen.size >= peelMost)
      throw new GitHubError(
        "unprocessable",
        `The tag ${tag} is an annotated tag whose chain of tags never reaches a commit.`,
      );
    seen.add(target.sha);
    if (!fullSha.test(target.sha.toLowerCase()))
      throw new GitHubError("unreachable", "GitHub's tag object has no SHA.");
    const { body: object } = await get(
      api,
      `${repo.path}/git/tags/${enc(target.sha)}`,
    );
    if (!isObject(object) || !isObject(object.object))
      throw new GitHubError(
        "unreachable",
        "GitHub's tag object has no target.",
      );
    target = {
      sha: String(object.object.sha),
      type: String(object.object.type),
    };
  }
  return target;
}
/** A tag already there: done if it's the commit asked for, never moved. */
function existingTag(
  tag: string,
  commit: string,
  target: { sha: string; type: string },
): ItemOutcome {
  if (target.type === "commit" && sameCommit(target.sha, commit))
    return {
      status: "already_done",
      message: `The tag ${tag} already points to ${short(commit)}.`,
      output: { tag, commit },
    };
  return {
    status: "conflict",
    message: `The tag ${tag} already points to ${target.type === "commit" ? short(target.sha) : `a ${target.type}`}, not ${short(commit)}; a tag is never moved.`,
    output: { tag, commit: target.sha },
  };
}
async function createTag(
  api: Api,
  repo: Repository,
  input: Record<string, unknown>,
  progress: Progress,
): Promise<ItemOutcome> {
  const { tag, commit, message } = input;
  if (typeof tag !== "string" || !refName.test(tag))
    return invalid("tag", "isn't a name Git allows for a tag");
  if (typeof commit !== "string" || !commitSha.test(commit))
    return invalid("commit", "isn't a commit SHA");
  if (
    message !== undefined &&
    (typeof message !== "string" || message.length > 5000)
  )
    return invalid("message", "must be text of at most 5000 characters");
  const sha = await resolveCommit(api, repo, commit);
  if (!sha)
    return {
      status: "refused",
      message: `That commit (${short(commit)}) isn't on GitHub; merge or push it first.`,
      errors: [{ field: "commit", message: "isn't on GitHub" }],
    };
  const known = await tagTarget(api, repo, tag);
  if (known) return existingTag(tag, sha, known);
  // Not there: whatever was sent before didn't make it.
  progress.unsure = false;
  if (progress.resuming) return notResent(`the tag ${tag} at ${short(sha)}`);
  let object = sha;
  if (message) {
    const { body } = await send(api, progress, `${repo.path}/git/tags`, {
      tag,
      message,
      object: sha,
      type: "commit",
    });
    const made = isObject(body) ? String(body.sha ?? "") : "";
    if (!fullSha.test(made))
      throw new GitHubError(
        "unreachable",
        "GitHub didn't say which tag object it made.",
      );
    object = made;
  }
  try {
    await send(api, progress, `${repo.path}/git/refs`, {
      ref: `refs/tags/${tag}`,
      sha: object,
    });
  } catch (error) {
    // Made meanwhile, by someone else or a run whose answer was lost.
    if (error instanceof GitHubError && error.kind === "unprocessable") {
      const now = await tagTarget(api, repo, tag);
      if (now) return existingTag(tag, sha, now);
    }
    throw error;
  }
  return {
    status: "done",
    message: `Created the ${message ? "annotated " : ""}tag ${tag} at ${short(sha)}.`,
    output: { tag, commit: sha, annotated: !!message },
  };
}

/**
 * The published release for a tag, which GitHub finds by its tag; a draft
 * isn't found this way.
 */
async function publishedRelease(api: Api, repo: Repository, tag: string) {
  let body: unknown;
  try {
    ({ body } = await get(api, `${repo.path}/releases/tags/${refPath(tag)}`));
  } catch (error) {
    if (await absent(api, repo, error)) return undefined;
    throw error;
  }
  if (!isObject(body) || body.tag_name !== tag) return undefined;
  return {
    ...(typeof body.html_url === "string" && {
      url: body.html_url.slice(0, 500),
    }),
  };
}
/**
 * A published release already there: done when its tag is at the commit
 * this item resolved it to, a conflict when it isn't (unknown when this
 * item's own publication may be the release). A release is never changed.
 */
function existingRelease(
  tag: string,
  commit: string,
  release: { url?: string },
  now: { sha: string; type: string } | undefined,
  progress: Progress,
): ItemOutcome {
  const at = now?.type === "commit" ? now.sha.toLowerCase() : undefined;
  if (at && sameCommit(at, commit))
    return {
      status: "already_done",
      message: `The release for ${tag} is already there, at ${short(commit)}.`,
      output: { tag, commit, ...release },
    };
  const where = at ? `points to ${short(at)}` : "isn't there";
  return {
    status: progress.unsure ? "unknown" : "conflict",
    message: progress.unsure
      ? `A release for ${tag} is there, but its tag now ${where}, not ${short(commit)}, so whether it's the one asked for can't be told. Check the repository's releases.`
      : `A release for ${tag} is already there, but its tag ${where}, not ${short(commit)}; a release is never changed.`,
    output: { tag, ...(at && { commit: at }), ...release },
  };
}
/**
 * Publishes a release, or saves a draft, for a tag already on GitHub, at
 * its commit (an annotated tag peeled), sent as `target_commitish` with
 * the tag. It doesn't ask for a tag to be made: one that isn't there is
 * refused, for
 * create_tag to make first.
 *
 * GitHub publishes at the tag whatever `target_commitish` says, and has no
 * way to publish only while the tag is still at the commit read: a tag
 * someone force-moves between the read and the publication takes the
 * release with it. That's a known limit, stated in the operation's
 * description.
 *
 * A published release is found again by its tag, so a lost answer or a
 * restart finds it. A draft isn't: GitHub only lists drafts among all the
 * releases. Rather than searching for one, whose answer would depend on how
 * far the search goes, a draft is sent at most once per approval item:
 * after its answer is lost, or when an interrupted approval resumes, it
 * isn't sent again and is reported as unknown, for the owner to check.
 */
async function createRelease(
  api: Api,
  repo: Repository,
  input: Record<string, unknown>,
  progress: Progress,
): Promise<ItemOutcome> {
  const { tag, target, name, notes, generateNotes, draft, prerelease } = input;
  if (typeof tag !== "string" || !refName.test(tag))
    return invalid("tag", "isn't a name Git allows for a tag");
  if (target !== undefined)
    return invalid("target", "isn't taken: a release is at its tag's commit");
  if (name !== undefined && (typeof name !== "string" || name.length > 200))
    return invalid("name", "must be text of at most 200 characters");
  if (
    notes !== undefined &&
    (typeof notes !== "string" || notes.length > releaseNotesMost)
  )
    return invalid(
      "notes",
      `must be text of at most ${releaseNotesMost} characters`,
    );
  for (const [field, value] of Object.entries({
    generateNotes,
    draft,
    prerelease,
  }))
    if (value !== undefined && typeof value !== "boolean")
      return invalid(field, "must be true or false");
  const isDraft = draft === true;
  const isPrerelease = prerelease === true;
  // A draft that may have been saved is never sent again, and nothing
  // GitHub says now could show it wasn't.
  if (isDraft && progress.releaseSent)
    return {
      status: "unknown",
      message: `GitHub's answer was lost, so the draft release for ${tag} may have been saved; it wasn't sent again. Check the repository's draft releases.`,
      output: { tag, ...(progress.commit && { commit: progress.commit }) },
    };
  const tagged = await tagTarget(api, repo, tag);
  // Refused, or unknown (by `attempt`) while a release sent before may be
  // there: one outlives its tag.
  if (!tagged)
    return {
      status: "refused",
      message: `There's no tag ${tag} on GitHub; create it first with create_tag (both can be proposed together, the tag first).`,
      errors: [{ field: "tag", message: "isn't on GitHub" }],
    };
  if (tagged.type !== "commit")
    return {
      status: "conflict",
      message: `The tag ${tag} points to a ${tagged.type}, not a commit, so it can't have a release.`,
      output: { tag },
    };
  // The tag's commit, read once: a tag moved between tries isn't followed.
  progress.commit ??= tagged.sha.toLowerCase();
  const commit = progress.commit;
  const release = await publishedRelease(api, repo, tag);
  // Where the tag is once the release was found, not before: one moved and
  // published at meanwhile isn't taken for a release at this commit.
  if (release)
    return existingRelease(
      tag,
      commit,
      release,
      await tagTarget(api, repo, tag),
      progress,
    );
  // Sent, its answer lost, and not found: it may have been published and
  // removed since, so it's never sent again.
  if (progress.releaseSent)
    return {
      status: "unknown",
      message: `GitHub's answer was lost and no release for ${tag} is there now, so it may have been published and removed since; it wasn't sent again. Check the repository's releases.`,
      output: { tag, commit },
    };
  if (!sameCommit(tagged.sha, commit))
    return {
      status: progress.unsure ? "unknown" : "conflict",
      message: `The tag ${tag} was moved from ${short(commit)} to ${short(tagged.sha)} meanwhile, so nothing more was sent.`,
      output: { tag, commit: tagged.sha.toLowerCase() },
    };
  if (progress.resuming)
    return notResent(
      isDraft
        ? `a draft for ${tag} (it can't find one by its tag)`
        : `a release for ${tag}`,
    );
  // No published release, and none sent by this try's run: whatever an
  // interrupted run sent didn't publish one that's still there.
  if (!isDraft) progress.unsure = false;
  progress.releaseSent = true;
  let made: unknown;
  try {
    // Known limit: GitHub publishes at the tag, so one force-moved since it
    // was read above takes the release with it, and one deleted since is
    // made again at this commit.
    ({ body: made } = await send(api, progress, `${repo.path}/releases`, {
      tag_name: tag,
      target_commitish: commit,
      ...(name && { name }),
      ...(notes && { body: notes }),
      ...(generateNotes === true && { generate_release_notes: true }),
      draft: isDraft,
      prerelease: isPrerelease,
    }));
  } catch (error) {
    // Published meanwhile, by someone else or a run whose answer was lost.
    if (error instanceof GitHubError && error.kind === "unprocessable") {
      const now = await publishedRelease(api, repo, tag);
      if (now)
        return existingRelease(
          tag,
          commit,
          now,
          await tagTarget(api, repo, tag),
          progress,
        );
    }
    throw error;
  }
  const url =
    isObject(made) && typeof made.html_url === "string"
      ? made.html_url.slice(0, 500)
      : undefined;
  return {
    status: "done",
    message: `${isDraft ? "Saved a draft" : isPrerelease ? "Published a prerelease" : "Published a release"} for ${tag} at ${short(commit)}.`,
    output: {
      tag,
      commit,
      draft: isDraft,
      prerelease: isPrerelease,
      ...(url && { url }),
    },
  };
}
