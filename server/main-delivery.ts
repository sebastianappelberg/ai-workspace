import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime } from "./runtime.ts";
import { ensure, redact } from "./domain.ts";
import { gitCredentialArgs, hostGitEnvironment } from "./repository-clone.ts";
import { reviewVerdict } from "./providers.ts";
import type { DeliveryTarget } from "./protocol.ts";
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
/** Used when the remote does not advertise its default branch. */
export const fallbackBranch = "main";
/** The branch `git ls-remote --symref <remote> HEAD` reports as the default. */
export function symrefBranch(output: string) {
  return /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output)?.[1];
}
/**
 * The remote's current default branch (e.g. `master`), which a main merge
 * integrates and pushes to. A remote that does not advertise it falls back
 * to the branch recorded on the repository, then to `main`.
 */
export async function resolveBaseBranch(
  runtime: Runtime,
  id: string,
  remote: string,
  token: string,
  known?: string,
) {
  const result = await runtime.run(
    "git",
    [
      ...gitCredentialArgs,
      "-c",
      "http.followRedirects=false",
      "ls-remote",
      "--symref",
      remote,
      "HEAD",
    ],
    { env: hostGitEnvironment(runtime.directory(id), token) },
  );
  ensure(
    result.code === 0,
    redact(
      (result.stderr || result.stdout).split(token || "\0").join("[redacted]"),
    ),
  );
  const branch = symrefBranch(result.stdout) ?? known ?? fallbackBranch;
  // The name becomes part of a refspec; refuse anything Git would not accept.
  const valid =
    !branch.startsWith("-") &&
    (await runtime.run("git", ["check-ref-format", `refs/heads/${branch}`]))
      .code === 0;
  ensure(valid, `GitHub reported an invalid default branch name`);
  return branch;
}
async function fetchMain(
  runtime: Runtime,
  id: string,
  git: string,
  remote: string,
  token: string,
  branch: string,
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
      `+refs/heads/${branch}:${mainRef}`,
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
  ensure(head.code === 0, `GitHub branch ${branch} is unavailable`);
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
  const repo = repository(target);
  const id = target.session.id;
  const pending = await runtime.mergeHead(id);
  // A merge awaiting resolution continues with the branch it started from.
  const baseBranch =
    pending && target.delivery.baseBranch
      ? target.delivery.baseBranch
      : await resolveBaseBranch(
          runtime,
          id,
          repo.remote,
          token,
          target.delivery.baseBranch ?? repo.defaultBranch,
        );
  const mainRevision =
    pending ||
    (await fetchSessionMain(runtime, id, repo.remote, token, baseBranch));
  return { ...(await runtime.mergeMain(id, mainRevision)), baseBranch };
}

