// Runs only in the trusted worker. Every external write follows a saved step;
// a lost create response is never mistaken for permission to adopt an old repo.
import { z } from "zod";
import { redact } from "../contract/redact.ts";
import { ensure } from "../contract/errors.ts";
import type { AppCall } from "./app-client.ts";
import type { RepositoryCreation } from "../shared/types.ts";

const remoteSchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  private: z.boolean(),
  default_branch: z.string().min(1).max(255),
});

export async function provisionRepository(
  app: AppCall,
  job: RepositoryCreation,
  fetcher = fetch,
) {
  const leaseToken = job.leaseToken!;
  const controller = new AbortController();
  const heartbeat = () => app("repositoryHeartbeat", { leaseToken }, job.id);
  const renew = setInterval(
    () => void heartbeat().catch(() => controller.abort()),
    20_000,
  );
  let step = job.step;
  let repository = job.repository;
  try {
    await heartbeat();
    const { token } = await app(
      "repositoryCredentials",
      { leaseToken },
      job.id,
    );
    const path = `/repos/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.name)}`;
    const request = async (suffix: string, method = "GET", body?: unknown) => {
      if (method !== "GET") await heartbeat();
      return fetcher(`https://api.github.com${suffix}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(20_000),
        ]),
      });
    };
    const failure = (response: Response, creating = false) =>
      new Error(
        `GitHub repository setup failed (HTTP ${response.status}). ${
          response.status === 401
            ? "Reconnect GitHub in Settings and retry."
            : response.status === 403
              ? "GitHub refused this action. Check repository permissions or rate limits and retry."
              : response.status === 422
                ? creating
                  ? "The repository name is unavailable or invalid. Choose another name and retry."
                  : "GitHub could not prepare main. Check branch rules on GitHub and retry."
                : "Check GitHub and retry; saved progress will be preserved."
        }`,
      );
    const save = async (
      next: RepositoryCreation["step"],
      remote?: z.infer<typeof remoteSchema>,
    ) => {
      if (remote) {
        ensure(
          remote.full_name.toLowerCase() ===
            `${job.owner}/${job.name}`.toLowerCase(),
          "GitHub returned a different repository",
        );
        ensure(
          remote.private === job.private,
          "The repository visibility differs from your selection. Check it on GitHub before continuing.",
        );
        const found = {
          id: String(remote.id),
          name: remote.full_name,
          remote: `https://github.com/${remote.full_name}`,
        };
        ensure(
          !repository || repository.id === found.id,
          "The repository on GitHub has been replaced. Its identity differs from saved progress.",
        );
        repository = found;
      }
      const state = await app(
        "repositoryProgress",
        { leaseToken, step: next, repository },
        job.id,
      );
      step = state.step;
      repository = state.repository;
    };

    if (step === "pending") {
      const existing = await request(path);
      if (existing.ok)
        throw new Error(
          "A repository with this name already exists. Choose another name, or attach it using the existing repository picker.",
        );
      if (existing.status !== 404) throw failure(existing);
      // This is saved before the only non-idempotent external action.
      await save("creating");
      const created = await request("/user/repos", "POST", {
        name: job.name,
        description: job.description,
        private: job.private,
        auto_init: true,
      });
      if (!created.ok) {
        // Only definitive validation/auth rejections establish that no remote
        // was created. Server errors and lost responses stay uncertain.
        if ([401, 403, 404, 422].includes(created.status))
          await save("pending");
        throw failure(created, true);
      }
      await save("initializing", remoteSchema.parse(await created.json()));
    } else if (step === "creating") {
      ensure(
        job.useExisting,
        "GitHub's creation result is uncertain. Check the repository on GitHub, then choose Use this repository to explicitly attach it. No second repository will be created.",
      );
      const existing = await request(path);
      if (!existing.ok) throw failure(existing);
      await save("initializing", remoteSchema.parse(await existing.json()));
    }

    // A retry after a lost branch-rename response re-reads the remote rather
    // than repeating the rename against a branch that may no longer exist.
    const response = await request(path);
    if (!response.ok) throw failure(response);
    const remote = remoteSchema.parse(await response.json());
    await save("initializing", remote);
    if (remote.default_branch !== "main") {
      const renamed = await request(
        `${path}/branches/${encodeURIComponent(remote.default_branch)}/rename`,
        "POST",
        { new_name: "main" },
      );
      if (!renamed.ok) throw failure(renamed);
    }
    const branch = await request(`${path}/git/ref/heads/main`);
    if (!branch.ok) throw failure(branch);
    z.object({
      object: z.object({ sha: z.string().regex(/^[a-f0-9]{40,64}$/) }),
    }).parse(await branch.json());
    const ready = await request(path);
    if (!ready.ok) throw failure(ready);
    const confirmed = remoteSchema.parse(await ready.json());
    ensure(
      String(confirmed.id) === repository?.id &&
        confirmed.default_branch === "main",
      "GitHub has not finished initializing main yet. Retry to continue from the saved repository.",
    );
    await app(
      "repositoryComplete",
      { leaseToken, status: "succeeded" },
      job.id,
    );
  } catch (error) {
    await app(
      "repositoryComplete",
      {
        leaseToken,
        status: "failed",
        error: redact(String(error)).slice(-5000),
      },
      job.id,
    ).catch((failure) =>
      console.error(
        `Could not record repository operation ${job.id}: ${redact(String(failure))}`,
      ),
    );
  } finally {
    clearInterval(renew);
  }
}
