import test from "node:test";
import assert from "node:assert/strict";
import { readCatalogue } from "../docs/operations/check.mjs";
import { initial, inputOf } from "../web/operation-input.ts";

const fieldsOf = (properties: object, required: string[] = []) => {
  const { catalogue, problems } = readCatalogue({
    operations: [
      {
        id: "settings.change",
        title: "Change settings",
        kind: "write",
        reversible: true,
        destructive: false,
        input: { type: "object", required, properties },
      },
    ],
  });
  assert.deepEqual(problems, []);
  return catalogue!.operations[0].fields;
};

test("a form sends what the owner set, false and empty lists included, and nothing they didn't", () => {
  const fields = fieldsOf(
    {
      enabled: { type: "boolean" },
      notify: { type: "boolean", default: true },
      agreed: { type: "boolean" },
      tags: { type: "array", maxItems: 10, items: { type: "string" } },
      ids: { type: "array", maxItems: 10, items: { type: "integer" } },
      roles: {
        type: "array",
        maxItems: 3,
        items: { enum: ["member", "admin"] },
      },
      name: { type: "string" },
      limit: { type: "integer" },
    },
    ["agreed", "ids"],
  );
  const fresh = initial(fields);
  // Untouched: only defaults, and a required box as it's shown.
  assert.deepEqual(inputOf(fields, fresh), { notify: true, agreed: false });

  // Turned on then off, and lists cleared: each is said explicitly.
  assert.deepEqual(
    inputOf(fields, {
      ...fresh,
      enabled: false,
      notify: false,
      tags: [""],
      ids: [],
      roles: [],
      name: "",
    }),
    {
      enabled: false,
      notify: false,
      agreed: false,
      tags: [],
      ids: [],
      roles: [],
    },
  );
  assert.deepEqual(
    inputOf(fields, {
      ...fresh,
      enabled: true,
      tags: ["a", " ", "b"],
      ids: ["1", "2"],
      roles: ["admin"],
      name: "maria",
      limit: "5",
    }),
    {
      enabled: true,
      notify: true,
      agreed: false,
      tags: ["a", "b"],
      ids: [1, 2],
      roles: ["admin"],
      name: "maria",
      limit: 5,
    },
  );
});
