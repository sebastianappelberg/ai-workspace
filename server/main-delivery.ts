import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime } from "./runtime.ts";
import { ensure, redact } from "./domain.ts";
import { remoteGit, remoteGitError } from "./git-credentials.ts";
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
const fallbackBranch = "main";
/** The branch `git ls-remote --symref <remote> HEAD` reports as the default. */
export function symrefBranch(output: string) {
  return /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output)?.[1];
}
/** The commit `git ls-remote --symref <remote> HEAD` reports for HEAD. */
export function symrefRevision(output: string) {
  return /^([0-9a-f]{40,64})\tHEAD$/m.exec(output)?.[1];
}
/** Recent answers per remote, so a burst of safe points asks GitHub once. */
const remoteHeads = new Map<
  string,
  { at: number; branch: string; revision?: string; error?: string }
>();
export const remoteHeadCache = { okMs: 30_000, failedMs: 5 * 60_000 };
/** Forgets cached remote answers (tests, and after a push moved main). */
export const forgetRemoteHeads = (remote?: string) =>
  remote ? remoteHeads.delete(remote) : remoteHeads.clear();
/**
 * Records a commit actually fetched for `branch`, so a later cached answer
 * never reports an older main than one a session already followed.
 */
function observeRemoteHead(remote: string, branch: string, revision: string) {
  const hit = remoteHeads.get(remote);
  if (hit && !hit.error && hit.branch === branch && hit.revision !== revision)
    remoteHeads.set(remote, { at: Date.now(), branch, revision });
}
/**
 * The remote's default branch and its current commit, in one round trip.
 * `maxAge` reuses a recent answer, including a recent failure, so sessions
 * waking together after one push, or while GitHub is unreachable, pay once.
 */
export async function remoteHead(
  runtime: Runtime,
  id: string,
  remote: string,
  token: string,
  known?: string,
  cached = false,
) {
  const hit = remoteHeads.get(remote);
  if (
    cached &&
    hit &&
    Date.now() - hit.at <
      (hit.error ? remoteHeadCache.failedMs : remoteHeadCache.okMs)
  ) {
    ensure(!hit.error, hit.error!);
    return { branch: hit.branch, revision: hit.revision, cached: true };
  }
  const result = await remoteGit(runtime.run, runtime.directory(id), token, [
    "ls-remote",
    "--symref",
    remote,
    "HEAD",
  ]);
  if (result.code !== 0) {
    const error = remoteGitError(result, token);
    remoteHeads.set(remote, { at: Date.now(), branch: "", error });
    throw new Error(error);
  }
  const branch = symrefBranch(result.stdout) ?? known ?? fallbackBranch;
  // The name becomes part of a refspec; refuse anything Git would not accept.
  const valid =
    !branch.startsWith("-") &&
    (await runtime.run("git", ["check-ref-format", `refs/heads/${branch}`]))
      .code === 0;
  ensure(valid, `GitHub reported an invalid default branch name`);
  const revision = symrefRevision(result.stdout);
  remoteHeads.set(remote, { at: Date.now(), branch, revision });
  return { branch, revision };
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
  return (await remoteHead(runtime, id, remote, token, known)).branch;
}
async function fetchMain(
  runtime: Runtime,
  id: string,
  git: string,
  remote: string,
  token: string,
  branch: string,
) {
  const result = await remoteGit(runtime.run, runtime.directory(id), token, [
    "--git-dir",
    git,
    "fetch",
    "--no-tags",
    remote,
    `+refs/heads/${branch}:${mainRef}`,
  ]);
  ensure(result.code === 0, remoteGitError(result, token));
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
  // An update to main that following left pending is not this
  // integration's merge: it is finished first (mergeMain), and the main
  // read now is merged after it.
  const update = await runtime.pendingFollow(id);
  const pending = update ? undefined : await runtime.mergeHead(id);
  // A merge awaiting resolution continues with the branch it started from.
  if (pending && target.delivery.baseBranch)
    return {
      ...(await runtime.mergeMain(id, pending, target.delivery.baseBranch)),
      baseBranch: target.delivery.baseBranch,
    };
  const head = await remoteHead(
    runtime,
    id,
    repo.remote,
    token,
    target.delivery.baseBranch ?? repo.defaultBranch,
  );
  const mainRevision =
    pending ||
    (await syncMain(
      runtime,
      id,
      repo.remote,
      token,
      head.branch,
      head.revision,
    ));
  return {
    ...(await runtime.mergeMain(id, mainRevision, head.branch)),
    baseBranch: head.branch,
  };
}

/**
 * Brings the remote's `branch` into the session as refs/remotes/workbench/main
 * and returns its commit. When the session already holds `expected` (the
 * commit ls-remote reported) nothing is fetched. Otherwise the trusted bare
 * mirror fetches from GitHub, shared by every session of the remote, and the
 * session fetches from that local mirror without credentials. Credentials
 * never reach the session's own Git config. Only the mirror lock is held,
 * never the session's.
 */
export async function syncMain(
  runtime: Runtime,
  id: string,
  remote: string,
  token: string,
  branch: string,
  expected?: string,
) {
  const present = async (revision: string) =>
    (await runtime.gitResult(id, ["cat-file", "-e", `${revision}^{commit}`]))
      .code === 0;
  if (expected && (await present(expected))) {
    await runtime.git(id, ["update-ref", mainRef, expected]);
    return expected;
  }
  await runtime.withMirror(remote, token, async (mirror) => {
    await runtime.git(id, [
      "fetch",
      "--no-tags",
      mirror,
      `+refs/heads/${branch}:${mainRef}`,
    ]);
  });
  const head = await runtime.gitResult(id, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${mainRef}^{commit}`,
  ]);
  ensure(!head.code, `GitHub branch ${branch} is unavailable`);
  const fetched = head.stdout.trim();
  // Main moved after ls-remote answered: the cache must not keep the older one.
  if (fetched !== expected) observeRemoteHead(remote, branch, fetched);
  return fetched;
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
      // Main moved (or was confirmed); later safe points must ask GitHub again.
      forgetRemoteHeads(repo.remote);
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
    const push = await remoteGit(runtime.run, runtime.directory(s.id), token, [
      "--git-dir",
      git,
      "push",
      repo.remote,
      `${revision}:refs/heads/${branch}`,
    ]);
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
    ensure(push.code === 0, remoteGitError(push, token));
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
