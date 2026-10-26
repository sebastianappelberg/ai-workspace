import { command } from "../server/execution.ts";

// Records Docker calls and keeps just enough container and volume state.
export function fakeDocker() {
  const calls: string[][] = [],
    containers = new Set<string>(),
    stopped = new Set<string>(),
    volumes = new Set<string>();
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const missing = { code: 1, stdout: "", stderr: "No such object" };
  const run: typeof command = async (cmd, args, options) => {
    if (cmd !== "docker") return command(cmd, args, options);
    calls.push(args);
    const last = args.at(-1)!;
    if (args[0] === "volume" && args[1] === "inspect")
      return volumes.has(last) ? ok() : missing;
    if (args[0] === "volume" && args[1] === "create") volumes.add(last);
    if (args[0] === "volume" && args[1] === "rm") volumes.delete(last);
    if (args[0] === "volume" && args[1] === "ls")
      return ok([...volumes].join("\n"));
    if (args[0] === "inspect")
      return containers.has(last)
        ? ok(
            args.some((a) => a.includes(".IPAddress"))
              ? "172.24.0.2"
              : String(!stopped.has(last)),
          )
        : missing;
    if (args[0] === "run" && args.includes("-d"))
      containers.add(args[args.indexOf("--name") + 1]);
    if (args[0] === "stop") stopped.add(last);
    if (args[0] === "start") stopped.delete(last);
    if (args[0] === "rm") containers.delete(last);
    if (args[0] === "image") return ok("PATH=/usr/local/bin:/usr/bin:/bin\n");
    return ok("true");
  };
  const started = (name: string) =>
    calls.find((a) => a[0] === "run" && a[a.indexOf("--name") + 1] === name);
  return { calls, containers, volumes, run, started };
}
export function fixtureSession(id: string, definition: any, project: any = {}) {
  return {
    session: { id } as any,
    environment: { definition, branch: `workbench/${id}` } as any,
    project: { id: "project-1", repositories: [], ...project } as any,
  };
}
