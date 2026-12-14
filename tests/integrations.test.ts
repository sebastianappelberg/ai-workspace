// One structure for every integration: each registered one has a valid
// description and an adapter implementing exactly what it declares; the
// runner lets an adapter reach only the hosts its description names; and no
// core code names an integration, so adding one changes only its folder and
// one line in each registry.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "node:http";
import {
  declaredOperations,
  describedOperations,
  integrationDescriptionSchema,
} from "../contract/integration.ts";
import { actionsOutputs } from "../contract/profiles/actions.ts";
import {
  describe,
  descriptions,
  registerDescription,
  tokenIntegrations,
} from "../integrations/index.ts";
import { standInDescription, standInId } from "./integration-fake.ts";
import { integrations } from "../integrations/adapters.ts";
import { platformApi, PlatformError } from "../integrations/shared/token.ts";
import { apiFor, integrationsFor, runJob } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import type { Passkeys } from "../runner/passkeys.ts";
import type { Job } from "../contract/runner-protocol.ts";
import type { IntegrationDescription } from "../contract/integration.ts";
import { tmpdir } from "node:os";

const root = resolve(import.meta.dirname, "..");

test("every registered integration has a valid description and an adapter for exactly what it declares", () => {
  const folders = readdirSync(resolve(root, "integrations"), {
    withFileTypes: true,
  })
    .filter((e) => e.isDirectory() && e.name !== "shared")
    .map((e) => e.name)
    .sort();
  assert.deepEqual(
    descriptions.map((d) => d.id).sort(),
    folders,
    "Each folder is registered once, under its own id",
  );
  assert.deepEqual(
    integrations.map((i) => i.description.id).sort(),
    folders,
    "The runner's registry has the same integrations",
  );
  for (const { description, adapter } of integrations) {
    const parsed = integrationDescriptionSchema.safeParse(description);
    assert.ok(parsed.success, `${description.id}: ${parsed.error?.message}`);
    assert.equal(adapter.id, description.id);
    assert.deepEqual(
      Object.keys(adapter.run).sort(),
      [...declaredOperations(description)].sort(),
      `${description.id} implements exactly the operations it declares`,
    );
    assert.ok(description.hosts.length, `${description.id} declares hosts`);
    if (description.auth.type === "token")
      assert.ok(adapter.verify, `${description.id} can check a token`);
    assertListedOperations(description);
    for (const r of description.resources)
      if (r.area)
        assert.ok(
          description.areas?.some((a) => a.id === r.area),
          `${description.id}'s ${r.type} names a known area`,
        );
  }
});

/**
 * An integration's own operations are each one the core answers from what
 * it collects, or one its adapter runs; each in the catalogue's shape, and
 * none taking or giving secrets, which only an app's own key can seal.
 */
function assertListedOperations(description: IntegrationDescription) {
  const listed = Array.isArray(description.operations)
    ? description.operations
    : [];
  const { collected, run } = describedOperations(description);
  for (const op of listed) {
    assert.ok(
      collected.includes(op) || run.includes(op),
      `${description.id}'s ${op.id} is answered from what it collects, or its adapter runs it`,
    );
    assert.ok(
      actionsOutputs.catalogue.shape.operations.safeParse([op]).success,
      `${description.id}'s ${op.id} is in the catalogue's shape`,
    );
    assert.ok(
      !op.fields.some((f) => "secret" in f && f.secret) &&
        !op.secretOutputs?.length,
      `${description.id}'s ${op.id} takes and gives no secrets`,
    );
  }
}

test("an integration's own reads and writes are its adapter's, unless it collects them", () => {
  const d = standInDescription();
  assertListedOperations(d);
  assert.deepEqual(
    describedOperations(d).run.map((o) => o.id),
    ["tags", "releases", "create_tag", "delete_tag"],
  );
  // Without the actions profile's read and apply, its adapter runs none.
  const bare = standInDescription({ profiles: { platform: ["deployments"] } });
  assert.deepEqual(describedOperations(bare), { collected: [], run: [] });
  assert.throws(() => assertListedOperations(bare));
});

test("a test's stand-in description is known by id only, until it's undone, and only tests register one", () => {
  const undo = registerDescription(standInDescription());
  try {
    assert.equal(describe(standInId)?.name, "Stand-in");
    assert.ok(!descriptions.some((d) => d.id === standInId));
    assert.ok(!tokenIntegrations.some((d) => d.id === standInId));
    assert.throws(
      () => registerDescription(standInDescription()),
      /already registered/,
    );
    assert.throws(
      () => registerDescription(descriptions[0]),
      /already registered/,
    );
  } finally {
    undo();
  }
  assert.equal(describe(standInId), undefined);
  const callers: string[] = [];
  for (const dir of [
    "server",
    "runner",
    "web",
    "contract",
    "shared",
    "integrations",
    "scripts",
  ])
    for (const name of readdirSync(resolve(root, dir), {
      recursive: true,
      encoding: "utf8",
    })) {
      if (!/\.(?:tsx?|mjs)$/.test(name)) continue;
      const file = `${dir}/${name}`;
      if (file === "integrations/index.ts") continue;
      if (
        /\bregisterDescription\b/.test(
          readFileSync(resolve(root, file), "utf8"),
        )
      )
        callers.push(file);
    }
  assert.deepEqual(callers, [], "Only tests register a stand-in");
});

