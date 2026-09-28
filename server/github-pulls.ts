import type {
  PullRequestCheck,
  PullRequestObservation,
  WorkItem,
} from "../shared/types.ts";
import type { PullRequestActions, PullRequestTarget } from "./pull-requests.ts";

// The worker's GitHub client for pull requests. It runs with the delivery
// credential, outside any agent container, and only reads or changes the
// pull request of a work item.

type Fetcher = typeof fetch;
/** owner/name of a github.com remote. */
export function repositoryPath(remote: string) {
  const url = new URL(remote.replace(/\.git$/, ""));
  const parts = url.pathname.slice(1).split("/");
  if (
    url.hostname !== "github.com" ||
    parts.length !== 2 ||
    !parts.every((part) => /^[\w.-]+$/.test(part))
  )
    throw new Error("Pull requests require a GitHub repository");
  return parts.join("/");
}
async function github<T>(
  path: string,
  token: string,
  fetcher: Fetcher,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetcher(
    path.startsWith("https://") ? path : `https://api.github.com${path}`,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok)
    throw new Error(
      `GitHub answered ${response.status} for ${init.method || "GET"} ${path.replace(/^https:\/\/api\.github\.com/, "")}`,
    );
  return (await response.json()) as T;
}
/** Draft state changes exist only in GitHub's GraphQL API. */
async function graphql(
  query: string,
  pullRequestId: string,
  token: string,
  fetcher: Fetcher,
) {
  const result = await github<{ errors?: { message: string }[] }>(
    "/graphql",
    token,
    fetcher,
    {
      method: "POST",
      body: JSON.stringify({ query, variables: { id: pullRequestId } }),
    },
  );
  if (result.errors?.length)
    throw new Error(`GitHub GraphQL: ${result.errors[0].message}`);
}
export const setDraft = (
  pullRequestId: string,
  draft: boolean,
  token: string,
  fetcher: Fetcher = fetch,
) =>
  graphql(
    draft
      ? "mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { clientMutationId } }"
      : "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { clientMutationId } }",
    pullRequestId,
    token,
    fetcher,
  );

interface PullRequestJson {
  number: number;
  node_id: string;
  html_url: string;
  state: "open" | "closed";
  merged?: boolean;
  merged_at?: string | null;
  draft?: boolean;
  mergeable?: boolean | null;
  mergeable_state?: string;
  head: { sha: string };
}
interface CheckRunJson {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  details_url?: string;
  app?: { slug?: string };
  check_suite?: { id: number };
  output?: {
    title?: string | null;
    summary?: string | null;
    text?: string | null;
  };
}
interface UserJson {
  login: string;
  type?: string;
}
const passing = new Set(["success", "neutral", "skipped"]);
/** How much of each comment the implementer is handed. */
const commentLimit = 4000;
/** Log lines without their timestamps and colors, which only cost tokens. */
function cleanLog(text: string) {
  return text
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/^\S+Z /gm, "")
    .slice(-6000);
}

