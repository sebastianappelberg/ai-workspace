# Operations contract `workbench-ops/1`

An app implements this so the workbench can monitor its production without anyone handling a credential. It's small on purpose: a few read-only JSON endpoints in the app's own language, checked by `check.mjs`.

This version covers **discovery**, **health**, **logs**, **queues** and **operations**. Each capability is optional except health, and adding one doesn't change the others. Implement only what you're asked to.

All endpoints sit under a base URL the app chooses, for example `https://example.com/api/v1/ops`. Every response is JSON and should be `Cache-Control: no-store`.

## Authentication: signed requests

There's no shared secret. The workbench holds a private Ed25519 key, and the app holds only the public key, which isn't a secret and can be committed or kept in configuration.

Each request has an `Authorization` header with the word `Bearer` followed by a JWT:

```json
{ "alg": "EdDSA", "typ": "JWT", "kid": "<key id>" }
{ "iss": "workbench", "aud": "<the base URL>", "iat": 1790000000, "exp": 1790000060, "jti": "<random>" }
```

Public keys are given as base64url: the raw 32 bytes, the same as the `x` member of an Ed25519 JWK.

**On every request, check all of these, in order:**

1. The token has three parts, and its header's `alg` is exactly `EdDSA`. **Never take the algorithm from the token for anything else, and don't use a general JWT library's "any algorithm" mode.** Reject `none` and `HS256`.
2. The signature over `<header>.<payload>` verifies with a public key you trust. Keep a short list of keys, so rotating one is an ordinary change. Use `kid` to pick one, or try each.
3. `aud` equals your base URL exactly.
4. `exp` is still in the future and `iat` is no more than 60 seconds ahead of your clock.

**Refuse with 401** and the error format below:

| Failure | `error.code` |
|---|---|
| No token, bad signature, unknown key, wrong algorithm or wrong audience | `unauthorized` |
| Valid signature, but the time check in step 4 failed | `clock_skew`, with `serverTime` as an RFC 3339 string |

`clock_skew` is reported separately because, on a small server, the usual cause is a clock that hasn't synced since boot. Only return it after the signature verified. Don't log the token.

## Errors

```json
{ "error": { "code": "unauthorized", "message": "A sentence for the owner." } }
```

## Discovery: `GET {base}`

```json
{
  "format": "workbench-ops/1",
  "app": "example",
  "build": "2026.11.03-abc1234",
  "capabilities": ["health", "logs"]
}
```

`build` identifies what's running, such as a commit or version. `capabilities` lists what the app offers: `health` always, `logs` once `/logs` works, `queues` once `/queues` works, and `operations` once `/operations` works. The workbench reads this list, so adding a capability needs no other change.

## Health: `GET {base}/health`

Follows the shape of the IETF *Health Check Response Format for HTTP APIs* draft:

```json
{
  "status": "warn",
  "version": "2026.11.03-abc1234",
  "startedAt": "2026-11-03T10:00:00Z",
  "checks": {
    "database": [{ "status": "pass", "observedValue": 3, "observedUnit": "ms", "time": "2026-11-03T12:00:00Z" }],
    "ingest": [{ "status": "warn", "output": "1 of 6 sources is stale", "time": "2026-11-03T12:00:00Z" }],
    "disk": [{ "status": "pass", "observedValue": 42, "observedUnit": "% used", "time": "2026-11-03T12:00:00Z" }]
  }
}
```

- `status` is `pass`, `warn` or `fail`, and is the worst of the app's checks. Answer 200 even for `fail`: the workbench reads the body. It treats an unanswered request as a separate problem.
- Check names may use letters, digits, `_`, `.`, `:` and `-`, up to 64 characters. At most 50 checks.
- **You choose the checks.** Report what would tell you the app is in trouble: the database, background jobs and how recently they ran, queue sizes, free space in the data directory, the process's memory. The workbench shows and alerts on them, and never interprets their values.
- Keep it fast: it's called every minute, so use cached figures for anything slow.
- `output` is shown to the owner and to agents, so **never put secrets or personal data in it.**

## Logs: `GET {base}/logs?after=<cursor>&limit=<n>`

The app keeps its own recent log lines and the workbench collects them about every 30 seconds, so they're still readable after a crash and after the app restarts.

