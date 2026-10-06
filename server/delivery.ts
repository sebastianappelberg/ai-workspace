import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime } from "./runtime.ts";
import { command } from "./execution.ts";
import { ensure, redact } from "./domain.ts";
import { gitCredentialSetup } from "./repository-clone.ts";
import type {
  Delivery,
  Session,
  Project,
  Environment,
} from "../shared/types.ts";
export interface DeliveryTarget {
  delivery: Delivery;
  session: Session;
  project: Project;
  environment: Environment;
  /** GitHub login of the connected owner, when known. */
  ownerLogin?: string;
}
export function description(d: Delivery, s: Session) {
  const checks = d.validation?.length
    ? d.validation.map((value) => `- ${value}`).join("\n")
    : `- Independent review passed on revision ${d.reviewedRevision || d.revision}.\n- No additional test evidence was recorded in the review.`;
  return `## Summary\n\n${d.summary || s.title}\n\n## Validation\n\n${checks}\n\nReviewed revision: \`${d.reviewedRevision || d.revision}\`\n\nThis PR is a draft. Final review and merge remain with the owner.`;
}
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
  const repository = p.repositories.find((r) => r.id === s.repositoryId);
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
  token: string,
  fetcher = fetch,
) {
  const { delivery: d, session: s, project: p } = target;
  ensure(
    d.requestedBy === s.ownerId && d.status === "ready" && !!d.reviewedRevision,
    "Delivery has not been independently reviewed",
    409,
  );
  ensure(
    s.writer === "delivery" && !s.activeExecutionId,
    "Delivery must hold the session writer",
    409,
  );
  const repository = p.repositories.find((r) => r.id === s.repositoryId);
  ensure(repository, "Select a GitHub repository before delivery");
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
  const push = await command(
    "sh",
    [
      "-eu",
      "-c",
      `${gitCredentialSetup}\ngit_with_credentials -c core.hooksPath=/dev/null -c http.followRedirects=false --git-dir "$DELIVERY_GIT" push "$DELIVERY_REMOTE" "$DELIVERY_REVISION:refs/heads/$DELIVERY_BRANCH"`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: runtime.directory(s.id),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        DELIVERY_TOKEN: token,
        DELIVERY_GIT: temp,
        DELIVERY_REMOTE: repository.remote,
        DELIVERY_REVISION: d.reviewedRevision,
        DELIVERY_BRANCH: target.environment.branch,
      },
    },
  );
  ensure(push.code === 0, redact(push.stderr.split(token).join("[redacted]")));
  const repo = repository.remote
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
      status: "draft",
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
      status: "draft",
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
    status: "draft",
    revision: d.reviewedRevision,
    prUrl: pr.html_url,
    prNumber: pr.number,
  };
}
export async function githubRequest(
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
export async function observe(
  target: DeliveryTarget,
  token: string,
  fetcher = fetch,
) {
  const { delivery: d, project: p, session: s } = target;
  const repository = p.repositories.find((r) => r.id === s.repositoryId)!;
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
          feedback: JSON.stringify(
            checks.check_runs
              .filter(
                (x: any) =>
                  x.conclusion &&
                  !["success", "neutral", "skipped"].includes(x.conclusion),
              )
              .map((x: any) => ({
                name: x.name,
                details: x.output?.summary || x.output?.text,
              })),
          ).slice(-20_000),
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
