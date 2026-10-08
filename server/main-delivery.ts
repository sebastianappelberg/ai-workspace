import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime } from "./runtime.ts";
import { ensure, redact } from "./domain.ts";
import { gitCredentialArgs, hostGitEnvironment } from "./repository-clone.ts";
import { reviewVerdict } from "./providers.ts";
import type { DeliveryTarget } from "./delivery.ts";
import type { Artifact } from "../shared/types.ts";

const mainRef = "refs/remotes/workbench/main";
const repository = (target: DeliveryTarget) => {
  const repo = target.project.repositories.find(
    (r) => r.id === target.session.repositoryId,
  );
  ensure(repo, "Select a repository before merging into main");
  return repo;
};
const trustedConfig = "[core]\n repositoryformatversion = 0\n bare = true\n";
async function fetchMain(
  runtime: Runtime,
  id: string,
  git: string,
  remote: string,
  token: string,
) {
  const result = await runtime.run(
    "git",
    [
      ...gitCredentialArgs,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "http.followRedirects=false",
      "--git-dir",
      git,
      "fetch",
      "--no-tags",
      remote,
      `+refs/heads/main:${mainRef}`,
    ],
    { env: hostGitEnvironment(runtime.directory(id), token) },
  );
  ensure(
    result.code === 0,
    redact(
      (result.stderr || result.stdout).split(token || "\0").join("[redacted]"),
    ),
  );
  const head = await runtime.run("git", [
    "--git-dir",
    git,
    "rev-parse",
    "--verify",
    mainRef,
  ]);
  ensure(head.code === 0, "GitHub main branch is unavailable");
  return head.stdout.trim();
}

export async function integrateMain(
  runtime: Runtime,
  target: DeliveryTarget,
  token: string,
) {
  ensure(
    target.delivery.mode === "merge_main" &&
      target.delivery.requestedBy === target.session.ownerId &&
      target.session.writer === "agent",
    "No writer-authorized merge request",
    409,
  );
  const remote = repository(target).remote;
  const id = target.session.id;
  const pending = await runtime.mergeHead(id);
  const mainRevision =
    pending || (await fetchSessionMain(runtime, id, remote, token));
  return runtime.mergeMain(id, mainRevision);
}

