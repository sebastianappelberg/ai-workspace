// The operations contract's pure parts: the schema subset a form can draw,
// input checks, read queries, and sealing, against the contract's test vector
// and across the checker's node:crypto and the browser's WebCrypto.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  checkContract,
  generateKey,
  generateSealKey,
  inputProblems,
  openValue,
  operationQuery,
  readCatalogue,
  sealedHeader,
  sealThumbprint,
  sealValue,
} from "../docs/operations/check.mjs";
import { open, outputKey, seal, sealKeyThumbprint } from "../contract/seal.ts";
import { jobOutputs } from "../contract/runner-protocol.ts";

const root = resolve(import.meta.dirname, "..");
// The contract's test vector: a throwaway key made only for it.
const vectorKey = {
  kty: "OKP" as const,
  crv: "X25519" as const,
  x: "-aGTlHx0vyiJF67UkZQk2ZTDuDqeFqdq9y4BV-n9qWg",
  d: "yMiVz0WkGb6PqnArWmmWwhWjpkcNHLvyhSwT6ZJW2XA",
};
const vector =
  "eyJhbGciOiJFQ0RILUVTIiwiZW5jIjoiQTI1NkdDTSIsImtpZCI6InNlYWwtMSIsImVwayI6eyJ4IjoicC05M3pjV2QyZmlpSlFRR0hLLUYzVmJTTUpuQl9FdnFUTThyZjcteGRnYyIsImNydiI6IlgyNTUxOSIsImt0eSI6Ik9LUCJ9fQ..1jbZs_VY47bb9ZCK.08cOMTbvp1XB6WH6GK4BNhnGVBqpyjilxYVeVsvA8fnd6GuT6iQ.fxM2b-36ZpqGg4_iRCjfUw";
const vectorText = "correct horse battery staple — ålö";

const write = (input: unknown, extra: object = {}) => ({
  id: "x.write",
  title: "Write",
  kind: "write",
  reversible: false,
  destructive: false,
  input,
  ...extra,
});
const sealKey = {
  kty: "OKP" as const,
  crv: "X25519" as const,
  kid: "k",
  x: vectorKey.x,
};
/** Why one property can't be drawn, or nothing if it can. */
const unavailable = (property: unknown, op: object = {}) =>
  readCatalogue({
    sealKey,
    operations: [write({ type: "object", properties: { p: property } }, op)],
  }).catalogue!.operations[0].unavailable;

test("the schema subset draws every kind of field, in order, and nothing else", () => {
  const { catalogue, problems } = readCatalogue({
    sealKey,
    operations: [
      write(
        {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          additionalProperties: false,
          required: ["name", "secret"],
          properties: {
            name: {
              type: "string",
              title: "Name",
              minLength: 1,
              maxLength: 40,
              pattern: "^[a-z]+$",
            },
            secret: { type: "string", "x-secret": true, minLength: 10 },
            day: { type: "string", format: "date" },
            at: { type: "string", format: "date-time" },
            link: { type: "string", format: "uri" },
            count: { type: "integer", minimum: 1, maximum: 9, default: 3 },
            ratio: { type: "number", minimum: 0, maximum: 1 },
            on: { type: "boolean", default: true },
            role: { enum: ["a", "b"], type: "string" },
            level: { enum: [1, 2, 3] },
            tags: {
              type: "array",
              items: { type: "string", maxLength: 9 },
              maxItems: 5,
              minItems: 1,
            },
            ids: {
              type: "array",
              items: { type: "integer", minimum: 1 },
              maxItems: 9,
            },
            picks: { type: "array", items: { enum: ["x", "y"] }, maxItems: 2 },
          },
        },
        { secretOutputs: ["token"], group: "G" },
      ),
    ],
  });
  assert.deepEqual(problems, []);
  const [op] = catalogue!.operations;
  assert.equal(op.unavailable, undefined);
  assert.deepEqual(
    op.fields.map((f) => [f.name, f.kind, f.required]),
    [
      ["name", "string", true],
      ["secret", "string", true],
      ["day", "string", false],
      ["at", "string", false],
      ["link", "string", false],
      ["count", "integer", false],
      ["ratio", "number", false],
      ["on", "boolean", false],
      ["role", "enum", false],
      ["level", "enum", false],
      ["tags", "array", false],
      ["ids", "array", false],
      ["picks", "array", false],
    ],
  );
  assert.equal((op.fields[1] as { secret?: boolean }).secret, true);
  assert.deepEqual(op.secretOutputs, ["token"]);
  assert.deepEqual(catalogue!.sealKey, sealKey);
});

