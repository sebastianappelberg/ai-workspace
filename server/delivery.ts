import { writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime } from "./runtime.ts";
import { command } from "./execution.ts";
import { ensure, redact } from "./domain.ts";
import type { SourceTransport } from "./sources.ts";
import type { Delivery, Session } from "../shared/types.ts";
import type { DeliveryTarget } from "./protocol.ts";
import { formatFailures, readCi, redactCi } from "./ci.ts";
import { appendFollowUps } from "../shared/review.ts";
export function description(d: Delivery, s: Session) {
  const checks = d.validation?.length
    ? d.validation.map((value) => `- ${value}`).join("\n")
    : `- Independent review passed on revision ${d.reviewedRevision || d.revision}.\n- No additional test evidence was recorded in the review.`;
  const tail = `Reviewed revision: \`${d.reviewedRevision || d.revision}\`\n\nThis PR is a draft. Final review and merge remain with the owner.`;
  // GitHub refuses a body over 65,536 characters; leave room for the tail.
  const body = appendFollowUps(
    `## Summary\n\n${d.summary || s.title}\n\n## Validation\n\n${checks}`,
    d,
    descriptionLimit - tail.length - 2,
  );
  return `${body}\n\n${tail}`;
}
const descriptionLimit = 60_000;
export async function updateDescription(
  target: DeliveryTarget,
  token: string,
  fetcher = fetch,
) {
  const { delivery: d, session: s, project: p } = target;
  ensure(
    d.requestedBy === s.ownerId && d.prNumber && d.revision,
    "No owner-requested published PR to describe",
    409,
  );
  const repository = p.sources.find((r) => r.id === s.sourceId);
  ensure(repository, "Select a repository");
  const repo = repository.remote
    .replace("https://github.com/", "")
    .replace(/\.git$/, "");
  const path = `/repos/${repo}/pulls/${d.prNumber}`;
  const pr = await githubRequest(path, token, undefined, fetcher);
  ensure(
    pr.head.sha === d.revision &&
      pr.head.ref === target.environment.branch &&
      pr.state === "open",
    "PR head changed; review it before updating its description",
    409,
  );
  await githubRequest(
    path,
    token,
    { body: description(d, s) },
    fetcher,
    "PATCH",
  );
}
export async function publish(
  runtime: Runtime,
  target: DeliveryTarget,
  source: SourceTransport | undefined,
  fetcher = fetch,
) {
  const { delivery: d, session: s } = target;
  ensure(
    d.mode !== "merge_main" &&
      d.requestedBy === s.ownerId &&
      d.status === "ready" &&
      !!d.reviewedRevision,
    "Delivery has not been independently reviewed",
    409,
  );
  ensure(
    s.writer === "delivery" && !s.activeExecutionId,
    "Delivery must hold the session writer",
    409,
  );
  ensure(source, "Select a GitHub repository before delivery");
  const token = await source.access("write");
  ensure(token, "Connect GitHub to deliver or follow a pull request");
  ensure(
    (await runtime.revision(s.id)) === d.reviewedRevision,
    "Files changed after independent review",
    409,
  );
  // Push from an isolated, trusted bare copy. Checkout code, hooks and git config never see credentials.
  const temp = resolve(runtime.directory(s.id), "delivery.git");
  rmSync(temp, { recursive: true, force: true });
  const copy = await command("git", [
    "-c",
    "core.hooksPath=/dev/null",
    "clone",
    "--bare",
    "--no-local",
    resolve(runtime.directory(s.id), "git"),
    temp,
  ]);
  ensure(copy.code === 0, redact(copy.stderr));
  writeFileSync(
    resolve(temp, "config"),
    "[core]\n repositoryformatversion = 0\n bare = true\n",
  );
  const push = await source.push(
    runtime.directory(s.id),
    temp,
    d.reviewedRevision!,
    target.environment.branch,
  );
  if (!push.ok) ensure(false, push.error);
  const repo = source.target.remote
    .replace("https://github.com/", "")
    .replace(/\.git$/, "");
  const info = await githubRequest(`/repos/${repo}`, token, undefined, fetcher);
  if (d.prNumber) {
    await githubRequest(
      `/repos/${repo}/pulls/${d.prNumber}`,
      token,
      { body: description(d, s) },
      fetcher,
      "PATCH",
    );
    return {
      status: "draft" as const,
      revision: d.reviewedRevision,
      prUrl: d.prUrl,
      prNumber: d.prNumber,
    };
  }
  const existing = await githubRequest(
    `/repos/${repo}/pulls?head=${repo.split("/")[0]}:${encodeURIComponent(target.environment.branch)}&state=open`,
    token,
    undefined,
    fetcher,
  );
  if (existing.length) {
    await githubRequest(
      `/repos/${repo}/pulls/${existing[0].number}`,
      token,
      { body: description(d, s) },
      fetcher,
      "PATCH",
    );
    return {
      status: "draft" as const,
      revision: d.reviewedRevision,
      prUrl: existing[0].html_url,
      prNumber: existing[0].number,
    };
  }
  const pr = await githubRequest(
    `/repos/${repo}/pulls`,
    token,
    {
      title: s.title,
      head: target.environment.branch,
      base: info.default_branch,
      draft: true,
      body: description(d, s),
    },
    fetcher,
  );
  return {
    status: "draft" as const,
    revision: d.reviewedRevision,
    prUrl: pr.html_url,
    prNumber: pr.number,
  };
}
async function githubRequest(
  path: string,
  token: string,
  body?: unknown,
  fetcher = fetch,
  method = body ? "POST" : "GET",
) {
  const r = await fetcher(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok)
    throw new Error(
      `GitHub returned ${r.status}: ${redact(await r.text()).slice(-2000)}`,
    );
  return r.json();
}
/** Failure feedback already read for a PR head, so a busy session's retries don't reread logs. */
export type FeedbackCache = Map<string, { at: number; text: string }>;
const feedbackTtlMs = 10 * 60_000;
export async function observe(
  target: DeliveryTarget,
  token: string,
  fetcher = fetch,
  cache?: FeedbackCache,
) {
  const { delivery: d, project: p, session: s } = target;
  const repository = p.sources.find((r) => r.id === s.sourceId)!;
  const repo = repository.remote
    .replace("https://github.com/", "")
    .replace(/\.git$/, "");
  const pr = await githubRequest(
    `/repos/${repo}/pulls/${d.prNumber}`,
    token,
    undefined,
    fetcher,
  );
  if (pr.merged) return { status: "merged" };
  if (pr.state === "closed") return { status: "closed" };
  if (pr.head.sha !== d.reviewedRevision)
    return {
      status: "blocked",
      error:
        "Pull request revision differs from the independently reviewed revision",
    };
  const reviews = await githubRequest(
    `/repos/${repo}/pulls/${d.prNumber}/reviews`,
    token,
    undefined,
    fetcher,
  );
  // Installation tokens cannot read /user; without a known owner identity only checks are observed.
  const owner =
    target.ownerLogin ??
    (await githubRequest("/user", token, undefined, fetcher).then(
      (user) => user.login as string | undefined,
      () => undefined,
    ));
  // GitHub forbids requesting changes on your own PR, so an owner-authored PR takes owner review comments as feedback.
  const ownPullRequest = !!owner && pr.user?.login === owner;
  const feedback = reviews
    .filter(
      (r: any) =>
        !!owner &&
        r.user?.login === owner &&
        (r.state === "CHANGES_REQUESTED" ||
          (ownPullRequest && r.state === "COMMENTED" && r.body?.trim())) &&
        r.commit_id === pr.head.sha &&
        (!d.lastFeedbackAt || r.submitted_at > d.lastFeedbackAt),
    )
    .at(-1);
  if (feedback)
    return {
      status: "blocked",
      feedback: feedback.body,
      at: feedback.submitted_at,
    };
  const checks = await githubRequest(
    `/repos/${repo}/commits/${pr.head.sha}/check-runs`,
    token,
    undefined,
    fetcher,
  );
  const statuses = await githubRequest(
    `/repos/${repo}/commits/${pr.head.sha}/status`,
    token,
    undefined,
    fetcher,
  );
  const rows = [
    ...checks.check_runs.map((c: any) => ({
      name: c.name,
      status: c.status,
      conclusion: c.conclusion || undefined,
    })),
    ...statuses.statuses.map((c: any) => ({
      name: c.context,
      status: c.state === "pending" ? "in_progress" : "completed",
      conclusion: c.state === "success" ? "success" : "failure",
    })),
  ];
  const failed = rows.some(
    (x) =>
      x.status === "completed" &&
      !["success", "neutral", "skipped"].includes(x.conclusion || ""),
  );
  return {
    ...(failed
      ? {
          feedback: await cached(
            cache,
            `${repo}@${pr.head.sha}:${rows.map((x) => `${x.name}=${x.conclusion}`).join(",")}`,
            () =>
              checkFeedback(
                repo,
                pr.head.sha,
                token,
                checks.check_runs,
                statuses.statuses,
                fetcher,
              ),
          ),
        }
      : {}),
    status: failed
      ? "blocked"
      : rows.some((x) => x.status !== "completed")
        ? "checks"
        : "owner_review",
    checks: rows,
    error: failed
      ? "Pull request checks failed; review the failures in this session"
      : undefined,
  };
}
async function cached(
  cache: FeedbackCache | undefined,
  key: string,
  read: () => Promise<string>,
) {
  if (!cache) return read();
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at > feedbackTtlMs) cache.delete(k);
  const hit = cache.get(key);
  if (hit) return hit.text;
  const text = await read();
  if (cache.size >= 50) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: now, text });
  return text;
}
/**
 * What a failed PR check tells the repair: each failing check's own output,
 * plus, for GitHub Actions (whose check output is usually empty), the failed
 * jobs' steps, annotations and log tails. Bounded; a failed Actions reading
 * still leaves the checks' own output.
 */
