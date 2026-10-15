import { spawnSync } from "node:child_process";

// Windows commonly installs py/python rather than python3 (which may be only
// a Microsoft Store alias). Probe the interpreter without opening that alias.
const candidates: [string, string[]][] =
  process.platform === "win32"
    ? [
        ["py", ["-3"]],
        ["python", []],
        ["python3", []],
      ]
    : [
        ["python3", []],
        ["python", []],
      ];
const python = candidates.find(
  ([executable, args]) =>
    spawnSync(
      executable,
      [...args, "-c", "import sys; sys.exit(sys.version_info < (3, 10))"],
      { stdio: "ignore", timeout: 5000 },
    ).status === 0,
);
if (!python)
  throw new Error("Install Python 3.10 or newer to run the operations checks.");
const [executable, args] = python;
const result = spawnSync(executable, [...args, "scripts/test-operations.py"], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
