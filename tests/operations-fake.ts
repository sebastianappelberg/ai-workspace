// The operations half of the end-to-end fake app: a catalogue with a read, a
// plain write, a write with a secret input, one with a secret output and a
// destructive one. It keeps each Idempotency-Key's answer and counts effects.
import type { ServerResponse } from "node:http";
import {
  bodyHash,
  generateSealKey,
  inputProblems,
  openValue,
  readCatalogue,
  sealValue,
} from "../docs/operations/check.mjs";

export function operationsState() {
  const sealKey = generateSealKey("seal-test");
  return {
    /** Offered once set: tests turn operations on. */
    operations: false,
    sealKey,
    greeting: "",
    accounts: [] as { id: number; username: string; password: string }[],
    tokens: [] as string[],
    /** What each key was used for, and the answer it got. */
    keys: new Map<
      string,
      { operation: string; bdh: string; answer: unknown }
    >(),
    opEffects: new Map<string, number>(),
    reads: [] as { operation: string; query: string }[],
    /** Answers this operation with a plaintext secret output, against the contract. */
    leakSecret: false,
    /** Also offers a write named `decide`, like a queue decision's operation. */
    decideWrite: false,
    /** Mints tokens this long instead of the usual short ones. */
    tokenLength: 0,
    catalogue() {
      return {
        sealKey: {
          kty: "OKP",
          crv: "X25519",
          kid: this.sealKey.kid,
          x: this.sealKey.x,
        },
        operations: [
          {
            id: "notes.search",
            title: "Search notes",
            kind: "read",
            group: "Notes",
            input: {
              type: "object",
              properties: {
                q: { type: "string", maxLength: 50 },
                page: { type: "integer", minimum: 1 },
              },
            },
          },
          {
            id: "settings.greeting",
            title: "Set the greeting",
            kind: "write",
            group: "Settings",
            reversible: true,
            destructive: false,
            input: {
              type: "object",
              required: ["greeting"],
              properties: { greeting: { type: "string", maxLength: 80 } },
            },
          },
          {
            id: "accounts.create",
            title: "Create an account",
            kind: "write",
            group: "Accounts",
            reversible: false,
            destructive: false,
            input: {
              type: "object",
              required: ["username", "password"],
              properties: {
                username: { type: "string", maxLength: 20 },
                password: { type: "string", "x-secret": true, minLength: 10 },
                // Optional: left empty, it isn't sent.
                recovery: { type: "string", "x-secret": true },
              },
            },
          },
          {
            id: "tokens.mint",
            title: "Mint a token",
            kind: "write",
            group: "Accounts",
            reversible: true,
            destructive: false,
            input: {
              type: "object",
              required: ["account"],
              properties: { account: { type: "integer", minimum: 1 } },
            },
            secretOutputs: ["token"],
          },
          {
            id: "mail.send",
            title: "Email an account",
            kind: "write",
            group: "Accounts",
            reversible: false,
            destructive: false,
            external: true,
            input: {
              type: "object",
              required: ["account"],
              properties: { account: { type: "integer", minimum: 1 } },
            },
          },
          {
            id: "accounts.delete",
            title: "Delete an account",
            kind: "write",
            group: "Accounts",
            reversible: false,
            destructive: true,
            input: {
              type: "object",
              required: ["account"],
              properties: { account: { type: "integer", minimum: 1 } },
            },
          },
          ...(this.decideWrite
            ? [
                {
                  id: "decide",
                  title: "Record a decision",
                  kind: "write",
                  reversible: true,
                  destructive: false,
                  input: {
                    type: "object",
                    required: ["note"],
                    properties: { note: { type: "string", maxLength: 80 } },
                  },
                },
              ]
            : []),
          {
            id: "odd.shape",
            title: "Outside the subset",
            kind: "read",
            input: {
              type: "object",
              properties: { x: { oneOf: [{ type: "string" }] } },
            },
          },
        ],
      };
    },
  };
}
type State = ReturnType<typeof operationsState> & { base: string };
type Json = (status: number, body: unknown) => void;
const count = (state: State, id: string) =>
  state.opEffects.set(id, (state.opEffects.get(id) ?? 0) + 1);

