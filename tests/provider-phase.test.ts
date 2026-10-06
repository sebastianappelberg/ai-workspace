import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  saveProviderPhase,
  loadProviderPhase,
} from "../server/provider-phase.ts";

test("recover completed provider work after setup failure; invalidate reviews when the revision changes", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "provider-phase-"));
  const parsed = {
    output: "Implemented",
    nativeId: "native",
    failed: false,
    limited: false,
  };
  try {
    saveProviderPhase(dir, "claude", "turn", "before", parsed, 0, false);
    assert.deepEqual(
      loadProviderPhase(dir, "claude", "turn", "manual-setup-repair"),
      parsed,
    );
    assert.equal(loadProviderPhase(dir, "codex", "turn", "before"), undefined);
    saveProviderPhase(dir, "claude", "review", "reviewed", parsed, 0, false);
    assert.equal(
      loadProviderPhase(dir, "claude", "review", "modified"),
      undefined,
    );
    assert.deepEqual(
      loadProviderPhase(dir, "claude", "review", "reviewed"),
      parsed,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("interrupted, limited, and failed provider invocations are never replayed as success", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "provider-phase-"));
  try {
    const parsed = { output: "Partial", failed: false, limited: false };
    saveProviderPhase(dir, "codex", "turn", "revision", parsed, 0, true);
    saveProviderPhase(
      dir,
      "codex",
      "turn",
      "revision",
      { ...parsed, limited: true },
      0,
      false,
    );
    saveProviderPhase(dir, "codex", "turn", "revision", parsed, 1, false);
    assert.equal(existsSync(resolve(dir, "provider-result.json")), false);
    assert.equal(
      loadProviderPhase(dir, "codex", "turn", "revision"),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
