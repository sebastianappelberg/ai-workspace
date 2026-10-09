// Project data: any session's data volumes saved as the default that new
// sessions of the project start from. Plain volume copies, so it works for any
// database or file store; each save is a new immutable set of volumes.
import { randomBytes } from "node:crypto";
import { Runtime, projectVolume } from "./runtime.ts";
import { ensure } from "./domain.ts";
import { dataVolumes } from "./validation.ts";
import type { Project, ProjectData } from "../shared/types.ts";

export async function saveProjectData(
  runtime: Runtime,
  id: string,
  project: Project,
): Promise<Required<Omit<ProjectData, "promoteOnMerge">>> {
  return runtime.lock(id, async () => {
    const state = runtime.state(id);
    ensure(state, "Prepare the environment before saving its data", 409);
    const names: string[] = [];
    for (const name of dataVolumes(state.definition))
      if (
        (
          await runtime.run("docker", [
            "volume",
            "inspect",
            runtime.name(id, `data-${name}`),
          ])
        ).code === 0
      )
        names.push(name);
    ensure(
      names.length,
      "This environment has no data volumes. Declare volumes in its definition first.",
      409,
    );
    // Saves no new session copies from any more. A volume still being copied
    // is in use, so Docker keeps it until a later save.
    const label = `workbench.project=${project.id}`;
    const current = project.data?.snapshot
      ? `workbench-project-${project.id}-${project.data.snapshot}-`
      : undefined;
    const previous = await runtime.run("docker", [
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `label=${label}`,
    ]);
    for (const volume of previous.stdout.split("\n").filter(Boolean))
      if (!current || !volume.startsWith(current))
        await runtime.run("docker", ["volume", "rm", volume]);
    const snapshot = Date.now().toString(36) + randomBytes(3).toString("hex");
    // A brief pause gives a crash-consistent copy; databases recover from one
    // as they would after a power loss.
    const paused: string[] = [];
    for (const suffix of runtime.containers(state.definition)) {
      const name = runtime.name(id, suffix);
      if ((await runtime.run("docker", ["pause", name])).code === 0)
        paused.push(name);
    }
    try {
      for (const name of names) {
        const target = projectVolume(project.id, snapshot, name);
        await runtime.volume(target, false, [label]);
        await runtime.copyVolume(runtime.name(id, `data-${name}`), target);
      }
    } catch (error) {
      for (const name of names)
        await runtime.run("docker", [
          "volume",
          "rm",
          projectVolume(project.id, snapshot, name),
        ]);
      throw error;
    } finally {
      for (const name of paused) await runtime.run("docker", ["unpause", name]);
    }
    return {
      snapshot,
      volumes: names,
      savedAt: new Date().toISOString(),
      savedFrom: id,
    };
  });
}
