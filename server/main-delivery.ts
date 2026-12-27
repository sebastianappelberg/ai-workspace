import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Runtime, mainRef } from "./runtime.ts";
import { ensure, redact } from "./domain.ts";
import type { SourceTransport } from "./sources.ts";
import { storedReview } from "./providers.ts";
import type { DeliveryTarget } from "./protocol.ts";
import type { Artifact } from "../shared/types.ts";

const trustedConfig = "[core]\n repositoryformatversion = 0\n bare = true\n";
/**
 * The source's current default branch (e.g. `master`), which a main merge
 * integrates and pushes to. A source that does not advertise it falls back
 * to the branch recorded on it, then to `main`.
 */
export async function resolveBaseBranch(
  runtime: Runtime,
  id: string,
  source: SourceTransport,
) {
  return (await source.head(runtime.directory(id))).branch;
}
async function fetchMain(
  runtime: Runtime,
  id: string,
  git: string,
  source: SourceTransport,
  branch: string,
) {
  await source.fetch(runtime.directory(id), git, branch, mainRef);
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
  source: SourceTransport | undefined,
) {
  ensure(
    target.delivery.mode === "merge_main" &&
      target.delivery.requestedBy === target.session.ownerId &&
      target.session.writer === "agent",
    "No writer-authorized merge request",
    409,
  );
  ensure(source, "Select a repository before merging into main");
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
  const head = await source.head(runtime.directory(id), {
    known: target.delivery.baseBranch ?? source.target.defaultBranch,
  });
  const mainRevision =
    pending ||
    (await syncMain(runtime, id, source, head.branch, head.revision));
  return {
    ...(await runtime.mergeMain(id, mainRevision, head.branch)),
    baseBranch: head.branch,
  };
}

/**
 * Brings the source's `branch` into the session as refs/remotes/workbench/main
 * and returns its commit. When the session already holds `expected` (the
 * commit its head reported) nothing is fetched. Otherwise the trusted bare
 * mirror fetches from the source, shared by every session of it, and the
 * session fetches from that local mirror without credentials. Credentials
 * never reach the session's own Git config. Only the mirror lock is held,
 * never the session's.
 */
export async function syncMain(
  runtime: Runtime,
  id: string,
  source: SourceTransport,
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
  await source.mirror(async (mirror) => {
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
  if (fetched !== expected) source.observe(branch, fetched);
  return fetched;
}

/**
 * The latest independent review, when its pass still covers `revision` on
 * `mainRevision`; one that doesn't record its base never does.
 *
 * - The same files against the same main: the review judged exactly this.
 * - On a main that moved on since: the review is `carried` when the change is
 *   the very one it judged, and the files are what Git alone makes of merging
 *   the reviewed code with that main (the owner's own edits may differ and
 *   still leave the same change). The application then decides whether it
 *   counts (`reusableReview`). The combined code is new, so the delivery runs
 *   the project's tests on it before publication (`testFirst`). The same
 *   files on a newer main are no such change: they undo what main brought.
 */
export async function reusableMainReview(
  runtime: Runtime,
  id: string,
  artifacts: Artifact[],
  revision: string,
  mainRevision?: string,
): Promise<{ id: string; carried: boolean } | undefined> {
  const review = artifacts.filter((a) => a.kind === "review").at(-1);
  if (
    !review?.revision ||
    !review.executionId ||
    !mainRevision ||
    !review.baseRevision ||
    !storedReview(review.content)
  )
    return;
  try {
    if (review.baseRevision !== mainRevision) {
      // Fails when main was rewritten: the review judged another history.
      await runtime.git(id, [
        "merge-base",
        "--is-ancestor",
        review.baseRevision,
        mainRevision,
      ]);
      // Fails when they conflict.
      const merged = await runtime.git(id, [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        review.revision,
        mainRevision,
      ]);
      if (
        merged !== (await runtime.git(id, ["rev-parse", `${revision}^{tree}`]))
      )
        return;
      const reviewed = await runtime.change(
        id,
        review.baseRevision,
        review.revision,
      );
      return reviewed &&
        reviewed === (await runtime.change(id, mainRevision, revision))
        ? { id: review.id, carried: true }
        : undefined;
    }
    const [reviewedTree, tree] = (
      await runtime.git(id, [
        "rev-parse",
        `${review.revision}^{tree}`,
        `${revision}^{tree}`,
      ])
    ).split("\n");
    if (reviewedTree === tree) return { id: review.id, carried: false };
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
  source: SourceTransport | undefined,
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
  ensure(source, "Select a repository before merging into main");
  // Push to the branch the reviewed code was integrated with.
  const branch =
    d.baseBranch ?? (await resolveBaseBranch(runtime, s.id, source));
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
      source.forget();
      await adoptMain(runtime, s.id, git, revision, d.id);
      return {
        status: "merged" as const,
        revision,
        // Compare against the main it replaced so the link shows the delivered change.
        commitUrl: `${source.target.remote.replace(/\.git$/, "")}/compare/${mainRevision}...${revision}`,
      };
    };
    let remoteHead = await fetchMain(runtime, s.id, git, source, branch);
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
    const push = await source.push(
      runtime.directory(s.id),
      git,
      revision,
      branch,
    );
    // A normal push rejects concurrent divergent updates; never overwrite the branch.
    remoteHead = await fetchMain(runtime, s.id, git, source, branch);
    if (await ancestry(revision, remoteHead)) return await merged(revision);
    if (remoteHead !== mainRevision)
      return { status: "integrating" as const, mainRevision: remoteHead };
    if (!push.ok) ensure(false, push.error);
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
