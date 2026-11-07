# Operations contract `workbench-ops/1`

An app implements this so the workbench can monitor its production without anyone handling a credential. It's small on purpose: a few read-only JSON endpoints in the app's own language, checked by `check.mjs`.

This version covers **discovery**, **health**, **logs** and **queues**. Each capability is optional except health, and adding one doesn't change the others. Implement only what you're asked to.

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

`build` identifies what's running, such as a commit or version. `capabilities` lists what the app offers: `health` always, `logs` once `/logs` works, and `queues` once `/queues` works. The workbench reads this list, so adding a capability needs no other change.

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

**A write's token names the request.** Besides the checks in [Authentication](#authentication-signed-requests), a POST's token has three more claims, and the app must check all of them:

| Claim | Must equal |
|---|---|
| `htm` | `"POST"` |
| `htu` | The request's path below the base URL, as sent: `/queues/duplicates/items/pair-123/actions/merge` |
| `idk` | The request's `Idempotency-Key` header |

Refuse anything else with 401 `unauthorized`, including a read token without these claims. A token captured in transit then can't be used for any other action. Reads ignore these claims.

## Being a good citizen

- Only queue actions change anything. Every other endpoint only reads.
- Serve them over HTTPS on a public address. The workbench refuses plain HTTP and private addresses in production.
- Requests come from the User-Agent `ai-workspace-operations/1`. If you run a bot filter or challenge in front of the app, let these paths through for it, or the workbench will report the challenge rather than your health.

## Checking your work

```sh
node check.mjs keygen dev-key.json          # prints a throwaway public key to trust in development
node check.mjs https://your-app/base --key dev-key.json
node check.mjs https://your-app/base --key dev-key.json --writes   # development only: also sends an action
```

The checker reports each problem in a sentence, including an app that accepts a token it should refuse. **It must report no problems.** Have at least two log lines stored when you run it, because it can't check paging without them, and says so in a `NOTE`. Trust the development key only in development, and never commit its private key. The workbench runs the same checker against production, and again every hour, but **never with `--writes`**: against production it only reads. `--writes` sends a real action to the first open item, so use it only against development data. It checks that a write with the wrong claims is refused and that a repeated key gets the same answer.

## Versions

`format` names the contract's version. The workbench supports the current and previous versions, so upgrades don't need to be simultaneous.
