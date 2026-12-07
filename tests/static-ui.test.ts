import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
  assetCaching,
  namesFile,
  pageCaching,
  serveBuiltUi,
} from "../server/static-ui.ts";

function builtUi() {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-ui-"));
  mkdirSync(resolve(root, "assets"));
  writeFileSync(resolve(root, "index.html"), "<!doctype html><p>page</p>");
  writeFileSync(resolve(root, "assets/index-new.css"), "p{}");
  writeFileSync(resolve(root, "sw.js"), "");
  const app = new Hono();
  app.get("/api/health", (c) => c.json({ ok: true }));
  serveBuiltUi(app, root);
  return { app, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("the page is revalidated on every launch and assets are cached for good", async () => {
  const { app, done } = builtUi();
  try {
    for (const path of ["/", "/index.html", "/setup"]) {
      const r = await app.request(path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get("content-type") || "", /text\/html/, path);
      assert.equal(r.headers.get("cache-control"), pageCaching, path);
      assert.match(await r.text(), /page/, path);
    }
    const css = await app.request("/assets/index-new.css");
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") || "", /text\/css/);
    assert.equal(css.headers.get("cache-control"), assetCaching);
    assert.equal(
      (await app.request("/sw.js")).headers.get("cache-control"),
      pageCaching,
    );
    assert.equal((await app.request("/api/health")).status, 200);
  } finally {
    done();
  }
});

test("an asset an earlier build named is missing, not answered with the page", async () => {
  const { app, done } = builtUi();
  try {
    for (const path of [
      "/assets/index-old.css",
      "/assets/chunk-old.js",
      "/icon-old.png",
    ]) {
      const r = await app.request(path);
      assert.equal(r.status, 404, path);
      assert.doesNotMatch(r.headers.get("content-type") || "", /text\/html/);
      assert.equal(r.headers.get("cache-control"), null, path);
    }
  } finally {
    done();
  }
});

test("only app pages fall back to the page", () => {
  assert.equal(namesFile("/"), false);
  assert.equal(namesFile("/setup"), false);
  assert.equal(namesFile("/assets/"), true);
  assert.equal(namesFile("/assets/index-x.css"), true);
  assert.equal(namesFile("/manifest.webmanifest"), true);
});
