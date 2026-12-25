// GitHub's REST API as this integration uses it: one request and what went
// wrong with it, the repository a job names, lists page by page, and commits.
import { redact } from "../../contract/redact.ts";
import type { ResourceIdentity } from "../../contract/runner-protocol.ts";
import type {
  Api,
  ApiOptions,
  ApiResponse,
} from "../../contract/integration.ts";

/** What GitHub's REST API expects of every request. */
export const githubHeaders = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "workbench-operations-runner",
};
const listBytes = 5 * 1024 * 1024;
export const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);
export const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export const text = (value: unknown, max = 200) =>
  typeof value === "string" ? value.slice(0, max) : undefined;
export const login = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const repoName = /^[\w.-]{1,100}$/;
export const fullSha = /^[0-9a-f]{40}$/;
export const short = (sha: string) => sha.slice(0, 7);
export const sameCommit = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();
export const enc = encodeURIComponent;

type Failure =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  /** Renamed or transferred: GitHub redirects to where it is now. */
  | "moved"
  | "conflict"
  | "unprocessable"
  /** What was asked isn't something GitHub could be asked. */
  | "invalid"
  | "unreachable";
export class GitHubError extends Error {
  readonly kind: Failure;
  constructor(kind: Failure, message: string) {
    super(message);
    this.kind = kind;
  }
}
interface Answer {
  status: number;
  body: unknown;
  /** Only its end was kept: `tail` was asked for and it was longer. */
  dropped?: boolean;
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
export async function request(
  api: Api,
  method: string,
  path: string,
  body?: unknown,
  options: ApiOptions & { accept?: string } = {},
): Promise<Answer> {
  const { accept, ...sending } = options;
  let response: ApiResponse;
  let raw: string;
  try {
    response = await api.fetch(
      path,
      {
        method,
        headers: {
          ...githubHeaders,
          ...(accept && { Accept: accept }),
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
      { ...sending, maxBytes: options.maxBytes ?? 1024 * 1024 },
    );
    raw = await response.text();
  } catch (error) {
    throw new GitHubError(
      "unreachable",
      `GitHub couldn't be reached: ${clip(error, 300)}`,
    );
  }
  const status = response.status;
  const ok = status >= 200 && status < 300;
  let parsed: unknown = raw;
  // Asked for as text, only a refusal is JSON.
  if (!accept || !ok)
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
  if (ok)
    return {
      status,
      body: parsed,
      ...(response.dropped && { dropped: true }),
    };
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
export const get = (api: Api, path: string, maxBytes?: number) =>
  request(api, "GET", path, undefined, { maxBytes });
export const post = (api: Api, path: string, body: unknown) =>
  request(api, "POST", path, body);
/** Said of the repository itself: gone, renamed or out of the credential's reach. */
export const repositoryLevel = (error: unknown): error is GitHubError =>
  error instanceof GitHubError &&
  (error.kind === "not_found" ||
    error.kind === "forbidden" ||
    error.kind === "moved");

/** The repository a job names, as `owner/name` parts, or nothing. */
export function repositoryOf(r: ResourceIdentity | undefined) {
  if (!r || r.resourceType !== "repository") return undefined;
  if (!login.test(r.externalAccountId) || !repoName.test(r.name))
    return undefined;
  return {
    owner: r.externalAccountId,
    name: r.name,
    path: `/repos/${enc(r.externalAccountId)}/${enc(r.name)}`,
  };
}
export type Repository = NonNullable<ReturnType<typeof repositoryOf>>;

/**
 * A list, page by page, until it has `limit` or GitHub has no more. `under`
 * names the property of an answer that wraps its list in an object.
 */
export async function list<T>(
  api: Api,
  path: string,
  limit: number,
  pageSize: number,
  map: (entry: unknown) => T | undefined,
  under?: string,
) {
  const out: T[] = [];
  const size = Math.min(pageSize, limit);
  let more = false;
  for (let page = 1; out.length < limit && !more; page++) {
    const { body } = await get(
      api,
      `${path}${path.includes("?") ? "&" : "?"}per_page=${size}&page=${page}`,
      listBytes,
    );
    const entries = under && isObject(body) ? body[under] : body;
    if (!Array.isArray(entries))
      throw new GitHubError("unreachable", "GitHub's answer isn't a list.");
    for (const entry of entries) {
      const value = map(entry);
      if (value === undefined) continue;
      // One left out to honour the limit: there's more.
      if (out.length < limit) out.push(value);
      else more = true;
    }
    if (entries.length < size) break;
    // A full page: GitHub may have more past it.
    if (out.length >= limit) more = true;
  }
  return { items: out, more };
}
export const limitOf = (value: unknown, fallback: number, most: number) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1
    ? Math.min(value, most)
    : fallback;

/**
 * What's wrong with the repository itself, or nothing while it's there for
 * the credential: a 404 or 403 on it means it was deleted or made private
 * since it was linked, a redirect that it was renamed or transferred.
 */
export async function repositoryGone(api: Api, repo: Repository) {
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
export async function absent(api: Api, repo: Repository, error: unknown) {
  if (!(error instanceof GitHubError) || error.kind !== "not_found")
    throw error;
  const gone = await repositoryGone(api, repo);
  if (gone) throw new GitHubError("not_found", gone);
  return true;
}
/** A commit GitHub has, by its full SHA, or nothing when it hasn't. */
export async function resolveCommit(
  api: Api,
  repo: Repository,
  commit: string,
) {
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
