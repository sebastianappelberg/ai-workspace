import type { EnvironmentDefinition } from "../shared/types.ts";

/** Reads a repository file relative to its root; undefined when absent. */
export type RepositoryReader = (path: string) => string | undefined;

// Development scripts that run a framework's server, which takes host and
// port flags, with the port each uses by default.
const devServers: {
  match: RegExp;
  port: number;
  host: RegExp;
  portFlag: RegExp;
  flags: { host: string; port: (port: number) => string };
}[] = [
  {
    match: /^(?:npx\s+)?next\s+dev\b/,
    port: 3000,
    host: /\s(?:-H|--hostname)\b/,
    portFlag: /\s(?:-p|--port)[\s=]+(\d+)/,
    flags: { host: "-H 0.0.0.0", port: (port) => `-p ${port}` },
  },
  {
    match: /^(?:npx\s+)?astro\s+dev\b/,
    port: 4321,
    host: /\s--host\b/,
    portFlag: /\s--port[\s=]+(\d+)/,
    flags: { host: "--host 0.0.0.0", port: (port) => `--port ${port}` },
  },
  {
    match: /^(?:npx\s+)?vite\b/,
    port: 5173,
    host: /\s--host\b/,
    portFlag: /\s--port[\s=]+(\d+)/,
    flags: {
      host: "--host 0.0.0.0",
      port: (port) => `--port ${port} --strictPort`,
    },
  },
];

/**
 * A first guess at setup, start, test and preview ports from the repository's
 * manifests. It only fills a definition whose setup and start are both empty;
 * a project's first Build turn then tunes the result.
 */
export function inferDefinition(
  definition: EnvironmentDefinition,
  read: RepositoryReader,
): EnvironmentDefinition {
  const d = structuredClone(definition);
  if (d.setup || d.start) return d;
  const manifest = read("package.json");
  if (manifest !== undefined) {
    let p: any;
    try {
      p = JSON.parse(manifest);
    } catch {
      /* Keep missing setup visible. */
      return d;
    }
    const lock = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"].find(
      (file) => read(file) !== undefined,
    );
    // pnpm and Yarn come from Corepack, bundled with Node in the default image.
    const [setup, run] =
      lock === "pnpm-lock.yaml"
        ? ["corepack pnpm install --frozen-lockfile", "corepack pnpm run"]
        : lock === "yarn.lock"
          ? ["corepack yarn install", "corepack yarn run"]
          : [lock ? "npm ci" : "npm install", "npm run"];
    d.setup = setup;
    const scripts: Record<string, string> = p.scripts ?? {};
    if (scripts.test) d.test = `${run} test`;
    const dev = scripts.dev?.trim() ?? "";
    const server = devServers.find((s) => s.match.test(dev));
    if (server) {
      // Flags the script already sets are kept; only missing ones are added.
      const set = Number(server.portFlag.exec(dev)?.[1]);
      const port = set >= 1024 && set <= 65535 ? set : server.port;
      const flags = [
        ...(server.host.test(dev) ? [] : [server.flags.host]),
        ...(server.portFlag.test(dev) ? [] : [server.flags.port(port)]),
      ].join(" ");
      // npm needs `--` to pass flags to the script; pnpm and Yarn pass them as is.
      d.start = flags
        ? `${run} dev${run === "npm run" ? " --" : ""} ${flags}`
        : `${run} dev`;
      d.ports = [port];
    } else if (scripts.dev || scripts.start) {
      // Most Node servers honour HOST and PORT.
      d.start = `HOST=0.0.0.0 PORT=3000 ${run} ${scripts.dev ? "dev" : "start"}`;
      d.ports = [3000];
    } else noPreview(d);
    return d;
  }
  if (read("go.mod") !== undefined) {
    d.setup = "go mod download";
    d.test = "go test ./...";
    noPreview(d);
  }
  return d;
}

// Without a server to start there is nothing to preview: a CLI or library
// records its tests after every turn instead.
function noPreview(d: EnvironmentDefinition) {
  d.ports = [];
  if (d.test) d.testOnTurn = true;
}