/** Reads what the workspace needs to know about a work item's pull request. */
export async function readPullRequest(
  target: PullRequestTarget,
  token: string,
  fetcher: Fetcher = fetch,
): Promise<PullRequestObservation & { nodeId: string }> {
  const repo = repositoryPath(target.remote);
  const get = <T>(path: string) => github<T>(path, token, fetcher);
  const pull = await get<PullRequestJson>(
    `/repos/${repo}/pulls/${target.number}`,
  );
  const sha = pull.head.sha;
  const [runs, combined, comments, preview] = await Promise.all([
    get<{ check_runs: CheckRunJson[] }>(
      `/repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    ),
    get<{
      statuses: {
        context: string;
        state: string;
        target_url?: string | null;
        description?: string | null;
      }[];
    }>(`/repos/${repo}/commits/${sha}/status`),
    feedback(repo, target, token, fetcher),
    previewUrl(repo, sha, token, fetcher),
  ]);
  // A rerun adds a check run to the same suite under the same name; the newest
  // one counts. Workflows may share job names, so the suite tells them apart.
  const latest = new Map<string, CheckRunJson>();
  for (const run of runs.check_runs) {
    const key = `${run.check_suite?.id ?? ""}/${run.name}`;
    if ((latest.get(key)?.id ?? -1) < run.id) latest.set(key, run);
  }
  const checks: (PullRequestCheck & { log?: string })[] = [...latest].map(
    ([key, run]) => {
      const rerunnable = run.app?.slug === "github-actions";
      const status =
        run.status !== "completed"
          ? "pending"
          : passing.has(run.conclusion || "")
            ? "passed"
            : "failed";
      return {
        id: String(run.id),
        key,
        name: run.name,
        status,
        url: run.html_url || run.details_url,
        rerunnable,
        log:
          status === "failed" && !rerunnable
            ? [run.output?.title, run.output?.summary, run.output?.text]
                .filter(Boolean)
                .join("\n\n")
                .slice(-6000) || undefined
            : undefined,
      };
    },
  );
  // Job logs are downloaded only when every check has finished, which is when
  // the workspace reruns or repairs failures.
  if (target.readLogs && !checks.some((check) => check.status === "pending"))
    await Promise.all(
      checks
        .filter((check) => check.status === "failed" && check.rerunnable)
        .map(async (check) => {
          check.log = await jobLog(repo, check.id, token, fetcher);
        }),
    );
  for (const status of combined.statuses)
    checks.push({
      id: `status:${status.context}`,
      key: `status:${status.context}`,
      name: status.context,
      status:
        status.state === "success"
          ? "passed"
          : status.state === "pending"
            ? "pending"
            : "failed",
      url: status.target_url || undefined,
      log: status.description || undefined,
    });
  return {
    nodeId: pull.node_id,
    state: pull.merged || pull.merged_at ? "merged" : pull.state,
    draft: !!pull.draft,
    headCommit: sha,
    conflicting: pull.mergeable === false || pull.mergeable_state === "dirty",
    checks,
    feedback: comments,
    previewUrl: preview,
  };
}
async function jobLog(
  repo: string,
  id: string,
  token: string,
  fetcher: Fetcher,
) {
  try {
    // GitHub redirects to a signed download; fetch drops the token on the way.
    const response = await fetcher(
      `https://api.github.com/repos/${repo}/actions/jobs/${id}/logs`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(30_000),
      },
    );
    return response.ok ? cleanLog(await response.text()) : undefined;
  } catch {
    return undefined;
  }
}
/** Reviews and comments by people since the workspace last handed feedback on. */
async function feedback(
  repo: string,
  target: PullRequestTarget,
  token: string,
  fetcher: Fetcher,
): Promise<PullRequestObservation["feedback"]> {
  const since = target.since
    ? `&since=${encodeURIComponent(target.since)}`
    : "";
  const get = <T>(path: string) => github<T>(path, token, fetcher);
  const [reviews, lineComments, comments] = await Promise.all([
    get<
      {
        id: number;
        user: UserJson | null;
        body: string | null;
        state: string;
        submitted_at?: string;
      }[]
    >(`/repos/${repo}/pulls/${target.number}/reviews?per_page=100`),
    get<
      {
        id: number;
        user: UserJson | null;
        body: string;
        path: string;
        line?: number | null;
        original_line?: number | null;
        created_at: string;
      }[]
    >(`/repos/${repo}/pulls/${target.number}/comments?per_page=100${since}`),
    get<
      { id: number; user: UserJson | null; body: string; created_at: string }[]
    >(`/repos/${repo}/issues/${target.number}/comments?per_page=100${since}`),
  ]);
  const person = (user: UserJson | null) =>
    !!user && user.type !== "Bot" && !user.login.endsWith("[bot]");
  const clip = (body: string) => body.slice(0, commentLimit);
  return [
    ...reviews
      .filter(
        (review) =>
          person(review.user) &&
          review.submitted_at &&
          (review.state === "CHANGES_REQUESTED" ||
            (review.state === "COMMENTED" && review.body?.trim())),
      )
      .map((review) => ({
        id: `review:${review.id}`,
        author: review.user!.login,
        createdAt: review.submitted_at!,
        body: clip(review.body?.trim() || "Requested changes."),
      })),
    ...lineComments
      .filter((comment) => person(comment.user))
      .map((comment) => ({
        id: `line:${comment.id}`,
        author: comment.user!.login,
        createdAt: comment.created_at,
        body: clip(comment.body),
        path: comment.path,
        line: comment.line ?? comment.original_line ?? undefined,
      })),
    ...comments
      .filter((comment) => person(comment.user))
      .map((comment) => ({
        id: `comment:${comment.id}`,
        author: comment.user!.login,
        createdAt: comment.created_at,
        body: clip(comment.body),
      })),
  ];
}
/** Preview hosts report their deployments to GitHub with an environment URL. */
async function previewUrl(
  repo: string,
  sha: string,
  token: string,
  fetcher: Fetcher,
) {
  const deployments = await github<{ statuses_url: string }[]>(
    `/repos/${repo}/deployments?sha=${sha}&per_page=5`,
    token,
    fetcher,
  );
  const statuses = await Promise.all(
    deployments.map((deployment) =>
      github<{ state: string; environment_url?: string | null }[]>(
        `${deployment.statuses_url}?per_page=1`,
        token,
        fetcher,
      ),
    ),
  );
  return (
    statuses
      .map(([status]) => status)
      .find(
        (status) =>
          status?.state === "success" &&
          status.environment_url?.startsWith("https://"),
      )?.environment_url || undefined
  );
}

