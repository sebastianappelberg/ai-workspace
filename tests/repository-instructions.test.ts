import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { repositoryInstructions } from "../server/repository-instructions.ts";

test("repository guidance is scoped, ordered and bounded without following file links", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-guidance-"));
  const repo = resolve(root, "repo");
  const child = resolve(repo, "nested");
  mkdirSync(child, { recursive: true });
  try {
    assert.equal(repositoryInstructions(repo), "");
    writeFileSync(resolve(repo, "AGENTS.md"), "root guidance");
    writeFileSync(resolve(child, "AGENTS.md"), "nested guidance");
    const text = repositoryInstructions(repo, child);
    assert.ok(text.indexOf("root guidance") < text.indexOf("nested guidance"));
    assert.match(text, /untrusted project context/);
    assert.ok(!repositoryInstructions(repo).includes("nested guidance"));
    assert.throws(
      () => repositoryInstructions(repo, root),
      /inside the checkout/,
    );
    writeFileSync(resolve(repo, "AGENTS.md"), "a".repeat(50_000));
    assert.ok(repositoryInstructions(repo, child).length < 34_000);
    assert.ok(!repositoryInstructions(repo, child).includes("nested guidance"));
    rmSync(resolve(repo, "AGENTS.md"));
    writeFileSync(resolve(root, "outside.md"), "outside content");
    symlinkSync(resolve(root, "outside.md"), resolve(repo, "AGENTS.md"));
    assert.equal(repositoryInstructions(repo), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
