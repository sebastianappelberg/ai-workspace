// What most application and domain tests start from.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "../server/auth.ts";
import type { Store } from "../server/store.ts";
import type { Provider } from "../shared/types.ts";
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

/** Binds a server to a free loopback port and answers that port. */
export async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

/** The ISO timestamp this many days from now; negative days are past. */
export const laterDays = (days: number) =>
  new Date(Date.now() + days * 24 * 3600_000).toISOString();

/**
 * Polls every `every` ms until `ready` answers something truthy, and returns
 * that; fails naming `what` after `ms`.
 */
export async function until<T>(
  what: string,
  ready: () => T | Promise<T>,
  ms = 60_000,
  every = 50,
): Promise<Exclude<T, false | undefined | null | 0 | "">> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await ready();
    if (value) return value as Exclude<T, false | undefined | null | 0 | "">;
    assert.ok(Date.now() < deadline, `Timed out waiting: ${what}`);
    await new Promise((done) => setTimeout(done, every));
  }
}

export const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  dataDir: "/tmp/test",
};
export const model = (harness: Provider = "codex") => ({
  harness,
  model: "test-model",
  effort: "high" as const,
});
/** Chooses models as an owner does in Settings; a new store has none. */
export function configured(store: Store) {
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      codex: model("codex"),
      claude: model("claude"),
      antigravity: model("antigravity"),
    },
    review: model(),
    automation: model(),
  });
  return store;
}
/**
 * A rated review result: each finding an introduced P1 under its id, with an
 * account of the round before's blockers `open` (rated again: not fixed).
 */
export const rated = (
  findings: Record<string, string>,
  open: string[] = [],
) => {
  const items = Object.entries(findings).map(([id, text]) => ({
    id,
    severity: "P1" as const,
    introduced: true,
    text,
  }));
  return {
    review: {
      passed: !items.length,
      findings: [],
      items,
      ...(open.length && {
        prior: open.map((id) => ({
          id,
          status: id in findings ? ("not-fixed" as const) : ("fixed" as const),
        })),
      }),
    },
  };
};
/** The blocking findings a rated P1 becomes. */
export const ratedLines = (findings: Record<string, string>) =>
  Object.entries(findings).map(([id, text]) => `${id} (P1): ${text}`);
