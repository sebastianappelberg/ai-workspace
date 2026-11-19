// Durable, project-scoped repository provisioning. No development session is
// invented to hold this work; only the trusted worker contacts GitHub.
import { Store, entity } from "./store.ts";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "./leases.ts";
import type {
  Project,
  RepositoryCreation,
  RepositoryCreationState,
} from "../shared/types.ts";
import type { z } from "zod";
import type { newRepositorySchema, repositoryRetrySchema } from "./protocol.ts";

function repositoryState(op: RepositoryCreation): RepositoryCreationState {
  const {
    id,
    owner,
    name,
    description,
    private: privateRepo,
    status,
    step,
    repository,
    error,
  } = op;
  return {
    id,
    owner,
    name,
    description,
    private: privateRepo,
    status,
    step,
    repository,
    error,
  };
}

export function createRepositoryOperations(store: Store) {
  function save(op: RepositoryCreation) {
    store.put("repositoryCreations", op);
    const p = store.require("projects", op.projectId);
    store.put("projects", { ...p, repositoryCreation: repositoryState(op) });
    store.event("project.updated", { id: p.id }, p.id);
    return op;
  }
  function request(
    project: Project,
    owner: string,
    input: z.infer<typeof newRepositorySchema>,
  ) {
    return save({
      ...entity(),
      projectId: project.id,
      ownerId: project.ownerId,
      owner,
      ...input,
      status: "queued",
      step: "pending",
    });
  }
  function leased(id: string, token: string) {
    const op = store.require("repositoryCreations", id);
    ensure(
      op.status === "running",
      "Repository operation lease is no longer valid",
      409,
    );
    requireLease(op, token, "Repository operation");
    return op;
  }
  function claim() {
    return store.transaction(() => {
      const [op] = store.list("repositoryCreations", {
        status: "queued",
        limit: 1,
      });
      if (!op) return;
      if (store.require("projects", op.projectId).archivedAt) {
        save({
          ...op,
          status: "failed",
          error: "Restore the project before retrying repository creation.",
        });
        return;
      }
      return save({ ...op, status: "running", ...grantLease() });
    });
  }
  function heartbeat(id: string, token: string) {
    return store.transaction(() => {
      const op = leased(id, token);
      store.put("repositoryCreations", { ...op, ...renewLease() });
      return { ok: true as const };
    });
  }
  function progress(
    id: string,
    token: string,
    step: RepositoryCreationState["step"],
    repository?: RepositoryCreationState["repository"],
  ) {
    return store.transaction(() => {
      const op = leased(id, token);
      // Returning to pending is only for a definitive rejection from GitHub.
      ensure(
        op.step !== "initializing" || step === "initializing",
        "Repository progress cannot go backwards",
        409,
      );
      if (repository) {
        const name = `${op.owner}/${op.name}`;
        ensure(
          repository.name.toLowerCase() === name.toLowerCase() &&
            repository.remote === `https://github.com/${repository.name}`,
          "GitHub returned a different repository",
          409,
        );
        ensure(
          !op.repository || op.repository.id === repository.id,
          "Repository identity changed",
          409,
        );
      }
      ensure(
        step !== "initializing" || repository || op.repository,
        "Repository identity is required",
        409,
      );
      return repositoryState(
        save({ ...op, step, repository: repository ?? op.repository }),
      );
    });
  }
  function complete(
    id: string,
    token: string,
    status: "succeeded" | "failed",
    error?: string,
  ) {
    return store.transaction(() => {
      const op = leased(id, token);
      if (status === "succeeded") {
        ensure(
          op.step === "initializing" && op.repository,
          "Repository initialization is incomplete",
          409,
        );
        const p = store.require("projects", op.projectId);
        store.put("projects", {
          ...p,
          sources: [
            ...p.sources,
            {
              id: op.repository.id,
              name: op.repository.name,
              profile: "git_source",
              remote: op.repository.remote,
            },
          ],
        });
      }
      save({
        ...op,
        ...releasedLease,
        status,
        error: error && redact(error).slice(-5000),
      });
      return { ok: true as const };
    });
  }
  function retry(
    project: Project,
    input: z.infer<typeof repositoryRetrySchema>,
  ) {
    return store.transaction(() => {
      const state = project.repositoryCreation;
      ensure(state, "This project has no repository creation to retry", 409);
      const op = store.require("repositoryCreations", state.id);
      // A repeated click while queued/running is harmless.
      if (op.status === "queued" || op.status === "running") return project;
      ensure(op.status === "failed", "The repository was already created", 409);
      ensure(!project.archivedAt, "Restore this project before retrying", 409);
      ensure(
        !input.useExisting || op.step === "creating",
        "There is no uncertain creation to resolve",
        409,
      );
      if (input.repository && op.step !== "pending")
        ensure(
          input.repository.name === op.name &&
            input.repository.description === op.description &&
            input.repository.private === op.private,
          "Repository creation has started; retry with the same repository details",
          409,
        );
      save({
        ...op,
        ...(op.step === "pending" && input.repository),
        useExisting: input.useExisting ?? op.useExisting,
        status: "queued",
        error: undefined,
        ...releasedLease,
      });
      return store.require("projects", project.id);
    });
  }
  function recover() {
    store.transaction(() => {
      for (const op of store.all("repositoryCreations", {
        status: "running",
      }))
        if (leaseExpired(op))
          save({
            ...op,
            ...releasedLease,
            status: "failed",
            error:
              op.step === "creating"
                ? "The worker stopped while GitHub was creating the repository. Check the repository on GitHub, then choose Use this repository to continue."
                : "The worker stopped before repository setup finished. Retry to continue from the saved progress.",
          });
    });
  }
  function cancel(project: Project) {
    return store.transaction(() => {
      ensure(
        project.repositoryCreation?.status === "failed",
        "Wait for repository setup to stop before choosing another repository",
        409,
      );
      const op = store.require(
        "repositoryCreations",
        project.repositoryCreation.id,
      );
      store.put("repositoryCreations", {
        ...op,
        status: "cancelled",
        ...releasedLease,
      });
      const p = store.put("projects", {
        ...project,
        repositoryCreation: undefined,
      });
      store.event("project.updated", { id: p.id }, p.id);
      return p;
    });
  }
  return {
    request,
    claim,
    leased,
    heartbeat,
    progress,
    complete,
    retry,
    recover,
    cancel,
  };
}