test("no core code names an integration", () => {
  const ids = descriptions.map((d) => d.id);
  const literal = new RegExp(
    `["'\`](?:${ids.map((id) => id.replace(/[-]/g, "\\-")).join("|")})["'\`:]`,
  );
  const named = new RegExp(
    `\\b(?:${ids.map((i) => i.replace(/-/g, "\\-")).join("|")})\\b`,
    "i",
  );
  const found: string[] = [];
  for (const dir of ["server", "runner", "web", "contract", "shared"])
    for (const name of readdirSync(resolve(root, dir), {
      recursive: true,
      encoding: "utf8",
    })) {
      if (!/\.(?:tsx?|mjs)$/.test(name)) continue;
      const file = `${dir}/${name}`;
      // Stored data from before integrations had folders: frozen as it was.
      if (file === "server/migrations.ts") continue;
      readFileSync(resolve(root, file), "utf8")
        .split("\n")
        .forEach((line, i) => {
          // A quoted id, or a service's name outside a comment.
          const code = line.replace(/\/\/.*$|^\s*\*.*$/, "");
          if (
            literal.test(code) ||
            (/cloudflare/i.test(code) && named.test(code))
          )
            found.push(`${file}:${i + 1}`);
        });
    }
  assert.deepEqual(found, []);
});

test("an adapter reaches only the hosts its description declares, with the credential added by the runner", async (t) => {
  const seen: { host?: string; auth?: string }[] = [];
  const server = createServer((req, res) => {
    seen.push({ host: req.headers.host, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const [cloudflare] = descriptions.filter((d) => d.auth.type === "token");
  const egress = { allowPrivate: true };
  // Its API, as a test points it: the token is added there and nowhere else.
  const api = apiFor(
    cloudflare,
    { egress, apiBases: { [cloudflare.id]: `http://127.0.0.1:${port}` } },
    undefined,
    "secret-token-123",
  );
  await api.fetch("/user");
  assert.equal(seen[0].auth, "Bearer secret-token-123");
  await assert.rejects(
    api.fetch("http://localhost:1/steal"),
    /only reach the hosts it declares/,
  );
  await assert.rejects(
    api.fetch("https://evil.example/steal"),
    /only reach the hosts it declares/,
  );
  // One that reaches its own address reaches that address and no other.
  const app = descriptions.find((d) => d.hosts.includes("{address}"))!;
  const own = apiFor(
    app,
    { egress },
    `http://127.0.0.1:${port}/ops`,
    undefined,
  );
  await own.fetch(`http://127.0.0.1:${port}/ops/health`);
  await assert.rejects(
    own.fetch(`http://localhost:${port}/ops/health`),
    /only reach the hosts it declares/,
  );
  assert.equal(seen.length, 2, "Nothing refused was sent");
});

test("the runner refuses an operation its integration doesn't declare", async (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "integrations-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const site = descriptions.find((d) => !declaredOperations(d).has("health"))!;
  await assert.rejects(
    runJob(
      {
        id: "job",
        leaseToken: "l",
        adapter: site.id,
        operation: "health",
        input: { baseUrl: "https://example.com" },
      } as Job,
      {
        vault: createVault(directory),
        passkeys: {} as Passkeys,
        egress: {},
        integrations: integrationsFor(),
      },
    ),
    /can't run/,
  );
});

test("platformApi.get propagates response.text() read failures instead of swallowing them", async () => {
  const api = platformApi(
    {
      name: "TestPlatform",
      areaOf: () => undefined,
      verify: async () => [],
      resources: async () => ({
        accounts: [],
        proven: [],
        missing: [],
        complete: [],
        resources: [],
      }),
      collect: async () => ({ deployments: [], missing: [] }),
      buildLog: async () => ({ lines: [] }),
    },
    {
      hasCredential: true,
      fetch: async () =>
        ({
          status: 200,
          text: async () => {
            throw new Error("stream truncated");
          },
        }) as unknown as Response,
    },
  );
  await assert.rejects(
    api.get("/user"),
    (err: unknown) =>
      err instanceof PlatformError &&
      err.outcome === "unreachable" &&
      /stream truncated/.test(err.message),
  );
});

test("ops-app propagates response.text() failures in reads and retries them in writes", async () => {
  const ops = integrations.find((i) => i.description.id === "ops-app")!.adapter;
  const signer = {
    kid: "kid-1",
    x: "x-1",
    token: () => "tok",
    sign: () => "sig",
  };

  // 1. Read (signedGet): response.text() rejection propagates as unreachable error message.
  const healthOut = (await ops.run!.health!(
    { baseUrl: "https://app.example.com" },
    {
      signer,
      retryMs: 0,
      api: {
        hasCredential: false,
        fetch: async () =>
          ({
            status: 200,
            text: async () => {
              throw new Error("body read aborted");
            },
          }) as unknown as Response,
      },
      report: async () => {},
    },
  )) as { outcome: string; message?: string };
  assert.equal(healthOut.outcome, "unreachable");
  assert.match(String(healthOut.message), /body read aborted/);

  // 2. Write (sendRequest): response.text() rejection on attempt 1 is retried and succeeds on attempt 2.
  let calls = 0;
  const reported: unknown[] = [];
  const applyOut = (await ops.run!.apply!(
    { pending: [0] },
    {
      signer,
      retryMs: 1,
      approval: {
        id: "app-1",
        connectionId: "conn-1",
        resourceId: "res-1",
        kind: "write",
        state: "resume",
        address: "https://app.example.com",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        items: [{ index: 0, operation: "ping", input: {} }],
      },
      api: {
        hasCredential: false,
        fetch: async () => {
          calls++;
          if (calls === 1)
            return {
              status: 200,
              text: async () => {
                throw new Error("socket reset");
              },
            } as unknown as Response;
          return new Response(JSON.stringify({ result: "done" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
      report: async (ev) => {
        reported.push(ev);
      },
    },
  )) as { outcome: string };
  assert.equal(calls, 2);
  assert.equal(applyOut.outcome, "ok");
  assert.deepEqual(reported, [{ kind: "item", index: 0, status: "done" }]);
});