// Credentials only reach a fresh repository with trusted config, never the session's
// own Git config. It borrows the session objects, so only new upstream objects are
// downloaded, and the session then fetches main from it without credentials.
async function fetchSessionMain(
  runtime: Runtime,
  id: string,
  remote: string,
  token: string,
) {
  const git = resolve(runtime.directory(id), "main-fetch.git");
  rmSync(git, { recursive: true, force: true });
  try {
    for (const path of ["objects/info", "refs/heads"])
      mkdirSync(resolve(git, path), { recursive: true, mode: 0o700 });
    writeFileSync(resolve(git, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(resolve(git, "config"), trustedConfig);
    writeFileSync(
      resolve(git, "objects/info/alternates"),
      resolve(runtime.directory(id), "git", "objects") + "\n",
    );
    const mainRevision = await fetchMain(runtime, id, git, remote, token);
    await runtime.git(id, [
      "fetch",
      "--no-tags",
      git,
      `+${mainRef}:${mainRef}`,
    ]);
    return mainRevision;
  } finally {
    rmSync(git, { recursive: true, force: true });
  }
}

// Reuse only the latest independent verdict, and only for byte-identical code.
export async function reusableMainReview(
  runtime: Runtime,
  id: string,
  artifacts: Artifact[],
  revision: string,
  mainRevision?: string,
) {
  const review = artifacts.filter((a) => a.kind === "review").at(-1);
  const verdict = review && reviewVerdict(review.content);
  if (!review?.revision || !review.executionId || !verdict?.passed) return;
  try {
    const revisions = [review.revision, revision];
    if (mainRevision)
      revisions.push(mainRevision, runtime.state(id)!.baseRevision);
    const [reviewedTree, tree, mainTree, baseTree] = (
      await runtime.git(id, [
        "rev-parse",
        ...revisions.map((r) => `${r}^{tree}`),
      ])
    ).split("\n");
    if (reviewedTree !== tree) return;
    // Dropping new upstream changes can leave our tree unchanged but needs review.
    if (
      mainRevision &&
      mainTree !== baseTree &&
      mainTree !== reviewedTree &&
      (
        await runtime.gitResult(id, [
          "merge-base",
          "--is-ancestor",
          mainRevision,
          review.revision,
        ])
      ).code !== 0
    )
      return;
    return review.id;
  } catch {
    /* Missing immutable review evidence requires a fresh review. */
  }
}

export async function publishMain(
  runtime: Runtime,
  target: DeliveryTarget,
  token: string,
) {
  const { delivery: d, session: s } = target;
  ensure(
    d.mode === "merge_main" &&
      d.requestedBy === s.ownerId &&
      d.status === "ready" &&
      d.reviewedRevision &&
      d.mainRevision,
    "Main merge has not been independently reviewed",
    409,
  );
  ensure(
    s.writer === "delivery" && !s.activeExecutionId && !s.readOnly,
    "Delivery must hold the writable session",
    409,
  );
  ensure(
    (await runtime.revision(s.id)) === d.reviewedRevision,
    "Files changed after independent review",
    409,
  );
  const repo = repository(target);
  const git = resolve(runtime.directory(s.id), "main-delivery.git");
  rmSync(git, { recursive: true, force: true });
  try {
    const copy = await runtime.run("git", [
      "-c",
      "core.hooksPath=/dev/null",
      "clone",
      "--bare",
      "--no-local",
      resolve(runtime.directory(s.id), "git"),
      git,
    ]);
    ensure(copy.code === 0, redact(copy.stderr));
    writeFileSync(resolve(git, "config"), trustedConfig);
    const ancestry = async (ancestor: string, descendant: string) =>
      (
        await runtime.run("git", [
          "--git-dir",
          git,
          "merge-base",
          "--is-ancestor",
          ancestor,
          descendant,
        ])
      ).code === 0;
    const merged = () => ({
      status: "merged" as const,
      revision: d.reviewedRevision,
      // Compare against the main it replaced so the link shows every delivered commit.
      commitUrl: `${repo.remote.replace(/\.git$/, "")}/compare/${d.mainRevision}...${d.reviewedRevision}`,
    });
    let remoteHead = await fetchMain(runtime, s.id, git, repo.remote, token);
    // Reconcile a push whose response was lost, including later commits on main.
    if (await ancestry(d.reviewedRevision, remoteHead)) return merged();
    if (
      remoteHead !== d.mainRevision ||
      !(await ancestry(remoteHead, d.reviewedRevision))
    )
      return { status: "integrating" as const, mainRevision: remoteHead };
    const push = await runtime.run(
      "git",
      [
        ...gitCredentialArgs,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "http.followRedirects=false",
        "--git-dir",
        git,
        "push",
        repo.remote,
        `${d.reviewedRevision}:refs/heads/main`,
      ],
      { env: hostGitEnvironment(runtime.directory(s.id), token) },
    );
    // A normal push rejects concurrent divergent updates; never overwrite main.
    remoteHead = await fetchMain(runtime, s.id, git, repo.remote, token);
    if (await ancestry(d.reviewedRevision, remoteHead)) return merged();
    if (remoteHead !== d.mainRevision)
      return { status: "integrating" as const, mainRevision: remoteHead };
    ensure(
      push.code === 0,
      redact(
        (push.stderr || push.stdout).split(token || "\0").join("[redacted]"),
      ),
    );
    throw new Error("GitHub did not retain the reviewed merge revision");
  } finally {
    rmSync(git, { recursive: true, force: true });
  }
}