// Credentials only reach a fresh repository with trusted config, never the session's
// own Git config. It borrows the session objects, so only new upstream objects are
// downloaded, and the session then fetches main from it without credentials.
async function fetchSessionMain(
  runtime: Runtime,
  id: string,
  remote: string,
  token: string,
  branch: string,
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
    const mainRevision = await fetchMain(
      runtime,
      id,
      git,
      remote,
      token,
      branch,
    );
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

/** Who the single commit a main merge lands as is authored by. */
const squashIdentity = { name: "Workspace", email: "workspace@localhost" };
export type Squash = NonNullable<DeliveryTarget["delivery"]["squash"]>;
/**
 * Pushes the independently reviewed code to GitHub's main as one commit on
 * top of the main it was integrated with. The commit is recorded (`record`)
 * before it is pushed, and is deterministic, so a retry after a lost response
 * recognizes the push instead of publishing again. Afterwards the session
 * continues from that commit; its earlier history stays reachable under
 * refs/workbench/delivered/<delivery>.
 */
export async function publishMain(
  runtime: Runtime,
  target: DeliveryTarget,
  token: string,
  record: (squash: Squash) => Promise<unknown>,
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
  const reviewedRevision = d.reviewedRevision,
    mainRevision = d.mainRevision;
  ensure(
    s.writer === "delivery" && !s.activeExecutionId && !s.readOnly,
    "Delivery must hold the writable session",
    409,
  );
  // After a push whose report was lost, the session already moved to the
  // recorded merge commit, which holds exactly the reviewed files.
  const current = await runtime.revision(s.id);
  ensure(
    current === reviewedRevision ||
      (!!current &&
        d.squash?.reviewedRevision === reviewedRevision &&
        current === d.squash.revision),
    "Files changed after independent review",
    409,
  );
  const repo = repository(target);
  // Push to the branch the reviewed code was integrated with.
  const branch =
    d.baseBranch ??
    (await resolveBaseBranch(
      runtime,
      s.id,
      repo.remote,
      token,
      repo.defaultBranch,
    ));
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
    const bare = (args: string[], options = {}) =>
      runtime.run("git", ["--git-dir", git, ...args], options);
    const ancestry = async (ancestor: string, descendant: string) =>
      (await bare(["merge-base", "--is-ancestor", ancestor, descendant]))
        .code === 0;
    const tree = async (revision: string) =>
      (await bare(["rev-parse", `${revision}^{tree}`])).stdout.trim();
    const merged = async (revision: string) => {
      await adoptMain(runtime, s.id, git, revision, d.id);
      return {
        status: "merged" as const,
        revision,
        // Compare against the main it replaced so the link shows the delivered change.
        commitUrl: `${repo.remote.replace(/\.git$/, "")}/compare/${mainRevision}...${revision}`,
      };
    };
    let remoteHead = await fetchMain(
      runtime,
      s.id,
      git,
      repo.remote,
      token,
      branch,
    );
    // Reconcile a push whose response was lost, including later commits on main.
    if (
      d.squash?.reviewedRevision === reviewedRevision &&
      (await ancestry(d.squash.revision, remoteHead))
    )
      return await merged(d.squash.revision);
    // Main already holds exactly this code: nothing to push.
    if ((await tree(remoteHead)) === (await tree(reviewedRevision))) {
      await record({
        revision: remoteHead,
        mainRevision,
        reviewedRevision,
        date: new Date().toISOString(),
        message: "",
      });
      return await merged(remoteHead);
    }
    if (
      remoteHead !== mainRevision ||
      !(await ancestry(remoteHead, reviewedRevision))
    )
      return { status: "integrating" as const, mainRevision: remoteHead };
    // A retry of the same reviewed code on the same main recreates the
    // identical commit from what was recorded.
    const same =
      d.squash?.mainRevision === mainRevision &&
      d.squash.reviewedRevision === reviewedRevision
        ? d.squash
        : undefined;
    const date = same?.date ?? new Date().toISOString();
    const message =
      same?.message ??
      [target.commit?.subject || s.title, target.commit?.body?.trim()]
        .filter(Boolean)
        .join("\n\n");
    const created = await bare(
      [
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        `${reviewedRevision}^{tree}`,
        "-p",
        mainRevision,
        "-F",
        "-",
      ],
      {
        input: message + "\n",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: squashIdentity.name,
          GIT_AUTHOR_EMAIL: squashIdentity.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: squashIdentity.name,
          GIT_COMMITTER_EMAIL: squashIdentity.email,
          GIT_COMMITTER_DATE: date,
        },
      },
    );
    ensure(created.code === 0, redact(created.stderr || created.stdout));
    const revision = created.stdout.trim();
    ensure(
      !same || same.revision === revision,
      "The recorded merge commit could not be recreated; retry the merge",
    );
    await record({
      revision,
      mainRevision,
      reviewedRevision,
      date,
      message,
    });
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
        `${revision}:refs/heads/${branch}`,
      ],
      { env: hostGitEnvironment(runtime.directory(s.id), token) },
    );
    // A normal push rejects concurrent divergent updates; never overwrite the branch.
    remoteHead = await fetchMain(
      runtime,
      s.id,
      git,
      repo.remote,
      token,
      branch,
    );
    if (await ancestry(revision, remoteHead)) return await merged(revision);
    if (remoteHead !== mainRevision)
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

/**
 * The session continues from the commit main now has. Its files are already
 * that commit's (same tree), so only history moves; the earlier history stays
 * reachable for its checkpoints.
 */
async function adoptMain(
  runtime: Runtime,
  id: string,
  git: string,
  revision: string,
  deliveryId: string,
) {
  await runtime.lock(id, async () => {
    await runtime.git(id, [
      "fetch",
      "--no-tags",
      git,
      `+${mainRef}:${mainRef}`,
    ]);
    const head = await runtime.git(id, ["rev-parse", "HEAD"]);
    if (head === revision) return;
    await runtime.git(id, [
      "update-ref",
      `refs/workbench/delivered/${deliveryId}`,
      head,
    ]);
    const [headTree, mergedTree] = (
      await runtime.git(id, [
        "rev-parse",
        `${head}^{tree}`,
        `${revision}^{tree}`,
      ])
    ).split("\n");
    // Different files would mean main moved past the session; leave them.
    if (headTree !== mergedTree) return;
    await runtime.git(id, ["reset", "--soft", revision]);
    const state = runtime.state(id)!;
    runtime.save(id, { ...state, revision, baseRevision: revision });
  });
}