```json
{
  "lines": [
    {
      "cursor": "1790000000123",
      "time": "2026-11-03T12:00:00.123Z",
      "severityNumber": 17,
      "severityText": "ERROR",
      "body": "Couldn't reach the mail server",
      "attributes": { "job": "digest", "attempt": 3 }
    }
  ]
}
```

**Paging**

- Answer lines oldest first, starting straight after the line whose `cursor` is `after`. Without `after`, start from your oldest line.
- Answer at most `limit` lines, and never more than 500. Fewer is fine. Keep a response under 4 MB.
- Answer `"lines": []` when there's nothing new. The workbench carries on from the last cursor it received.
- **If you can't place `after`**, because it fell out of what you keep or isn't one of yours, add `"gap": true` and start from your oldest line. The owner is shown that lines are missing. Don't answer an error, or collection stops for good.

**Cursors** are opaque strings of up to 200 characters. They must only ever increase in your own order, and never be used for a different line, including after a restart or after losing your store. Starting from the current time in milliseconds and adding one per line does this. A counter that restarts from 1 doesn't.

**Fields**

| Field | Meaning |
|---|---|
| `cursor`, `time`, `body`, `severityNumber` | Required. `time` is RFC 3339. `body` is plain text; the workbench keeps its first 8 KB. |
| `severityNumber` | As in OpenTelemetry: 1–4 trace, 5–8 debug, 9–12 info, 13–16 warn, 17–20 error, 21–24 fatal. |
| `severityText` | Optional: your own level name. |
| `attributes` | Optional: up to 20 flat key/value pairs, searchable. Values are kept as text, up to 500 characters each. |

**Keeping lines**

- Keep at least 7 days or a few tens of MB, whichever is smaller, in a store that survives restarts: a capped SQLite table, or a JSON-lines file you trim.
- **Write each line before moving on, and flush on fatal errors,** so the lines just before a crash are there after the restart. Log something when the app starts.
- Keep writing to stdout as well, so the host keeps its own copy.
- **Scrub secrets and personal data before storing a line.** Lines are shown to the owner and to agents. The workbench removes secrets it recognises, but only the app knows what's personal.
- Collect only this app's own lines. On a machine shared with other apps, each one serves only its own.

## Queues: decisions for the owner

A queue lists things the app wants a person to decide, such as two events that may be duplicates, with the actions the app is willing to have run on each. The owner, or the Workspace agent for them, proposes decisions. **Nothing is sent until the owner applies them with a passkey.** The workbench then sends each action once, with an `Idempotency-Key`.

### `GET {base}/queues`

```json
{ "queues": [{ "id": "duplicates", "title": "Possible duplicates", "open": 42 }] }
```

At most 10 queues. `id` uses letters, digits, `_`, `.`, `:` and `-`, up to 64 characters. `open` is how many items are open.

### `GET {base}/queues/{id}?after=<next>&limit=<n>`

```json
{
  "items": [
    {
      "id": "pair-123",
      "title": "Kant lecture / Lecture on Kant",
      "summary": "Same venue, same day",
      "updatedAt": "2026-11-03T12:00:00Z",
      "fields": [{ "label": "Similarity", "value": "0.93" }],
      "sections": [
        { "title": "Event 1", "fields": [{ "label": "Title", "value": "Kant lecture" }, { "label": "Starts", "value": "2026-11-20T18:00:00Z", "kind": "time" }] },
        { "title": "Event 2", "fields": [{ "label": "Title", "value": "Lecture on Kant" }, { "label": "Link", "value": "https://example.com/e/2", "kind": "url" }] }
      ],
      "actions": [
        { "id": "merge", "label": "Merge", "reversible": false },
        { "id": "reject", "label": "Not duplicates", "reversible": false }
      ]
    }
  ],
  "next": "pair-123"
}
```

- **Open items only,** in the order a person should see them. At most `limit` items and never more than 100. When there are more, add `next`; the workbench asks again with `after` set to it. The workbench keeps up to 500 items per queue and counts the rest.
- **Each item carries what a decision needs.** `fields` give a one-line summary, at most 10. `sections` are shown side by side, at most 4 with 20 fields each, so a pair of possible duplicates shows both events. `kind` is `text` (the default), `url` or `time`. Values are text, up to 500 characters, and are shown to the owner and to agents. **Never put secrets in them,** and only the personal data a decision needs.
- **`actions` are the only things that can be sent for this item.** List only what the app is willing to have run, and `[]` if nothing. `leave` is reserved. Set `reversible: true` only if the app can really undo the action; otherwise the owner is told it can't be undone. Don't offer actions that rework everything at once, such as a full recheck.
- The workbench reads every queue about every 15 minutes, on Refresh, and after each batch.