export async function applyPullRequestActions(
  target: PullRequestTarget,
  pullRequestId: string,
  actions: PullRequestActions,
  token: string,
  fetcher: Fetcher = fetch,
) {
  const repo = repositoryPath(target.remote);
  for (const id of actions.rerun || [])
    if (/^\d+$/.test(id))
      await github(`/repos/${repo}/actions/jobs/${id}/rerun`, token, fetcher, {
        method: "POST",
      });
  if (actions.ready) await setDraft(pullRequestId, false, token, fetcher);
  if (actions.draft) await setDraft(pullRequestId, true, token, fetcher);
}

/**
 * What the owner reads first: what changed, where to look, and how it was
 * reviewed. The first implementation round describes the change; later rounds
 * describe the repairs on top of it.
 */
export function pullRequestBody(input: {
  remote: string;
  headCommit: string;
  work: Pick<WorkItem, "id" | "description" | "plan">;
  implementation?: string[];
  review?: string;
}) {
  const [change, ...repairs] = (input.implementation || [])
    .map((summary) => summary.trim())
    .filter(Boolean);
  const sections = [
    input.work.description.trim(),
    change && `## What changed\n\n${change.slice(-20_000)}`,
    ...repairs
      .slice(-5)
      .map(
        (summary, index, shown) =>
          `### Round ${repairs.length - shown.length + index + 2}\n\n${summary.slice(-4000)}`,
      ),
    `## Independent review\n\n${input.review?.trim() || "Passed with no findings."}`,
    input.work.plan.trim() &&
      `<details><summary>Approved plan</summary>\n\n${input.work.plan.trim().slice(0, 20_000)}\n\n</details>`,
    `---\nOpened by AI Workspace for work item \`${input.work.id}\`. It stays a draft while CI runs and the workspace repairs failures. Merging accepts the work; comments and requested changes go back to the agent.`,
  ];
  return githubFileLinks(
    sections.filter(Boolean).join("\n\n"),
    input.remote,
    input.headCommit,
  ).slice(0, 60_000);
}

/** Translate container file citations at publication, keeping stored notes local. */
export function githubFileLinks(
  markdown: string,
  remote: string,
  commit: string,
) {
  const base = `https://github.com/${repositoryPath(remote)}/blob/${encodeURIComponent(commit)}/`;
  // A plain destination may hold balanced parentheses, such as a route group.
  return markdown.replace(
    /(\]\(\s*)(?:<(\/repo\/[^<>\r\n]+)>|(\/repo\/(?:[^\s()]|\([^\s()]*\))+))(?=\s*(?:["'][^\r\n]*["']\s*)?\))/g,
    (match, prefix: string, angled: string | undefined, plain: string) => {
      const target = (angled || plain).slice("/repo/".length);
      const [file, fragment = ""] = target.split("#", 2);
      const location = file.match(/:([1-9]\d*)(?:-([1-9]\d*))?$/);
      const path = location ? file.slice(0, location.index) : file;
      let parts: string[];
      try {
        parts = path.split("/").map(decodeURIComponent);
      } catch {
        return match;
      }
      if (
        parts.some(
          (part) =>
            !part || part === "." || part === ".." || /[/\\]/.test(part),
        )
      )
        return match;
      const anchor = location
        ? `L${location[1]}${location[2] ? `-L${location[2]}` : ""}`
        : fragment;
      const url =
        base +
        parts
          .map((part) =>
            encodeURIComponent(part).replace(
              /[!'()*]/g,
              (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
            ),
          )
          .join("/") +
        (anchor ? `#${anchor}` : "");
      return `${prefix}${angled ? `<${url}>` : url}`;
    },
  );
}

/**
 * Opens the work item's draft pull request, or updates the open one for a new
 * push. A pull request under the owner's review becomes a draft again while
 * CI runs on the new commit.
 */
export async function upsertPullRequest(
  input: {
    remote: string;
    branch: string;
    base: string;
    title: string;
    body: string;
  },
  token: string,
  fetcher: Fetcher = fetch,
) {
  const repo = repositoryPath(input.remote);
  const [owner] = repo.split("/");
  const open = await github<PullRequestJson[]>(
    `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${input.branch}`)}`,
    token,
    fetcher,
  );
  const existing = open.find((pull) => !pull.merged_at);
  if (existing) {
    await github(`/repos/${repo}/pulls/${existing.number}`, token, fetcher, {
      method: "PATCH",
      body: JSON.stringify({ title: input.title, body: input.body }),
    });
    if (!existing.draft) await setDraft(existing.node_id, true, token, fetcher);
    return existing;
  }
  return github<PullRequestJson>(`/repos/${repo}/pulls`, token, fetcher, {
    method: "POST",
    body: JSON.stringify({
      title: input.title,
      head: input.branch,
      base: input.base,
      body: input.body,
      draft: true,
    }),
  });
}
