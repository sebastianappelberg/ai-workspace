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
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifest);
    } catch {
      /* Keep missing setup visible. */
      return d;
    }
    const p =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { scripts?: Record<string, string> })
        : {};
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
    const scripts: Record<string, string> =
      p.scripts && typeof p.scripts === "object" ? p.scripts : {};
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
    d.setup = `${goToolchain}\ngo mod download`;
    d.test = "go test ./...";
    noPreview(d);
  }
  return d;
}

// The image has no Go: setup installs the release go.mod names into the
// project's toolchains cache once, verified against its published checksum.
// Go itself switches to a newer toolchain when a branch requires one.
const goToolchain = `set -e
v=$(sed -n 's/^toolchain go\\([0-9.]*\\).*/\\1/p' go.mod | head -1)
[ -n "$v" ] || v=$(sed -n 's/^go \\([0-9.]*\\).*/\\1/p' go.mod | head -1)
# Releases from Go 1.21 on carry a patch number, even the first one.
case $v in
  "") v=$(curl -fsSL "https://go.dev/VERSION?m=text" | sed -n '1s/^go//p') ;;
  *.*.* | 1.[0-9] | 1.1[0-9] | 1.20) ;;
  *) v=$v.0 ;;
esac
dir=$WORKBENCH_TOOLCHAINS/go$v
if [ ! -x "$dir/bin/go" ]; then
  case $(uname -m) in x86_64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "No Go build for $(uname -m)"; exit 1 ;; esac
  file=go$v.linux-$arch.tar.gz
  work=$(mktemp -d "$WORKBENCH_TOOLCHAINS/.go-XXXXXX")
  curl -fsSL -o "$work/$file" "https://dl.google.com/go/$file"
  echo "$(curl -fsSL "https://dl.google.com/go/$file.sha256")  $work/$file" | sha256sum -c -
  tar -xzf "$work/$file" -C "$work"
  rm -rf "$dir"
  mv "$work/go" "$dir"
  rm -rf "$work"
fi
mkdir -p "$WORKBENCH_TOOLCHAINS/bin"
ln -sf "$dir/bin/go" "$dir/bin/gofmt" "$WORKBENCH_TOOLCHAINS/bin/"`;

// Without a server to start there is nothing to preview: a CLI or library
// records its tests after every turn instead.
function noPreview(d: EnvironmentDefinition) {
  d.ports = [];
  if (d.test) d.testOnTurn = true;
}
