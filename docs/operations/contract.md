# Operations contract `workbench-ops/1`

An app implements this so the workbench can monitor its production without anyone handling a credential. It's small on purpose: a few read-only JSON endpoints in the app's own language, checked by `check.mjs`.

This version covers **discovery** and **health**. Later capabilities (logs, queues) are additions and don't change these endpoints. Implement only what's listed here.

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
  "capabilities": ["health"]
}
```

`build` identifies what's running, such as a commit or version.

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

## Being a good citizen

- These endpoints only read. They must not change anything.
- Serve them over HTTPS on a public address. The workbench refuses plain HTTP and private addresses in production.
- Requests come from the User-Agent `ai-workspace-operations/1`. If you run a bot filter or challenge in front of the app, let these paths through for it, or the workbench will report the challenge rather than your health.

## Checking your work

```sh
node check.mjs keygen dev-key.json          # prints a throwaway public key to trust in development
node check.mjs https://your-app/base --key dev-key.json
```

The checker reports each problem in a sentence, including an app that accepts a token it should refuse. **It must report no problems.** Trust the development key only in development, and never commit its private key. The workbench runs the same checker against production, and again every hour.

## Versions

`format` names the contract's version. The workbench supports the current and previous versions, so upgrades don't need to be simultaneous.
