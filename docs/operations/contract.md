# Operations contract `workbench-ops/1`

An app implements this so the workbench can monitor its production without anyone handling a credential. It's small on purpose: a few read-only JSON endpoints in the app's own language, checked by `check.mjs`.

This version covers **discovery**, **health** and **logs**. Later capabilities (queues) are additions and don't change these endpoints. Implement only what's listed here.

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

`build` identifies what's running, such as a commit or version. `capabilities` lists what the app offers: `health` always, and `logs` once `/logs` works. The workbench reads this list, so adding a capability needs no other change.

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

## Being a good citizen

- These endpoints only read. They must not change anything.
- Serve them over HTTPS on a public address. The workbench refuses plain HTTP and private addresses in production.
- Requests come from the User-Agent `ai-workspace-operations/1`. If you run a bot filter or challenge in front of the app, let these paths through for it, or the workbench will report the challenge rather than your health.

## Checking your work

```sh
node check.mjs keygen dev-key.json          # prints a throwaway public key to trust in development
node check.mjs https://your-app/base --key dev-key.json
```

The checker reports each problem in a sentence, including an app that accepts a token it should refuse. **It must report no problems.** Have at least two log lines stored when you run it, because it can't check paging without them, and says so in a `NOTE`. Trust the development key only in development, and never commit its private key. The workbench runs the same checker against production, and again every hour.

## Versions

`format` names the contract's version. The workbench supports the current and previous versions, so upgrades don't need to be simultaneous.