test("an operation outside the subset is kept, marked unavailable, and says why", () => {
  const cases: [unknown, RegExp, object?][] = [
    [{ oneOf: [{ type: "string" }] }, /"oneOf"/],
    [{ type: "object" }, /must be a string, integer/],
    [{ type: "array", items: { type: "string" } }, /maxItems/],
    [
      { type: "array", items: { type: "boolean" }, maxItems: 2 },
      /strings, whole numbers or choices/,
    ],
    [
      { type: "array", items: { type: "string", title: "T" }, maxItems: 2 },
      /"title"/,
    ],
    [{ enum: ["a", 1] }, /all strings or all whole numbers/],
    [{ enum: ["a", "a"] }, /twice/],
    [{ enum: [] }, /1 to 100/],
    [{ enum: ["a"], type: "integer" }, /doesn't match/],
    [{ type: "integer", maximum: 2 ** 60 }, /2\^53/],
    [{ type: "string", pattern: "(" }, /isn't a regular expression/],
    [{ type: "string", format: "email" }, /"format"/],
    [{ type: "string", minLength: 5, maxLength: 2 }, /above/],
    [{ type: "integer", default: "x" }, /default must be a whole number/],
    [
      { type: "string", "x-secret": true, pattern: "x" },
      /can't have a default, pattern or format/,
    ],
    [
      { type: "string", "x-secret": true },
      /reads take no secrets/,
      { kind: "read", reversible: undefined, destructive: undefined },
    ],
  ];
  for (const [property, why, op] of cases)
    assert.match(
      unavailable(property, op) ?? "drawn",
      why,
      JSON.stringify(property),
    );
  const root = (input: unknown) =>
    readCatalogue({ operations: [write(input)] }).catalogue!.operations[0]
      .unavailable ?? "";
  assert.match(root({ type: "array" }), /"type": "object"/);
  assert.match(
    root({ type: "object", additionalProperties: true }),
    /additionalProperties/,
  );
  assert.match(
    root({ type: "object", properties: { "a-b": { type: "string" } } }),
    /property name/,
  );
  assert.match(
    root({ type: "object", required: ["missing"], properties: {} }),
    /required/,
  );
  assert.match(
    root({
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 51 }, (_, i) => [`p${i}`, { type: "string" }]),
      ),
    }),
    /more than 50/,
  );
  // A secret input needs a sealing key to seal it to.
  assert.match(
    readCatalogue({
      operations: [
        write({
          type: "object",
          properties: { s: { type: "string", "x-secret": true } },
        }),
      ],
    }).catalogue!.operations[0].unavailable!,
    /sealKey/,
  );
  // A write must say whether it can be undone and whether it destroys.
  assert.match(
    readCatalogue({ operations: [{ id: "w", title: "W", kind: "write" }] })
      .catalogue!.operations[0].unavailable!,
    /reversible/,
  );
  assert.match(
    readCatalogue({
      operations: [{ id: "r", title: "R", kind: "read", secretOutputs: ["t"] }],
    }).catalogue!.operations[0].unavailable!,
    /no "secretOutputs"/,
  );
});

test("a write that acts outside the app says so, and the flag survives to the application", () => {
  const ops = readCatalogue({
    operations: [
      write(undefined, { id: "mail.send", external: true }),
      write(undefined, { id: "note.add", external: false }),
      write(undefined, { id: "note.edit" }),
      write(undefined, { id: "odd.flag", external: "yes" }),
      { id: "r", title: "R", kind: "read", external: true },
    ],
  }).catalogue!.operations;
  const [mail, add, edit, odd, read] = ops;
  assert.equal(mail.external, true);
  assert.equal(mail.unavailable, undefined);
  assert.equal(add.external, undefined);
  assert.equal(edit.external, undefined);
  // Not well formed: it can't run at all, and counts as external meanwhile.
  assert.match(odd.unavailable!, /"external" must be true or false/);
  assert.equal(odd.external, true);
  assert.match(read.unavailable!, /no "external"/);
  // The runner's report keeps it: the application's schema doesn't strip it.
  const reported = jobOutputs.catalogue.parse({
    outcome: "ok",
    operations: ops,
  });
  assert.equal(reported.operations![0].external, true);
  assert.equal(reported.operations![3].external, true);
});

