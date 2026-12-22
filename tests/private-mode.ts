import assert from "node:assert/strict";
import { statSync } from "node:fs";

export function assertPrivateMode(
  path: string,
  kind: "file" | "directory" = "file",
) {
  const stat = statSync(path);
  assert.ok(kind === "file" ? stat.isFile() : stat.isDirectory(), path);
  // Windows exposes the read-only attribute, not POSIX group/other permissions.
  const mask = process.platform === "win32" ? 0o600 : 0o777;
  assert.equal(
    stat.mode & mask,
    (kind === "file" ? 0o600 : 0o700) & mask,
    path,
  );
}