### `POST {base}/queues/{id}/items/{item}/actions/{action}`

```http
Idempotency-Key: 6f1c…:0
Content-Type: application/json

{ "reason": "Same lecture, same day" }
```

```json
{ "result": "done" }
```

- `result` is `done` when this request made the change, `already_done` when the item already had this outcome, and `conflict` when it was decided otherwise, or can't be any more. Answer 200 with one of them. Answer 404 for an unknown item or action, and 401 as for any refused token.
- **Keep the answer to each `Idempotency-Key` for at least 7 days, and answer a repeated key with the same result without acting again.** The workbench sends a key again when an answer is lost, including after either side restarts. Store the key with the decision, in one transaction.
- Record `reason`, and `workbench` as who decided, wherever the app records who did what.

**A write's token names the request.** Besides the checks in [Authentication](#authentication-signed-requests), a POST's token has four more claims, and the app must check all of them:

| Claim | Must equal |
|---|---|
| `htm` | `"POST"` |
| `htu` | The request's path below the base URL, as sent, with no query string: `/queues/duplicates/items/pair-123/actions/merge` |
| `idk` | The request's `Idempotency-Key` header |
| `bdh` | base64url (no padding) of the SHA-256 of the request body's exact bytes |

Refuse anything else with 401 `unauthorized`, including a read token without these claims. **Read the body first, and check `bdh` against the bytes you received, before parsing them.** A token captured in transit then can't be used for any other action or body. Reads ignore these claims. The same claims sign [operation writes](#write-operations-post-baseoperationsid).

The body is exactly `{"reason":"…"}`, or `{}` without a reason. The owner's passkey signs the decision, reason included, so the reason is part of what the owner approved. Apps that implemented queues before `bdh` must add its check; until they do, the checker reports it.

## Operations: what the app's admins can do

Queues list open decisions with fixed actions. Operations are everything else the app's admins can do: typed input, an optional output, and, for each write, the owner's approval with a passkey. Reads run at once; **nothing is written until the owner applies it with a passkey.**

### `GET {base}/operations`: the catalogue

```json
{
  "sealKey": { "kty": "OKP", "crv": "X25519", "kid": "seal-2026-11", "x": "<32 bytes, base64url>" },
  "operations": [
    {
      "id": "settings.submitters",
      "title": "Who may submit events",
      "description": "Staff only, any account, or anyone.",
      "kind": "write", "group": "Settings", "reversible": true, "destructive": false,
      "input": {
        "type": "object", "required": ["submitters"],
        "properties": { "submitters": { "title": "Who may submit", "enum": ["staff", "members", "anyone"] } }
      }
    },
    {
      "id": "accounts.create",
      "title": "Create an account",
      "kind": "write", "group": "Accounts", "reversible": false, "destructive": false,
      "input": {
        "type": "object", "required": ["username", "password", "role"],
        "properties": {
          "username": { "type": "string", "maxLength": 40 },
          "password": { "type": "string", "x-secret": true, "minLength": 10 },
          "role": { "enum": ["member", "moderator", "admin"] }
        }
      }
    },
    {
      "id": "tokens.mint",
      "title": "Mint an API token for an account",
      "kind": "write", "group": "Accounts", "reversible": true, "destructive": false,
      "input": { "type": "object", "required": ["account"], "properties": { "account": { "type": "integer" }, "name": { "type": "string" } } },
      "secretOutputs": ["token"]
    },
    {
      "id": "events.search",
      "title": "Search events",
      "kind": "read", "group": "Events",
      "input": { "type": "object", "properties": { "q": { "type": "string" }, "page": { "type": "integer", "minimum": 1 } } }
    }
  ]
}
```

At most 200 operations, in the order the owner should see them, and under 512 KB. The workbench reads it about as often as queues, on Refresh, and after each batch.

