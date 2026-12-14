// GitHub, with the credential of the projects' sources: the repositories
// projects use, looked up by name, their tags and releases, and, under the
// owner's approval, a new tag. A tag is never moved or deleted:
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
import { commitSha, refName } from "./description.ts";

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
  for (let page = 1; out.length < limit; page++) {
    const { body } = await get(
      api,
      `${path}?per_page=${size}&page=${page}`,
      listBytes,
    );
    if (!Array.isArray(body))
      throw new GitHubError("unreachable", "GitHub's answer isn't a list.");
    for (const entry of body) {
      const value = map(entry);
      if (value !== undefined && out.length < limit) out.push(value);
    }
    more = body.length >= size;
    if (!more) break;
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
  /** GitHub refused the credential, so the rest would be refused too. */
  stop?: boolean;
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
/** Whether a write was sent, so a lost answer means it may have happened. */
interface Sent {
  any: boolean;
}
const invalid = (field: string, message: string): ItemOutcome => ({
  status: "refused",
  message: `Nothing was sent: ${field} ${message}.`,
  errors: [{ field, message }],
});

/**
 * Runs an approval's items, as signed, each reported as it ends. Every
 * write checks what's there first, so running it again, after a restart or
 * a lost answer, finds what the first run made and changes nothing.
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
  let stopped = ctx.api.hasCredential
    ? undefined
    : "There's no credential for the projects' sources, so nothing was sent.";
  for (const index of work.pending) {
    const item = approval.items.find((x) => x.index === index);
    const input = isObject(item?.input.input) ? item.input.input : undefined;
    const outcome: ItemOutcome = stopped
      ? { status: "failed", message: stopped }
      : !item || !input
        ? { status: "failed", message: "This item can't be sent to GitHub." }
        : await attempt(ctx, repo, (sent) =>
            item.operation === "create_tag"
              ? createTag(ctx.api, repo, input, sent)
              : Promise.resolve<ItemOutcome>({
                  status: "failed",
                  message: `GitHub has no write "${clip(item.operation, 64)}".`,
                }),
          );
    if (outcome.stop) stopped = outcome.message;
    const { stop: _stop, ...result } = outcome;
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
  write: (sent: Sent) => Promise<ItemOutcome>,
): Promise<ItemOutcome> {
  const sent: Sent = { any: false };
  let last = "";
  for (let n = 0; n < attempts; n++) {
    if (n) await new Promise((ok) => setTimeout(ok, ctx.retryMs * n));
    try {
      return await write(sent);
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
      if (missing)
        return { status: sent.any ? "failed" : "refused", message: missing };
      return {
        status: "failed",
        message: clip(error.message),
        ...(error.kind === "unauthorized" && { stop: true }),
      };
    }
  }
  return sent.any
    ? {
        status: "unknown",
        message:
          `GitHub's answer was lost, so it may have been made: ${last}`.slice(
            0,
            500,
          ),
      }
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
    // GitHub answers 422 for a commit it doesn't have; a 404 is the
    // repository's, unless the repository is there after all.
    if (error instanceof GitHubError && error.kind === "unprocessable")
      return undefined;
    if (
      error instanceof GitHubError &&
      error.kind === "not_found" &&
      !(await repositoryGone(api, repo))
    )
      return undefined;
    throw error;
  }
}
/**
 * What refs/tags/{tag} points to, an annotated tag peeled to its commit,
 * or nothing when there's no such tag.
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
    if (error instanceof GitHubError && error.kind === "not_found")
      return undefined;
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
  for (let depth = 0; target.type === "tag" && depth < 5; depth++) {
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
  if (target.type === "commit" && target.sha.toLowerCase() === commit)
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
  sent: Sent,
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
  let object = sha;
  if (message) {
    sent.any = true;
    const { body } = await post(api, `${repo.path}/git/tags`, {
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
    sent.any = true;
    await post(api, `${repo.path}/git/refs`, {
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
