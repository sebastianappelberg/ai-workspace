# Architecture

The browser polls an authenticated Hono API. SQLite stores typed JSON records with synchronous transactions, WAL and full synchronization. Documents have immutable revision records independent of repository Git history. Sources point to durable conversation messages, and revisions can link to commits. Binary/text artifacts live under the application data directory and are downloaded only after authentication.

Everyday and AI Workspace are seeded idempotently. Projects hold direction, resource links, repositories and monitoring registrations. Work items select their repository, document IDs, dependencies, approved scope and optional next milestone. Context assembly rejects cross-project document and repository selection. Agents can propose work from incident evidence; implementation remains subject to plan and production approval.

## Run lifecycle

Enqueueing records the role, harness, explicit model, effort and handover. Claiming runs is a SQLite transaction that enforces configured capacity, dependency ordering and repository serialization. Running attempts have renewable random leases. Expired leases pause rather than automatically spawning replacements. Paused executions retain their repository lock. Resumption keeps the run ID and reconciles its named container and durable result before invoking a harness.

The trusted worker lives outside the application process and sends lease-authenticated heartbeats/results. Per-item storage contains a clone, separate harness homes, and per-run context, event log and result files. A successful saved result is replayed without executing again. Review decisions must be structured JSON; missing or malformed verdicts cannot pass. Reviews must use a different harness from the actual author run, even if role settings changed in the meantime. Repairs are bounded by the configured review limit.

Implementations are checkpointed as commits. Verification and independent review record the exact resulting commit. Owner acceptance requires both to match. Delivery uses a clean temporary Git repository, an isolated system container and a repository-scoped token; agent-controlled Git configuration does not receive the token. It pushes a deterministic branch without force and reconciles an existing PR before creating one. Nothing merges or disables protections. Before implementing a dependent milestone in the same repository, the worker requires each delivered prerequisite commit to be present on the default branch; an unmerged prerequisite pauses progress until the owner merges its protected PR and resumes. An upstream change detected before delivery invalidates the old review and acceptance.

GitHub can change concurrently after the final upstream check; PR branch protections and required checks remain the final merge gate. The application does not claim an atomic transaction spanning SQLite and GitHub. A transport interruption is reconciled by branch and PR identity. Closed PRs are surfaced as the existing delivery rather than silently creating another one.

## Isolation

Agent containers run as an unprivileged UID, with a read-only image filesystem, dropped Linux capabilities, no privilege escalation, PID/CPU/memory limits, a temporary filesystem and bridge-network internet access. They mount one checkout, a role-specific persistent harness home, and a read-only context directory. Review and planning mounts make the repository read-only. Native subagents are limited to two threads and one delegation level in Codex configuration; Claude has a turn cap and its Agent/Task delegation tools are disabled. All processes still share container resource limits.

The model invocation receives subscription credentials but not GitHub delivery, worker, OAuth, Hetzner or Cloudflare administration credentials. There is no API-backed model client or paid fallback. Subscription login state is sensitive and cannot be hidden from its own harness; only selected, reviewed repositories should be used with those credentials. Docker is the execution boundary, not a VM security boundary.

The application owner signs in with GitHub OAuth state, PKCE and a login allowlist. GitHub's access token is discarded after identity verification; sessions are random, hashed in storage, expiring, HttpOnly and host-only. Mutations validate Origin and JSON content type. Production cannot enable local development authentication.

Artifact previews exchange an expiring single-use ticket for a cookie scoped to one artifact on a separate hostname. The main host denies preview routes; the preview host denies workspace routes. HTML previews are static, sandboxed, and cannot execute scripts or make network requests. Downloads are attachment responses. An interactive service-preview proxy is not included in this iteration; change artifacts and static HTML previews are supported.

## Monitoring and downtime

HTTP checks run every five minutes and require two failures before opening an incident. Connection-time DNS validation blocks cloud metadata destinations and redirects are not followed. Process tokens are monitor-specific hashes. Job reports have idempotent run/event IDs; late and duplicate evidence stays reviewable without clearing newer incidents. Cron parsing uses an IANA timezone, grace period and maximum runtime. There is one ongoing incident until recovery, with unknown/missing/stale/failing states kept distinct.

The app records its last monitoring tick and explicit shutdown gaps. Startup closes deliberate gaps and records unexpected downtime. There are no invented successful observations during absence. Existing schedulers remain external; the reporting wrapper preserves their command exit status and continues if reporting is unavailable.

## Operational limits

This is a single-owner, single-server implementation. Capacity defaults to one slot; at most four are configurable and each container has a fixed resource ceiling. The state API currently returns complete history, so archive/pruning and paginated history should be introduced before prolonged high-volume use. The boot disk is the persistence boundary. Stopped-state backups include SQLite journals, artifacts, credentials, repository sources, execution state and matching release code. Snapshot and tar restoration must not run alongside the original active worker.

Native interfaces were checked against the installed CLI help and [Codex non-interactive documentation](https://developers.openai.com/codex/noninteractive), [Claude programmatic execution documentation](https://code.claude.com/docs/en/headless), [GitHub OAuth documentation](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), [Node SQLite](https://nodejs.org/api/sqlite.html), and [Hono on Node](https://hono.dev/docs/getting-started/nodejs). CLI versions are pinned in the agent Dockerfile; changes require adapter verification.