| Field | Rule |
|---|---|
| `id` | `^[a-z0-9][a-z0-9_.:-]{0,63}$`, unique, and stable across releases. It needs no encoding in a path. |
| `title` | Required, up to 100 characters. |
| `description` | Optional, up to 500 characters. |
| `group` | Optional heading, up to 60 characters. |
| `kind` | `read` changes nothing. `write` changes something, and is sent only after the owner approves it with a passkey. |
| `reversible` | Writes, required. `true` only if the app can really undo it, as for queue actions. |
| `destructive` | Writes, required. `true` when it deletes, merges, ends sessions or reworks many records. The owner is warned before approving. |
| `external` | Writes only, optional, default `false`. `true` when it acts outside the app, such as sending an email or a payment. It always needs the owner's passkey. |
| `input` | Optional; absent means no input. See the schema subset below. |
| `secretOutputs` | Writes only, optional. Up to 20 names of top-level output properties whose values are secret strings. They come back sealed. |
| `sealKey` | A public X25519 JWK. Required when any operation has a secret input. `kid` is up to 64 letters, digits, `_`, `.`, `:` or `-`. |

Text is plain text and shown as such. The app may rotate `sealKey` at any time: a value sealed to an old key is answered `refused`, and the workbench reads the catalogue again.

#### The input schema subset

`input` is JSON Schema 2020-12, limited so that a form can always be drawn. **An operation whose schema leaves this subset is shown as unavailable, with the reason, rather than guessed at.** The rest of the catalogue is unaffected, and the checker reports it.

- **Root:** `type: "object"`, `properties` (at most 50), optional `required` (names from `properties`), optional `additionalProperties: false`. `$schema`, `title` and `description` are allowed and ignored.
- **Property names:** `^[A-Za-z_][A-Za-z0-9_]{0,63}$`. They're a read's query parameters and the `field` of an error.
- **Each property is exactly one of:**

| Kind | Keywords |
|---|---|
| string | `type: "string"`, `minLength`, `maxLength`, `pattern`, `format` (`date`, `date-time` or `uri`), `x-secret` |
| integer | `type: "integer"`, `minimum`, `maximum`, all within ±(2^53 − 1) |
| number | `type: "number"`, `minimum`, `maximum` |
| boolean | `type: "boolean"` |
| enum | `enum`: 1 to 100 distinct strings, or 1 to 100 distinct integers. An optional `type` must match. |
| array | `type: "array"`, `maxItems` (required, at most 100), `minItems`, and `items`: a string, integer or enum without `title`, `description`, `default` or `x-secret` |

Any property may also have `title` (up to 100 characters), `description` (up to 500) and a `default` that fits it. Lengths count characters. `pattern` is ECMA-262 and only guides the form; your own check is the authority, answered with `refused`. Keep patterns to what every engine shares: no lookaround and no backreferences.

