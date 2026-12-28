import { command } from "../server/execution.ts";

// Records Docker calls and keeps just enough container and volume state.
export function fakeDocker(images: Record<string, string> = {}) {
  const calls: string[][] = [],
    containers = new Set<string>(),
    containerImages = new Map<string, string>(),
    stopped = new Set<string>(),
    volumes = new Set<string>(),
    devices = new Map<string, string>();
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const missing = { code: 1, stdout: "", stderr: "No such object" };
  const imageId = (name: string) => images[name] ?? `sha256:fake-${name}`;
  const run: typeof command = async (cmd, args, options) => {
    if (cmd !== "docker") return command(cmd, args, options);
    calls.push(args);
    const last = args.at(-1)!;
    if (args[0] === "volume" && args[1] === "inspect")
      return volumes.has(last) ? ok(devices.get(last)) : missing;
    // As Docker does, creating an existing volume changes nothing.
    if (args[0] === "volume" && args[1] === "create" && !volumes.has(last)) {
      volumes.add(last);
      const device = args.find((a) => a.startsWith("device="));
      if (device) devices.set(last, device.slice(7));
    }
    if (args[0] === "volume" && args[1] === "rm") {
      volumes.delete(last);
      devices.delete(last);
    }
    // No agent container is left over from an earlier turn.
    if (args[0] === "ps" && args.includes("label=workbench.role=agent"))
      return ok();
    if (args[0] === "volume" && args[1] === "ls")
      return ok([...volumes].join("\n"));
    if (args[0] === "inspect")
      return containers.has(last)
        ? ok(
            args.some((a) => a.includes(".IPAddress"))
              ? "172.24.0.2"
              : args.includes("{{.Image}}")
                ? (containerImages.get(last) ?? "sha256:fake")
                : String(!stopped.has(last)),
          )
        : missing;
    if (args[0] === "run" && args.includes("-d")) {
      const name = args[args.indexOf("--name") + 1];
      containers.add(name);
      stopped.delete(name);
      const w = args.indexOf("-w");
      const image = w >= 0 ? args[w + 2] : last;
      containerImages.set(name, imageId(image));
    }
    if (args[0] === "stop") stopped.add(last);
    if (args[0] === "start") stopped.delete(last);
    if (args[0] === "rm") {
      containers.delete(last);
      containerImages.delete(last);
      stopped.delete(last);
    }
    if (
      args[0] === "exec" &&
      args[2] === "docker" &&
      args[3] === "image" &&
      args[4] === "inspect" &&
      args.includes("{{.Id}}")
    )
      return ok(imageId(last));
    if (args[0] === "image") {
      if (args.includes("{{.Id}} {{.Size}}")) {
        const names = args.slice(args.indexOf("{{.Id}} {{.Size}}") + 1);
        return ok(names.map((n) => `${imageId(n)} 1000`).join("\n"));
      }
      return args.includes("{{.Id}}")
        ? ok(imageId(last))
        : ok("PATH=/usr/local/bin:/usr/bin:/bin\n");
    }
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
    project: { id: "project-1", sources: [], ...project } as any,
  };
}
