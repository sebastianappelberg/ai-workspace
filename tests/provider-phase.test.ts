import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  saveProviderPhase,
  loadProviderPhase,
  saveNativeContinuation,
  loadNativeContinuation,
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

test("failed, limited, and interrupted invocations retain conversation identity without replaying success", () => {
  const root = mkdtempSync(resolve(tmpdir(), "provider-resume-"));
  try {
    for (const [id, code, stopped, failed, limited] of [
      ["failed", 1, false, true, false],
      ["limited", 0, false, true, true],
      ["interrupted", 137, true, false, false],
    ] as const) {
      const dir = resolve(root, id);
      mkdirSync(dir);
      saveProviderPhase(
        dir,
        "claude",
        "turn",
        "revision",
        { output: "Partial", nativeId: id, failed, limited },
        code,
        stopped,
      );
      assert.equal(
        loadProviderPhase(dir, "claude", "turn", "revision"),
        undefined,
      );
      assert.deepEqual(loadNativeContinuation(root, "claude", id, true), {
        nativeId: id,
        history: undefined,
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retry prefers its own live identity, rebuilds context, and never inherits another provider or review", () => {
  const root = mkdtempSync(resolve(tmpdir(), "provider-live-"));
  try {
    const current = resolve(root, "current");
    mkdirSync(current);
    saveNativeContinuation(current, "claude", "turn", "live-native");
    const history = { messageIds: ["owner"], artifactIds: [] };
    writeFileSync(
      resolve(current, "context-state.json"),
      JSON.stringify(history),
    );
    for (const [id, harness, kind] of [
      ["review", "claude", "review"],
      ["other-provider", "codex", "turn"],
      ["later", "claude", "turn"],
    ] as const) {
      const dir = resolve(root, id);
      mkdirSync(dir);
      saveNativeContinuation(dir, harness, kind, id);
    }
    utimesSync(current, new Date(0), new Date(0));
    assert.deepEqual(loadNativeContinuation(root, "claude", "current", true), {
      nativeId: "live-native",
      history: undefined,
    });
    assert.equal(
      loadNativeContinuation(root, "claude", "current", false)?.nativeId,
      "later",
    );
    rmSync(resolve(root, "later"), { recursive: true });
    assert.deepEqual(loadNativeContinuation(root, "claude", "next", false), {
      nativeId: "live-native",
      history,
    });
    // A torn or absent checkpoint must not prevent recovery from valid history.
    writeFileSync(resolve(current, "native.json"), "{");
    assert.equal(
      loadNativeContinuation(root, "claude", "next", false),
      undefined,
    );
    assert.equal(
      loadNativeContinuation(root, "codex", "next", false)?.nativeId,
      "other-provider",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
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

test("a resumed conversation that fails without a response is abandoned, so later turns and retries start fresh", () => {
  const root = mkdtempSync(resolve(tmpdir(), "provider-abandon-"));
  try {
    const earlier = resolve(root, "earlier"),
      broken = resolve(root, "broken");
    mkdirSync(earlier);
    saveNativeContinuation(earlier, "claude", "turn", "native");
    utimesSync(earlier, new Date(0), new Date(0));
    mkdirSync(broken);
    const failure = {
      output: "",
      nativeId: "native",
      failed: true,
      limited: false,
      error: "Prompt is too long",
    };
    // Docker's own launch failure says nothing about the conversation.
    saveProviderPhase(
      broken,
      "claude",
      "turn",
      "r",
      failure,
      125,
      false,
      "native",
    );
    assert.equal(
      loadNativeContinuation(root, "claude", "broken", true)?.nativeId,
      "native",
    );
    saveProviderPhase(
      broken,
      "claude",
      "turn",
      "r",
      failure,
      1,
      false,
      "native",
    );
    assert.equal(
      loadNativeContinuation(root, "claude", "broken", true),
      undefined,
    );
    assert.equal(
      loadNativeContinuation(root, "claude", "next", false),
      undefined,
    );
    // A fresh conversation started afterwards is resumed normally.
    // Age the broken run so both directories never share an mtime.
    utimesSync(broken, new Date(1000), new Date(1000));
    const fresh = resolve(root, "fresh");
    mkdirSync(fresh);
    saveNativeContinuation(fresh, "claude", "turn", "fresh-native");
    assert.equal(
      loadNativeContinuation(root, "claude", "next", false)?.nativeId,
      "fresh-native",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a retry without its own conversation starts fresh instead of inheriting an earlier one", () => {
  const root = mkdtempSync(resolve(tmpdir(), "provider-retry-"));
  try {
    const earlier = resolve(root, "earlier");
    mkdirSync(earlier);
    saveNativeContinuation(earlier, "claude", "turn", "earlier-native");
    mkdirSync(resolve(root, "current"));
    assert.equal(
      loadNativeContinuation(root, "claude", "current", true),
      undefined,
    );
    assert.equal(
      loadNativeContinuation(root, "claude", "current", false)?.nativeId,
      "earlier-native",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
