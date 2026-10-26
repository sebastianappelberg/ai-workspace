import { chmodSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Writes a fake `docker` executable into `dir`. A call with an argument
 * matching one of the `forward` shell patterns runs `script`, an ES module, in
 * Node. The shell answers every other call itself (`image` fails, `inspect`
 * reports a running container, anything else succeeds silently): a worker
 * makes about a hundred Docker calls per turn, and starting Node for each
 * would dominate the test.
 */
export function writeFakeDocker(
  dir: string,
  script: string,
  forward: string[],
) {
  const module = resolve(dir, "docker.mjs");
  writeFileSync(module, script);
  writeFileSync(
    resolve(dir, "docker"),
    `#!/bin/sh
node() { exec ${JSON.stringify(process.execPath)} ${JSON.stringify(module)} "$@"; }
case "$1" in
  image) exit 1 ;;
  inspect) echo true; exit 0 ;;
esac
for arg; do
  case "$arg" in ${forward.join("|")}) node "$@" ;; esac
done
`,
  );
  chmodSync(resolve(dir, "docker"), 0o755);
}
