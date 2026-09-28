import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { Store, entity } from "./store.ts";
/**
 * Removes run-settings.json artifacts from earlier releases. They repeated the
 * harness, model and effort already recorded on each run.
 */
export function removeRedundantArtifacts(store: Store, dataDir: string) {
  const redundant = store
    .list("artifacts")
    .filter((artifact) => artifact.name === "run-settings.json");
  for (const artifact of redundant) {
    if (/^[a-zA-Z0-9-]+$/.test(artifact.path))
      rmSync(resolve(dataDir, "artifacts", artifact.path), { force: true });
    store.remove("artifacts", artifact.id);
  }
}
export function seed(store: Store) {
  if (store.get("projects", "everyday")) return;
  store.transaction(() => {
    store.put("projects", {
      ...entity("everyday"),
      name: "Everyday",
      description: "A place to capture thoughts and make small things happen.",
      direction:
        "Keep useful context close, even when it does not belong to a project yet.",
      color: "#b98b54",
      links: [],
    });
    store.put("projects", {
      ...entity("workspace"),
      name: "AI Workspace",
      description:
        "One home for ideas, development, and the things already running.",
      direction:
        "Build a personal workspace that preserves context, moves approved work forward, and brings decisions to the surface.",
      color: "#527660",
      links: [],
    });
    store.put("settings", {
      ...entity("settings"),
      concurrency: 1,
      maxReviewAttempts: 3,
      roles: {
        conversation: {
          harness: "codex",
          model: process.env.CODEX_MODEL || "",
          effort: "medium",
        },
        planning: {
          harness: "codex",
          model: process.env.CODEX_MODEL || "",
          effort: "high",
        },
        implementation: {
          harness: "codex",
          model: process.env.CODEX_MODEL || "",
          effort: "high",
        },
        review: {
          harness: "claude",
          model: process.env.CLAUDE_MODEL || "",
          effort: "high",
        },
      },
    });
    const doc = store.put("documents", {
      ...entity("workspace-vision"),
      projectId: "workspace",
      title: "A workspace that remembers",
      revision: 1,
    });
    store.put("revisions", {
      ...entity(),
      documentId: doc.id,
      number: 1,
      sourceMessageIds: [],
      content:
        "# A workspace that remembers\n\nProjects, conversations, documents, and work items share one durable home. Everyday catches ad hoc work. Explicit conversation wrap-up creates revisable documents with traceable sources.\n\n## Development\nExplore → plan → independent review → approve → implement → independent review → draft pull request → CI → owner review and merge. Agents may propose additional work; only the owner approves scope. Production changes require separate approval.\n\n## Operations\nObserve HTTP endpoints, process heartbeats, and externally scheduled jobs. Distinguish failures, missing runs, stale observations, and unknown health. Preserve observation gaps during downtime.\n\n## Milestones\n1. Workspace foundation and deployment.\n2. Operational visibility for this workspace, an existing app, and a scheduled job.\n3. Native harness integration and a workspace improvement delivered through the workflow.\n\n## Boundaries\nNo paid API fallback, automatic production repair, visual pipeline editor, or multi-repository restoration.",
    });
    store.put("workItems", {
      ...entity("first-improvement"),
      projectId: "workspace",
      title: "Complete the first workspace improvement",
      description:
        "After registering this repository and configuring subscription harnesses, choose a small improvement together in a conversation. Add its scope here, then request a reviewed milestone plan.",
      status: "draft",
      documentIds: [doc.id],
      dependsOn: [],
      plan: "",
      productionChange: false,
    });
  });
}