test("the catalogue's own limits: ids, repeats, counts and the sealing key", () => {
  const read = (id: unknown) => ({ id, title: "R", kind: "read" });
  const { catalogue, problems } = readCatalogue({
    sealKey: { kty: "OKP", crv: "X25519", kid: "bad kid!", x: "short" },
    operations: [
      read("ok.one"),
      read("Upper"),
      read("ok.one"),
      read(7),
      ...Array.from({ length: 200 }, (_, i) => read(`n${i}`)),
    ],
  });
  assert.equal(catalogue!.sealKey, undefined);
  assert.equal(
    catalogue!.operations.length,
    197,
    "Bad and repeated ids are dropped",
  );
  assert.ok(problems.some((p) => /more than 200/.test(p)));
  assert.ok(problems.some((p) => /not "Upper"/.test(p)));
  assert.ok(problems.some((p) => /listed twice/.test(p)));
  assert.ok(problems.some((p) => /sealKey/.test(p)));
  assert.deepEqual(readCatalogue([]).problems, [
    "GET /operations must answer a JSON object.",
  ]);
  assert.equal(readCatalogue({}).catalogue, undefined);
  // Text is clipped and kept as text: a planted tag stays a string.
  const [op] = readCatalogue({
    operations: [
      { id: "t", title: "<b>x</b>", kind: "read", group: "\u001b[31mRed" },
    ],
  }).catalogue!.operations;
  assert.equal(op.title, "<b>x</b>");
  assert.equal(op.group, "Red", "Colour codes are dropped");
});

test("inputs are checked field by field, with secrets absent, sealed or plain as asked", () => {
  const { catalogue } = readCatalogue({
    sealKey,
    operations: [
      write({
        type: "object",
        required: ["name", "password"],
        properties: {
          name: { type: "string", maxLength: 3 },
          password: { type: "string", "x-secret": true, minLength: 2 },
          count: { type: "integer", minimum: 1 },
          tags: { type: "array", items: { enum: ["a"] }, maxItems: 1 },
          at: { type: "string", format: "date-time" },
        },
      }),
    ],
  });
  const fields = catalogue!.operations[0].fields;
  const names = (input: unknown, secrets?: "absent" | "sealed" | "required") =>
    inputProblems(fields, input, { secrets }).map((p) => p.field);
  assert.deepEqual(names({ name: "abc" }, "absent"), []);
  assert.deepEqual(names({ name: "abc", password: "x" }, "absent"), [
    "password",
  ]);
  assert.deepEqual(names({ name: "abc", password: "plaintext" }, "sealed"), [
    "password",
  ]);
  assert.deepEqual(
    names({ name: "abc", password: sealValue(sealKey, "pw", "k") }, "sealed"),
    [],
  );
  assert.deepEqual(
    names({
      name: "abcd",
      password: "pw",
      count: 0,
      tags: ["a", "a"],
      at: "2026-11-08",
      extra: 1,
    }),
    ["extra", "name", "count", "tags", "at"],
  );
  // Lengths count characters, not UTF-16 units.
  assert.deepEqual(names({ name: "ååå", password: "pw" }), []);
  assert.equal(
    inputProblems(fields, [])[0].message,
    "The input must be an object.",
  );
  // A read's query: one parameter per value, arrays repeated, empties left out.
  assert.equal(
    operationQuery({
      q: "a b&c",
      page: 2,
      on: false,
      tags: ["x", "y"],
      none: "",
      gone: undefined,
    }),
    "q=a+b%26c&page=2&on=false&tags=x&tags=y",
  );
});

