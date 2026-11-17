// What most application and domain tests start from.
import type { Config } from "../server/auth.ts";
import type { Store } from "../server/store.ts";
import type { TestContext } from "node:test";

/** Fixtures own their databases until this test ends, including on failure. */
export function closeAfterTest<
  T extends { db: { isOpen: boolean }; close(): void },
>(t: TestContext, resource: T): T {
  t.after(() => {
    if (resource.db.isOpen) resource.close();
  });
  return resource;
}

export const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  dataDir: "/tmp/test",
};
export const model = (harness: "codex" | "claude" = "codex") => ({
  harness,
  model: "test-model",
  effort: "high" as const,
});
/** Chooses models as an owner does in Settings; a new store has none. */
export function configured(store: Store) {
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: { codex: model("codex"), claude: model("claude") },
    review: model(),
    automation: model(),
  });
  return store;
}
