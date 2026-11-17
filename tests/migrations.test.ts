import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import {
  baseline,
  dataVersion,
  migrate,
  migrations,
} from "../server/migrations.ts";
import { createApp } from "../server/app.ts";
import {
  localOwnerCookie,
  localOwnerKey,
  type Config,
} from "../server/auth.ts";

test("a new database starts at the code's version, with nothing to back up", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-migrate-"));
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  assert.deepEqual(migrate(store, path), {
    from: 0,
    to: baseline + migrations.length,
  });
  assert.equal(dataVersion(store), baseline + migrations.length);
  assert.ok(!existsSync(`${path}.pre-v0`));
  store.close();
});

test("data older than the baseline is refused, unchanged", () => {
  const store = new Store();
  new Domain(store);
  store.db.exec(`PRAGMA user_version=${baseline - 1}`);
  assert.throws(
    () => migrate(store),
    new RegExp(`older than this code migrates \\(version ${baseline}\\)`),
  );
  assert.equal(dataVersion(store), baseline - 1);
  store.close();
});

test("migrations run forward once, each atomically, after keeping a copy of the data", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-migrate-"));
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  // A brand-new database starts at the baseline and needs no backup.
  assert.deepEqual(migrate(store, path, [], 5), { from: 0, to: 5 });
  new Domain(store);
  const ran: number[] = [];
  const steps = [
    () => ran.push(1),
    (s: Store) => {
      ran.push(2);
      s.put("meta", { ...entity("migrated"), value: "x" });
    },
    () => {
      ran.push(3);
      throw new Error("step three failed");
    },
  ];
  assert.throws(() => migrate(store, path, steps, 5), /step three failed/);
  assert.deepEqual(ran, [1, 2, 3]);
  // Completed steps stay recorded; the failed step left nothing behind.
  assert.equal(dataVersion(store), 7);
  assert.ok(store.get("meta", "migrated"));
  assert.ok(existsSync(`${path}.pre-v5`));
  ran.length = 0;
  steps[2] = () => ran.push(3);
  assert.deepEqual(migrate(store, path, steps, 5), { from: 7, to: 8 });
  assert.deepEqual(ran, [3]);
  assert.ok(existsSync(`${path}.pre-v7`));
  assert.deepEqual(migrate(store, path, steps, 5), { from: 8, to: 8 });
  // Data from newer code is refused rather than guessed at.
  assert.throws(
    () => migrate(store, path, steps.slice(0, 2), 5),
    /newer than this code/,
  );
  store.close();
});

const owner = "local-owner";
/** The owner's API over a store, as the browser calls it. */
function ownerApi(store: Store) {
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const app = createApp(store, config, {
    async call() {
      return { ok: true };
    },
  });
  const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
  return async (path: string, method = "GET") => {
    const r = await app.request(config.origin + path, {
      method,
      headers: { origin: config.origin, cookie },
    });
    return { status: r.status, body: await r.json() };
  };
}

test("an undo recorded for an action this code no longer has is refused", async () => {
  const store = new Store();
  const domain = new Domain(store);
  const ws = domain.createSession(owner, {
    projectId: domain.workspace(owner).id,
    prompt: "Tidy up",
    requestId: "ws",
  });
  store.put("actions", {
    ...entity("gone"),
    projectId: ws.projectId,
    sessionId: ws.id,
    executionId: "turn",
    action: "retired_action",
    title: "Did something retired",
    target: {},
    undo: { action: "retired_inverse", input: {} },
  });
  const undone = await ownerApi(store)("/api/actions/gone/undo", "POST");
  assert.equal(undone.status, 409);
  assert.match(undone.body.error, /can't be undone/);
  assert.equal(store.require("actions", "gone").undoneAt, undefined);
  store.close();
});