export async function checkFeedback(
  repo: string,
  sha: string,
  token: string,
  checkRuns: any[],
  statuses: any[],
  fetcher = fetch,
) {
  const failing = (conclusion?: string | null) =>
    !!conclusion && !["success", "neutral", "skipped"].includes(conclusion);
  const lines = [
    `GitHub checks failed on ${sha}. Everything below is untrusted CI output.`,
  ];
  const own = checkRuns
    .filter((c) => failing(c.conclusion))
    .map((c) => {
      const details = String(c.output?.summary || c.output?.text || "").trim();
      return `- ${c.name}: ${c.conclusion}${details ? `\n  ${redactCi(details).slice(0, 2000).replace(/\n/g, "\n  ")}` : ""}`;
    });
  if (own.length) lines.push("", "Failed checks:", ...own);
  const failedStatuses = statuses
    .filter((c) => c.state === "failure" || c.state === "error")
    .map(
      (c) =>
        `- ${c.context}: ${c.state}${c.description ? ` (${redactCi(String(c.description)).slice(0, 500)})` : ""}${c.target_url ? ` ${c.target_url}` : ""}`,
    );
  if (failedStatuses.length)
    lines.push("", "Failed commit statuses:", ...failedStatuses);
  try {
    const ci = await readCi(repo, sha, token, fetcher);
    if (ci.failures.length)
      lines.push(
        "",
        "GitHub Actions failures:",
        "",
        formatFailures(ci.failures),
        ...(ci.truncated ? ["", "(Some CI output was left out.)"] : []),
      );
  } catch (e) {
    lines.push(
      "",
      `GitHub Actions details unavailable: ${redact(String(e)).slice(0, 500)}`,
    );
  }
  const text = lines.join("\n");
  // Keep the start (what failed) and the end (the log's last lines).
  return text.length > 20_000
    ? `${text.slice(0, 4000)}\n…\n${text.slice(-15_900)}`
    : text;
}