`x-secret: true` is allowed only on a top-level string of a write, without `default`, `pattern` or `format`. It marks a [secret input](#secrets).

### Read operations: `GET {base}/operations/{id}?{input as query}`

```json
{ "output": { "events": [{ "id": 3, "title": "Kant lecture" }], "next": 2 } }
```

- **The query:** each property with a value is one parameter, form-encoded as `URLSearchParams` does. Integers and numbers are written as in JSON, booleans as `true` or `false`, and an array repeats its parameter once per element. A property without a value is left out. A read has no secrets.
- **Answer** `200 { "output": { … } }`, a JSON object under 1 MB. It's shown to the owner, and its first 64 KB to agents, so **include only the personal data the owner's work needs, and never secrets.** A listing pages with an `after` or `page` input and a `next` output.
- **404** for an unknown operation, **405** for a write called with GET, and **422** when the input doesn't fit the schema, including an unknown parameter: `{"error":{"code":"invalid_input","message":"…","fields":[{"field":"page","message":"…"}]}}`.
- Reads ignore the write claims. They need no approval, and the workbench limits them to 60 a minute per app.

### Write operations: `POST {base}/operations/{id}`

```http
Idempotency-Key: 6f1c…:0
Content-Type: application/json

{
  "input": { "username": "maria", "password": "<JWE sealed to sealKey>", "role": "moderator" },
  "reason": "New moderator for the forum",
  "seal": { "kty": "OKP", "crv": "X25519", "x": "<one-time public key from the owner's browser>" }
}
```

```json
{ "result": "done", "message": "Account maria created.", "output": { "id": 12 } }
```

- **Claims:** the token carries `htm`, `htu`, `idk` and `bdh` exactly as for [queue actions](#post-basequeuesiditemsitemactionsaction), with `htu` like `/operations/accounts.create`. Anything else is refused with 401 `unauthorized`.
- **Body:** `input` must fit the schema, and carries only properties with a value. `reason` is optional, trimmed, and at most 500 characters. `seal` is required when the operation has `secretOutputs`, and must be absent otherwise. At most 256 KB.

**Take a write in this order:**

1. A body over 256 KB → 413. The token, including `bdh` over the raw bytes → 401 if wrong.
2. An unknown operation → 404. A read called with POST → 405.
3. A body that isn't JSON, or a malformed `seal` → 400.
4. **A key you already know:** the same operation and `bdh` get the stored answer. Anything else gets `conflict`, and the stored answer stays as it was.
5. Check the input and open its secrets. Anything wrong → `refused`, stored under the key.
6. Act, and store the answer under the key.

Nothing is stored for the answers in steps 1 to 3, or for a 5xx, so the workbench may send them again with the same key. **Once the app has taken a view of the request it answers 200** with one of:

| `result` | Meaning |
|---|---|
| `done` | This request made the change. |
| `already_done` | Things were already as this request asks. |
| `conflict` | The thing changed or was decided otherwise since it was read, or this key was used for a different operation or body. |
| `refused` | Nothing changed: the input is invalid or the change isn't allowed now. `errors: [{ "field"?, "message" }]`, at most 50, says why; `field` names a top-level property. |
| `unknown` | An earlier attempt with this key was interrupted and you can't tell whether it applied. Nothing is done again; the owner checks and, if needed, retries with a new key. |

`message` is one sentence for the owner. `output` is an optional object under 1 MB, under the same personal-data rule as reads; the workbench keeps its first 64 KB.

**Once per key.** Keep each key's answer, with its operation and `bdh`, for at least 7 days, and answer a repeated key with it, without acting again.

- **Where you can**, store the key in the same transaction as the change, as for queue actions.
- **Where you can't**, because the change commits on its own or leaves the database, record the key as *started* before acting and the answer afterwards. A key found started but unanswered gets `unknown`. Acting twice is never acceptable; acting at most once is.
- **Work that leaves the database**, such as a job or an email, is recorded with the key and dispatched only after commit, at most once.

**Trail.** Record the operation, its input with each secret replaced by `[secret]`, the reason, and `workbench` as who acted, wherever the app records who did what. Never log secret inputs or outputs, sealed or not.

### Secrets

Secrets travel only between the owner's browser and the app. The workbench's storage, logs, backups and agents carry only ciphertext they can't open. Someone who controls the workbench's server is outside this guarantee: they could serve a page that seals to a key of their own.

**Format.** JWE compact serialisation (RFC 7516): `alg` `ECDH-ES`, `enc` `A256GCM`, key OKP/X25519 (RFC 8037), with no `apu`, `apv` or `zip`. **Refuse any other `alg` or `enc`, and never take them from the header for anything else.** This is what jose's `CompactEncrypt` produces, and what any JOSE library opens; with only a standard library it's about 25 lines, as in the reference code.

- **Secret inputs.** The owner types them when applying, and agents propose an operation with them left out. The browser seals each value, as UTF-8, to the catalogue's `sealKey`, naming its `kid` in the protected header. Open each with your private sealing key. **Answer `refused` to a value that isn't sealed, names another `kid`, or doesn't open: plaintext is never accepted.** Keep the private key outside your database and its backups, for example as a `0600` file in the data directory; rotate it by replacing the file.
- **Secret outputs.** Each `secretOutputs` value is a string. Sealed, it still counts towards the output's 1 MB. Seal it to the request's `seal`, with no `kid`, and store only the sealed answer, never the plaintext. A repeated key gets the same sealed answer. The browser keeps the private half of `seal`, unexportable, on the device that approved, and shows the value once there. A value under a secret's name that isn't sealed is discarded by the workbench, never kept.

**Test vector.** A throwaway X25519 key, made only for this:

```json
{ "kty": "OKP", "crv": "X25519",
  "x": "-aGTlHx0vyiJF67UkZQk2ZTDuDqeFqdq9y4BV-n9qWg",
  "d": "yMiVz0WkGb6PqnArWmmWwhWjpkcNHLvyhSwT6ZJW2XA" }
```

This JWE opens to the UTF-8 text `correct horse battery staple — ålö`:

```
eyJhbGciOiJFQ0RILUVTIiwiZW5jIjoiQTI1NkdDTSIsImtpZCI6InNlYWwtMSIsImVwayI6eyJ4IjoicC05M3pjV2QyZmlpSlFRR0hLLUYzVmJTTUpuQl9FdnFUTThyZjcteGRnYyIsImNydiI6IlgyNTUxOSIsImt0eSI6Ik9LUCJ9fQ..1jbZs_VY47bb9ZCK.08cOMTbvp1XB6WH6GK4BNhnGVBqpyjilxYVeVsvA8fnd6GuT6iQ.fxM2b-36ZpqGg4_iRCjfUw
```

### What the owner approves

One passkey approval covers a batch of writes to one app: queue actions, or up to 20 operations with at most 1 MB of bodies. The owner's browser builds each item's exact input and signs this statement; the passkey's challenge is its SHA-256:

```json
{
  "format": "workbench-approve/1",
  "approval": "<approval id>",
  "kind": "write",
  "connection": "<connection id>",
  "resource": "<resource id>",
  "address": "<base URL>",
  "items": [[0, "accounts.create", "<SHA-256 of the item's input in canonical JSON>"]],
  "sealKey": "<RFC 7638 thumbprint of sealKey, when a secret was sealed>",
  "expires": "<at most 10 minutes ahead>"
}
```

A write's input is its body, `{"input", "reason"?, "seal"?}`; a queue decision's is `{"queue", "item", "action", "reason"?}`, with the operation `decide`. Canonical JSON sorts every object's keys and has no spaces. The runner rebuilds the statement from what it's about to send and verifies the passkey before sending anything. It sends a write's body as that canonical JSON, so its token's `bdh` is the hash the owner signed, and a decision as `{"reason"}` to the item's action. Each goes with the key `{approval}:{index}`. Before the first send it reads your `sealKey` itself: if it changed since approval, it sends nothing and the owner types the secrets again. A batch can't feed one write's output into another's input. You never see the statement: what reaches you is the body and the token, as above. The owner can also sign access that lets some writes run with no passkey each time, for named work. Only a write you mark `"destructive": false`, not `"external": true`, with no secret inputs or outputs, can run that way, and the runner reads your catalogue itself before sending one. It reaches you exactly as an approved write does.

## Being a good citizen

- Only queue actions and operation writes change anything. Every other endpoint only reads.
- Serve them over HTTPS on a public address. The workbench refuses plain HTTP and private addresses in production.
- Requests come from the User-Agent `ai-workspace-operations/1`. If you run a bot filter or challenge in front of the app, let these paths through for it, or the workbench will report the challenge rather than your health.

## Checking your work

```sh
node check.mjs keygen dev-key.json          # prints a throwaway public key to trust in development
node check.mjs https://your-app/base --key dev-key.json
node check.mjs https://your-app/base --key dev-key.json --writes   # development only: also sends actions and writes
node check.mjs https://your-app/base --key dev-key.json --writes --write settings.greeting --input '{"greeting":"Hi"}'   # the write to check
```

The checker reports each problem in a sentence, including an app that accepts a token it should refuse. **It must report no problems.** Have at least two log lines stored when you run it, because it can't check paging without them, and says so in a `NOTE`. Trust the development key only in development, and never commit its private key. The workbench runs the same checker against production, and again every hour, but **never with `--writes`**: against production it only reads. `--writes` sends a real action to the first open item, and real writes to operations, so use it only against development data. It checks that a write with the wrong claims, including a `bdh` for another body, is refused, that a repeated key gets the same answer, and that the same key with a different body answers `conflict`. For operations it uses the first write that is reversible, non-destructive and not external with no secret inputs, unless you name one with `--write` and `--input`. It also seals secret inputs, checks that plaintext and an unknown `kid` are refused, and opens secret outputs. Without `--writes` it reads the catalogue, runs up to three reads with a minimal input, and checks the 404, 405 and 422 answers.

## Versions

`format` names the contract's version. The workbench supports the current and previous versions, so upgrades don't need to be simultaneous.
