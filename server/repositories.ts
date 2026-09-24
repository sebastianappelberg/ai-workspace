import { z } from "zod";
import { Store, entity, now } from "./store.ts";

export function githubRepository(value: string) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)\/?$/i.exec(
      value.trim(),
    );
  if (!match)
    throw new Error("Enter a GitHub repository URL or owner/repository");
  const owner = match[1],
    name = match[2].replace(/\.git$/i, "");
  if (!name || name === "." || name === "..")
    throw new Error("Invalid GitHub repository name");
  return { name, remote: `https://github.com/${owner}/${name}` };
}

export const repositorySetupSchema = z.object({
  path: z.string().startsWith("/").max(2000),
  defaultBranch: z.string().min(1).max(250),
});
export type RepositorySetup = z.infer<typeof repositorySetupSchema>;

export function enqueueRepositorySetup(store: Store, repositoryId: string) {
  const repository = store.require("repositories", repositoryId);
  const previous = store
    .list("runs")
    .filter((r) => r.repositoryId === repositoryId);
  if (previous.some((r) => ["queued", "running", "paused"].includes(r.status)))
    throw new Error(
      "Repository setup already has an active run; resume it instead",
    );
  const run = store.put("runs", {
    ...entity(),
    repositoryId,
    projectId: repository.projectId,
    role: "repository_setup",
    harness: "system",
    model: "system",
    effort: "",
    status: "queued",
    attempt: previous.length + 1,
    checkpoint: "",
    output: "",
  });
  store.put("repositories", {
    ...repository,
    setupStatus: "pending",
    setupQuestion: undefined,
  });
  resolveRepositoryAttention(store, repositoryId);
  return run;
}

export function connectRepository(
  store: Store,
  projectId: string,
  reference: string,
) {
  return store.transaction(() => {
    store.require("projects", projectId);
    const source = githubRepository(reference);
    if (
      store
        .list("repositories")
        .some(
          (r) =>
            r.remote.replace(/\.git$/i, "").toLowerCase() ===
            source.remote.toLowerCase(),
        )
    )
      throw new Error("Repository is already connected");
    const repo = store.put("repositories", {
      ...entity(),
      projectId,
      ...source,
      path: "",
      defaultBranch: "",
      verification: [],
      setupStatus: "pending",
    });
    enqueueRepositorySetup(store, repo.id);
    return repo;
  });
}

export function resolveRepositoryAttention(store: Store, repositoryId: string) {
  for (const item of store
    .list("attention")
    .filter((a) => a.subjectId === repositoryId && !a.resolvedAt))
    store.put("attention", { ...item, resolvedAt: now() });
}

export function repositoryAttention(
  store: Store,
  repositoryId: string,
  detail: string,
) {
  const repo = store.require("repositories", repositoryId);
  const previous = store
    .list("attention")
    .find((a) => a.subjectId === repositoryId && !a.resolvedAt);
  store.put("attention", {
    ...(previous || entity()),
    projectId: repo.projectId,
    kind: "run",
    subjectId: repositoryId,
    title: `Repository setup: ${repo.name}`,
    detail: detail.slice(-4000),
    readAt: undefined,
  });
}