test("sealed values follow the contract's vector, in node:crypto and in the browser's WebCrypto", async () => {
  assert.equal(openValue(vectorKey, vector, { kid: "seal-1" }), vectorText);
  assert.throws(
    () => openValue(vectorKey, vector, { kid: "other" }),
    /another key/,
  );
  const browserKey = await crypto.subtle.importKey(
    "jwk",
    vectorKey,
    { name: "X25519" },
    false,
    ["deriveBits"],
  );
  assert.equal(await open(browserKey, vector), vectorText);
  // A tampered ciphertext, tag or header never opens, and isn't plaintext.
  const parts = vector.split(".");
  const flip = (part: string) => {
    const bytes = Buffer.from(part, "base64url");
    bytes[0] ^= 1;
    return bytes.toString("base64url");
  };
  for (const tampered of [
    [parts[0], "", parts[2], flip(parts[3]), parts[4]],
    [parts[0], "", parts[2], parts[3], flip(parts[4])],
    [parts[0], "", flip(parts[2]), parts[3], parts[4]],
  ]) {
    assert.throws(
      () => openValue(vectorKey, tampered.join(".")),
      /doesn't open/,
    );
    await assert.rejects(open(browserKey, tampered.join(".")));
  }
  // Only ECDH-ES with A256GCM, without zip or an encrypted key.
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
  for (const changed of [
    { ...header, alg: "ECDH-ES+A256KW" },
    { ...header, enc: "A128GCM" },
    { ...header, zip: "DEF" },
  ])
    assert.equal(
      sealedHeader(
        [
          Buffer.from(JSON.stringify(changed)).toString("base64url"),
          ...parts.slice(1),
        ].join("."),
      ),
      undefined,
    );
  assert.equal(
    sealedHeader([parts[0], "key", ...parts.slice(2)].join(".")),
    undefined,
  );
  assert.equal(sealedHeader("plaintext"), undefined);
  // Each side opens what the other sealed, and they agree on the thumbprint.
  const app = generateSealKey("app-1");
  assert.equal(
    openValue(app, await seal(app, "från webbläsaren"), { kid: "app-1" }),
    "från webbläsaren",
  );
  const device = await outputKey();
  assert.equal(
    await open(device.privateKey, sealValue(device.seal, "tok_1")),
    "tok_1",
  );
  assert.equal(await sealKeyThumbprint(app), sealThumbprint(app));
  // RFC 8037's example key, whose RFC 7638 thumbprint is published there.
  assert.equal(
    sealThumbprint({
      kty: "OKP",
      crv: "Ed25519",
      x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
    }),
    "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k",
  );
});

const freePort = () =>
  new Promise<number>((done) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
test("the checker catches an app that ignores a write's body or takes a plaintext secret", async (t) => {
  const source = readFileSync(
    resolve(root, "docs/operations/reference/server.ts"),
    "utf8",
  );
  const broken = {
    "ignores bdh": source.replace(/\s*\|\|\s*claims\.bdh !== write\.bdh/, ""),
    "takes plaintext": source.replace(
      "secrets[name] = openSealed(input[name]);",
      "secrets[name] = (() => { try { return openSealed(input[name]); } catch { return String(input[name]); } })();",
    ),
  };
  for (const [what, code] of Object.entries(broken)) {
    assert.notEqual(code, source, `${what} changes the reference`);
    const directory = mkdtempSync(resolve(tmpdir(), "ops-broken-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = resolve(directory, "server.ts");
    writeFileSync(file, code);
    const key = generateKey();
    const port = await freePort();
    const base = `http://127.0.0.1:${port}/ops`;
    const child = spawn(process.execPath, [file], {
      env: {
        ...process.env,
        PORT: String(port),
        OPS_PUBLIC_KEYS: key.x,
        OPS_BASE_URL: base,
        OPS_LOG_FILE: resolve(directory, "logs.jsonl"),
        OPS_STATE_FILE: resolve(directory, "state.json"),
        OPS_SEAL_KEY_FILE: resolve(directory, "seal.json"),
      },
      stdio: "ignore",
    });
    t.after(() => child.kill());
    for (let tries = 0; ; tries++) {
      if (
        await fetch(base).then(
          () => true,
          () => false,
        )
      )
        break;
      assert.ok(tries < 200, "The broken copy started");
      await new Promise((done) => setTimeout(done, 50));
    }
    const result = await checkContract({ base, key, writes: true });
    if (what === "ignores bdh") {
      assert.ok(
        result.problems.some((p) => /without "bdh"/.test(p)),
        result.problems.join("\n"),
      );
      assert.ok(
        result.problems.some((p) => /"bdh" is for a different body/.test(p)),
      );
    } else
      assert.ok(
        result.problems.some((p) =>
          /secret sent as plaintext.*must answer "refused"/.test(p),
        ),
        result.problems.join("\n"),
      );
  }
});