export function operationsHandlers(state: State) {
  const spec = (id: string) =>
    readCatalogue(state.catalogue()).catalogue!.operations.find(
      (o) => o.id === id,
    );
  function read(id: string, query: URLSearchParams, json: Json) {
    const op = spec(id);
    if (!op) return json(404, { error: { code: "not_found", message: "No." } });
    if (op.kind !== "read")
      return json(405, { error: { code: "method", message: "POST it." } });
    state.reads.push({ operation: id, query: query.toString() });
    const input: Record<string, unknown> = {};
    for (const [name, value] of query)
      input[name] = name === "page" ? Number(value) : value;
    const wrong = inputProblems(op.fields, input);
    if (wrong.length)
      return json(422, {
        error: { code: "invalid_input", message: "Wrong.", fields: wrong },
      });
    const q = String(input.q ?? "");
    return json(200, {
      output: {
        notes: [`Note about ${q || "nothing"}`],
        email: "personal@example.com",
      },
    });
  }
  function act(id: string, body: any) {
    const op = spec(id)!;
    const input = body.input ?? {};
    const errors: { field?: string; message: string }[] = [];
    const secrets: Record<string, string> = {};
    for (const f of op.fields)
      if ("secret" in f && f.secret && input[f.name] !== undefined)
        try {
          secrets[f.name] = openValue(state.sealKey, input[f.name], {
            kid: state.sealKey.kid,
          });
        } catch {
          errors.push({ field: f.name, message: "Must be sealed." });
        }
    errors.push(
      ...inputProblems(
        op.fields.filter((f) => !("secret" in f && f.secret)),
        Object.fromEntries(
          Object.entries(input).filter(
            ([k]) => !(k in secrets) && !errors.some((e) => e.field === k),
          ),
        ),
      ),
    );
    if (errors.length)
      return { result: "refused", message: "Refused.", errors };
    if (id === "settings.greeting") {
      if (state.greeting === input.greeting)
        return { result: "already_done", message: "Already so." };
      state.greeting = input.greeting;
      count(state, id);
      return { result: "done", message: "Greeting set." };
    }
    if (id === "accounts.create") {
      const account = {
        id: state.accounts.length + 1,
        username: input.username,
        password: secrets.password,
      };
      state.accounts.push(account);
      count(state, id);
      return {
        result: "done",
        message: "Created.",
        output: { id: account.id },
      };
    }
    if (id === "tokens.mint") {
      const token = state.tokenLength
        ? "t".repeat(state.tokenLength)
        : `tok_${state.tokens.length + 1}_secret`;
      state.tokens.push(token);
      count(state, id);
      return {
        result: "done",
        message: "Minted.",
        output: {
          id: state.tokens.length,
          token: state.leakSecret ? token : sealValue(body.seal, token),
        },
      };
    }
    count(state, id);
    if (id === "decide") return { result: "done", message: "Recorded." };
    return { result: "done", message: "Deleted." };
  }
  function operation(
    id: string,
    key: string,
    raw: Buffer,
    json: Json,
    _res: ServerResponse,
  ) {
    const op = spec(id);
    if (!op) return json(404, { error: { code: "not_found", message: "No." } });
    if (op.kind !== "write")
      return json(405, { error: { code: "method", message: "GET it." } });
    let body: any;
    try {
      body = JSON.parse(raw.toString());
    } catch {
      return json(400, { error: { code: "bad_request", message: "JSON." } });
    }
    const bdh = bodyHash(raw);
    const known = state.keys.get(key);
    if (known)
      return json(
        200,
        known.operation === id && known.bdh === bdh
          ? known.answer
          : { result: "conflict", message: "Used for something else." },
      );
    const answer = act(id, body);
    state.keys.set(key, { operation: id, bdh, answer });
    return json(200, answer);
  }
  return { operation, read };
}
