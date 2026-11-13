# Architecture

TypeScript throughout: a React/Vite UI, a Hono/Node application, a trusted worker, and SQLite, on one private Docker host. Sessions are the user-facing unit; the domain does not depend on provider conversation storage or fixed planning/implementation roles.

## Processes and trust

| Process     | Owns                                                                                                                           | Never has                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Application | SQLite, owner authentication, every permission check, the domain and its state machines, previews                              | Docker, provider credentials                                                              |
| Worker      | Docker, checkouts and trusted Git, provider credentials, GitHub pushes                                                         | Authority: it acts only on work it claimed, or calls the application has checked          |
| Runner      | Platform credentials and signing keys, every external call operations make                                                     | Docker, agent or repository code, a database, a listening port                            |
| Containers  | A session's runtime, backing services and agent runs (agents get their provider's credentials and an expiring tool capability) | Application, worker or delivery credentials, the host Docker socket, other sessions' data |

The two trusted processes talk only through the contract in [`server/protocol.ts`](../server/protocol.ts). Each call has one zod input schema, which the receiver parses, and one result type, which both sides compile against.

- **Worker → application** (`appCalls`, under `/api/worker`, bearer `WORKER_TOKEN`): claim work, renew leases, report progress and results, read what a call needs.
- **Application → worker** (`workerCalls`, `POST /rpc`): short environment calls for the owner (files, editor reads and writes, diff, logs, checkpoints, restore, commands, interrupt, sleep, configure, manual start). Each call carries the session's current records; the application has already checked who may make it, and the worker does not ask again.
- **Agent → worker** (`toolSchema`, `POST /tools`, bearer capability): the session tools of one running turn ([session tools](agent-interface.md)).

## State

The application's SQLite database is the only source of truth for work. Records are JSON documents in one `records` table (`server/store.ts`), with indexed project, session, owner and status queries. State transitions and their durable events commit in one transaction; listeners are notified only after commit. Events are change notifications, not copies of records: each names its type, project, session and a few identifying fields (`server/store.ts` `eventFields`), and readers load the records themselves. They are kept 14 days. SQLite reuses the space they free; when a quarter of the file and at least 50 MB is free, the application vacuums the database, at most weekly and never while an agent turn runs, because vacuuming rewrites the file and pauses the application while it does. Server-sent events carry a monotonically increasing cursor that never goes back, even once retention removed every event; a reader resumes from `Last-Event-ID`, and one without a position starts from now. The UI reloads only what an event concerns, and follows a running turn of the open session through `/api/sessions/:id/live`, which returns its progress and the part of its reply the reader lacks. Creating sessions and sending messages use durable request keys, so a retried request never duplicates a turn. Lease tokens never enter events or owner views.

- **Project**: repositories, instructions, versioned documents, the environment definition and who settled it, owner-only settings.
- **Session**: conversation, selected context, permissions, model, and the writer (`agent`, `owner`, `handoff`, `delivery`, or none).
- **Environment**: checkout and branch, base revision and revision, the runtime definition, preview state, and the latest owner operation.
- **Execution**: one turn, review, repair or main integration. It records the claim, the lease and the turn's saved progress (`turn`).
- **Operation**: one long environment operation the owner requested.
- **Repository creation**: project-scoped GitHub provisioning, its saved steps and remote identity; it needs no session or runtime.
- **Delivery**: a requested draft PR or main merge, its review, repairs and publication.
- **Artifact** and **Checkpoint**: results and immutable code revisions. Artifacts have stable identities and immutable content versions; titles can change, and updates explicitly name the identity and expected latest version. Trusted evidence producers use explicit streams.

Forward-only migrations (`server/migrations.ts`) keep an installation's data across updates. The worker keeps only what it can rebuild: logs, the context directory it mounts for an agent, and Docker resources.

## Work the worker claims

Turns, environment/repository-read operations, repository creation and publication are claimed work. All of them share one lease mechanism (`server/leases.ts`):

- A claim grants a random token and an expiry 90 seconds ahead.
- The worker renews the lease while it works, and presents the token with every write.
- A write without a valid token is refused with 409, so a stopped or replaced worker can neither keep work forever nor change it after someone else took over.
- One recovery sweep (`Domain.recover`) runs at every claim, at worker status reports and every five seconds in the application. It handles each kind of work whose lease expired.

| Work                  | Claimed by                                       | Lease expiry                                                                                                                       |
| --------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Turn (execution)      | `claim`, within capacity, fairly across projects | Pauses for the owner to resume. If its model run had already finished, it requeues once by itself and continues without the model. |
| Environment operation | `claim`, ahead of turns                          | Fails, and is reported on the environment (a proof as "interrupted"); the owner retries.                                           |
| Repository creation   | `claim`, ahead of turns                          | Fails with saved progress on the project; the owner retries or explicitly attaches an uncertain remote.                            |
| Delivery publication  | `deliveries/:id/claim`                           | Blocks the delivery, which asks the owner to check GitHub before retrying.                                                         |

The worker runs claimed turns and operations concurrently. Maintenance (sleeping idle environments, storage, quotas) and deliveries (publishing, following pull requests and CI after a main merge) each run in their own loop, so a slow Docker call or push never delays the next claim. A draining worker, used by the local launcher's code reload, claims nothing new and exits once no turn or operation runs.

### Turns

[`server/turn.ts`](../server/turn.ts) runs a claimed execution in steps:

1. Prepare the session: a checkout only for turns that only read, the runtime for the others. For a main integration, fetch and merge GitHub's main.
2. Checkpoint, then run the native harness ([`server/turn-harness.ts`](../server/turn-harness.ts)). This is the only place the model runs.
3. Checkpoint the agent's work under the commit subject it chose, and record its running summary.
4. Check the environment, preview and test command. A failure resumes the agent's own conversation to fix it, at most twice.
5. Report the outcome.

Each step saves what it did in the execution's turn state before the next step starts, through a lease-fenced call:

- the native conversation, as soon as the harness reports it, and whether it was abandoned
- the finished model result
- the messages and artifacts the agent was given
- the fix rounds used
- the agent's commit subject and summary
- the environment definitions it tried
- the final result

A retry, Resume or automatic resume continues from that state:

- a finished model run is never repeated
- fix rounds are not reset
- nothing the agent told the workbench is lost

A review or integration result is reused only for the exact revision it judged. The next turn continues the session's most recently active conversation on the same provider, chosen from these records. Reviews always start fresh.

A worker shutdown stops running agents. A turn whose model had finished is left to resume by itself when its lease expires; any other turn is reported paused. An owner's interrupt always pauses.

### Environment operations

Preparing an environment, proving a definition the owner saves, rebuilding a preview, resetting session data and saving it as project data can take minutes. The application records the request and answers 202 at once ([`server/operations.ts`](../server/operations.ts)). The environment reports the operation's progress and outcome, and the UI follows its events.

- **One at a time:** a session has at most one open operation, and takes no turn, manual change or terminal while it runs.
- **Writers:**
  - Preparing and proving wait for no agent or delivery writer.
  - Rebuilding needs no writer or the owner.
  - Resetting needs none.
  - Saving data runs beside a turn.
- **Proofs:** a proof replaces the project's definition only if:
  - it passed;
  - it proved the session's current definition, in an unchanged checkout;
  - nobody saved a newer default meanwhile.

  A failing proof starts a Build turn whose agent fixes it.

Short owner actions remain direct calls: manual control, editor saves, commands, checkpoints and restore. Under manual control, starting the runtime and rebuilding after a manual change are also direct calls, because the owner already holds the writer.

### Repository creation

Creating a project can also request a new repository under the connected personal GitHub account. The shared owner action validates and saves the complete project form and an idempotent provisioning request in one transaction, then returns 202. The trusted worker runs the request under a lease ([`server/repository-provisioning.ts`](../server/repository-provisioning.ts)); the owner sees progress in project setup. No development session starts until provisioning finishes.

Before creating the remote, the worker saves its intent. It saves the returned repository identity before preparing the initialized README's `main` branch. A retry resumes these steps and rejects a remote whose identity changed. A lost creation response requires the owner's explicit attachment of the named repository; an unrelated same-name repository is never silently adopted. Choosing another repository cancels failed provisioning and preserves any GitHub remote already created. Repository creation is an explicit owner UI action; existing Workspace tools do not gain this external side effect.

### Deliveries

[`server/delivery-machine.ts`](../server/delivery-machine.ts) holds the delivery state machine as pure functions. The domain applies them in the same transaction that records a step's outcome:

| After                                    | The delivery                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A step that failed or paused             | retries once by itself if it failed; otherwise blocks (keeping merge conflicts, so a Build reply continues)                            |
| Clean main integration                   | repairs findings a retry kept open; else is ready if a passing review of identical code can be reused, otherwise queues a fresh review |
| Integration with conflicts or a question | waits for the owner's Build reply                                                                                                      |
| A passing review                         | is ready for exactly the reviewed revision                                                                                             |
| Blocking findings                        | queues one repair, then a fresh review; findings after that repair retry once by itself, then block                                    |
| A missing or contradictory verdict       | retries once by itself, repairing nothing; otherwise blocks                                                                            |
| A finished repair                        | clears the findings it repaired and queues a fresh review                                                                              |
| The owner's retry                        | integrates main (main merge), then repairs any findings left open before reviewing                                                     |

A retry (**Retry merge**, **Review and retry PR**, the merge key on a stopped merge, or the Workspace's `retry_review`) keeps the findings a failed review left open. A main merge integrates main first, as without findings; a draft PR has no integration. Then a repair with the same instructions as the automatic one, told to check first that each finding still applies, runs before any review, even when integration changed the code or stopped for conflicts and a Build reply finished it. That repair spends no automatic repair, so the review after it can still have one repair and a verification. A repair that fails or is interrupted keeps the findings for the next retry. Without open findings, a retry integrates and reuses or runs a review as before.

A delivery retries once by itself when a step stops it for something another attempt can fix: findings left after the repair, a missing or contradictory verdict, or a failed step. The retry is the owner's, queued as a system message in the transaction that recorded the outcome, except that open findings use up its repair, so a review that still fails stops; a merge whose review keeps failing therefore takes at most seven steps. It never follows a pause, a question, conflicts, the owner's stop or read-only lock, or work the owner queued. A delivery with a published pull request never retries by itself, since a retry would review and publish again without the repair its GitHub feedback asked for. Publication failures, invalidated reviews and pull request changes block as before. Retrying by hand runs a full round and never earns another automatic retry.

Review-and-fix cycles without a delivery follow the same rules: one repair, then an independent verification.

Publication needs the lease, the reviewed revision and an unchanged checkout:

- **Draft PR:** pushes that revision from a sanitized trusted bare copy and opens or reuses a draft PR. The owner merges.
- **Main merge:** lands as one commit, with the reviewed files on top of the integrated main. Its subject is the session agent's latest commit subject and its body is the running summary. The commit is deterministic and recorded on the delivery before the push, so a retry after a lost response recognizes it. The push is a normal fast-forward that never overwrites main. If main moved, the delivery returns to integration. Afterwards the session continues from that commit, and its earlier history stays reachable under `refs/workbench/delivered/<delivery>`.
- **After a merge:** the session archives, unless its latest summary declared `remaining` work or an owner message is already queued. Either way the owner gets a push linking to the session. Archiving puts the environment to sleep and releases what setup can rebuild; sending from an archived session restores it, and only the owner's message box does this, so a Workspace agent restores first. A session that continues starts a [new conversation](agent-interface.md#fresh-starts). A direct main merge moves the session's base to the merged commit; a merged pull request leaves it on its old base.

GitHub checks and the owner's change requests feed bounded repair turns. External PR head changes block the delivery.

### CI on delivered work

GitHub calls about CI happen only on the worker, with the connected GitHub token; session containers never hold a GitHub credential. [`server/ci.ts`](../server/ci.ts) reads GitHub Actions for a repository and commit: every workflow run on that SHA, up to three pages of 100, which all decide the outcome, while a report lists at most 10, failed and unfinished first. For each failed job (at most 5), including jobs that already failed in a workflow still running, it reads the workflow, job and failed step names, the run URL, the job's check-run annotations (where `::error::` lines end up) and the last 200 lines of its log. The logs endpoint redirects to a signed URL, which is fetched without the Authorization header, and only HTTPS redirects are followed. Log tails lose timestamps and terminal colors, common secret formats are redacted, and the failures are kept within about 20 KB by shortening the longest logs first.

- **Draft PR:** when a check fails, the feedback that starts the repair holds each failing check's own output plus these Actions details, since an Actions check's own output is usually empty. If Actions can't be read, the checks' output is still sent. The worker reuses what it read for the same failing head for 10 minutes, so a busy session doesn't make it reread logs on every pass.
- **Main merge:** once the merge is pushed, the delivery stores `ci` as `pending` for the pushed commit and is flagged `ciWatching`. The worker reads its workflow runs about once a minute, starting 30 seconds after the push, until every run has finished (`passed` or `failed`, with the failures). Jobs that fail meanwhile are shown while it is still pending and kept as read rather than fetched again. It is only `passed` when every run on the commit was read; if GitHub reports more runs than are read and none read failed, it settles as `incomplete`. It stops early as `none` when no run appeared within 3 minutes, and as `timed_out` after 30 minutes, keeping any failures already found. A failed reading is recorded in `ci.error` and following continues; it never changes the merged delivery. Readings go through `deliveries/:id/ci`, which only accepts the commit and watch the delivery follows.
- A CI result never starts a turn or reverts anything. The session bar shows it, a failure sends one push, the session's next turn gets it as `context.ci` (marked `untrustedCiOutput`), and the Workspace's `session` and `session_diagnostics` reads include it.

## Sessions, writers and checkpoints

One writer at a time: the agent, the owner (manual control), or a trusted publication. Taking manual control first records the interrupted execution and pauses queued work. It then waits for the worker to stop the agent before granting the owner the writer. Releasing control continues the interrupted turn and queued follow-ups.

Checkpoints bracket agent turns and manual editing. Commits are created only for changed trees. Editor saves compare content hashes and reject stale versions. The terminal is a Python PTY inside the runtime container behind authenticated WebSocket gateways; disconnecting keeps the shell, and releasing control closes it. Restoring a checkpoint never resets data volumes; resetting development data is a separate owner action.

## Isolation

Each session has its own checkout, external trusted Git directory (mounted read-only at `/repo/.git`), runtime home, agent homes, logs, network and named service volumes. New sessions clone a trusted per-remote mirror, which is never mounted. Cloning and pushing use a trusted process whose Git credential helper needs no temporary executable.

- **Runtime containers:**
  - unprivileged, with a read-only root, dropped capabilities and resource limits;
  - `/tmp` is an executable 512 MB tmpfs, because toolchains build there.
- **Credential-only containers:** subscription login and probes keep a noexec `/tmp`.
- **Caches:** each project has npm, Playwright, Go and pip caches, plus the `caches` its definition declares.
- **Container engine:** a project may declare a session-private one only after the owner allows it. It is a privileged `docker:dind` container in the runtime's network namespace; the host socket never enters any container.
- **Project data:** saving a session's data copies its volumes into an immutable project volume set that new sessions start from.

## Push notifications

The workspace is an installable web app (`manifest.webmanifest`, `public/sw.js`), so a phone can add it to its home screen and receive Web Push. The rule for which session changes notify the owner lives in `shared/notifications.ts`, and browser tabs and push both follow it: a busy session that stops where the owner is needed (finished, a question, a review, a failure, paused). While a delivery runs or has just stopped, its outcome speaks for the turn, so each outcome alerts once: nothing while it continues or retries, then a failed review, merge or draft PR, a ready draft PR, or a merge. A question or pause still reports as itself, and a delivery the owner's own change stopped does not alert. The session list carries each open delivery's state for this and for the attention list, because a delivery that blocks while publishing leaves the session's own status unchanged.

- **Queueing:** a store observer (`Store.observe`) sees each session's state before and after every committed transaction. When the rule matches and the owner has a device, it writes a `pushes` notice in that same transaction, so a crash neither loses nor duplicates one. A step whose transaction already queued the next step is not a stop.
- **Sending:** the application encrypts each notice for each device (RFC 8291) and signs it with the installation's VAPID key (RFC 8292) in [`server/push.ts`](../server/push.ts). It posts only to known browser push services and retries failures for a day. A device the push service reports gone is forgotten. The key lives in `push.json` in the data directory, never in the database.
- **Presence:** a device with push reports which session its focused window shows (`PUT /api/push/subscriptions/:id/presence`), renewing it every 30 seconds and clearing it when the window loses focus, hides or closes. Each tab reports for itself, so a tab that loses focus late cannot clear the report of the tab that gained it. Sending skips a device that showed the notice's session within the last 45 seconds, so the phone the owner is reading stays quiet while their other devices still get the push. The reports live only in memory.
- **Showing:** the service worker shows every push, as browsers require (Safari drops subscriptions whose pushes show nothing), and closes it at once when a focused window already shows that session. Tapping it opens the session (`/?session=<id>`). It has no fetch handler and caches nothing.

## Workspace

Each owner has one built-in Workspace project (`scope: "workspace"`). Its sessions have no repository or preview. The agent reads across that owner's projects through scoped tools; code edits still happen in project sessions under their own writers.

- **Code reads:** `repo_prepare` queues a token-fenced `repository-read` operation to fetch the existing trusted mirror and resolve a configured repository/ref. Its SQLite result identifies a pinned immutable commit. `repo_status` returns the read ID; tree/read/search/diff calls recheck ownership and current repository/connection bindings. This operation can run beside a Workspace turn and never changes environment readiness or another session's writer.
- **Live session code:** selecting a session without a revision reads its current working files, including untracked files. Ignored files can be requested too. The descriptor-relative no-follow file helper enforces the existing checkout boundary. Reads never stage, checkpoint, restore or execute source. Host-side diffs ignore dirty submodule contents so nested writable Git configuration cannot run clean filters; gitlink revision changes remain visible. Live results report HEAD, observation time and file versions; they do not claim dirty bytes belong to a commit. Explicit recorded revisions read immutable session history.
- **Bounded output:** directory/file/search/diff pages carry continuation and incomplete metadata. Read activity records source identity and counts without copying file bodies or credentials. Common outbound redaction applies; there is no repository allowlist or secret-file blacklist.
- **Coordination:** owner-requested Build turns can start/steer sessions through the shared owner action layer, with writer checks, per-turn limits and inverse audit records. Automatic report-back turns only read and propose. Explicit owner delivery requests follow the usual delivery flow.
- **Configuration approval:** project creation, names, definitions, instructions, documents, repositories, global settings and lifting a session's read-only lock become versioned action proposals. Workspace-delegated project turns may prepare their own environments, but promoting a definition to the project default also requires owner Apply. Direct owner project turns keep their normal tuning behavior.
- **Owner Apply:** action artifacts use `application/vnd.workbench.action+json` with `workbench-action/2`. The application compiles their strict schemas at publication and stores approval metadata privately in SQLite. One owner-authenticated Apply transaction checks the exact latest version, canonical before-values and unconsumed stable identity, then applies the shared action or enqueues long data work, records the inverse and consumes approval. Repeated requests cannot execute twice. Changed targets require a new proposal. The owner-authenticated approval view shows exact current and proposed values, including scripts and credentials; public artifacts and agent reads remain masked.
- **Undo:** pending proposals change nothing. Applied reversible actions have the checked owner Undo, including historical actions; execution and destructive data operations do not become reversible. Artifact updates cannot reactivate a consumed approval.

Repository content, logs and other sessions' output remain untrusted data. No source checkout, GitHub credential or host Docker socket is mounted into Workspace. Shared schemas are in `server/protocol.ts`, application policy in `server/workspace.ts`, and trusted source inspection in `server/repository-reader.ts` and `server/files.ts`.

## Project operations

A project's **Operations** tab watches its production, independently of sessions and development environments. A connection is one monitored resource; a project has as many as it needs. `shared/operations.ts` holds what the UI, the application and the runner share, including the debounce and the rules for what the owner may believe about a check.

- **The operations runner** (`server/runner.ts`, `server/runner-core.ts`) holds the credentials and makes every external call. It polls the application for work over HTTP (`/api/runner/*`, with its own token, schema in `server/runner-protocol.ts`) under the same leases as other claimed work, renewing them through a long check, and reports back. Changing a connection's address invalidates work already out, and a contract app must pass the checker again. It has no database, opens no port and runs no agent or repository code. A test fails if its source graph reaches `store.ts`, `domain.ts`, `runtime.ts`, `worker.ts` or `protocol.ts`, so it can move to its own server by changing only its URL and token. Neither the worker's drains nor Docker affect it, and it stops only for the moment the application restarts.
- **Its vault** is one directory, mode 0700, under its own user. **On one host this isn't a hard boundary:** a session with a container engine runs privileged and in effect has host-level access, so it could reach the vault. The owner accepted this for now. Ordinary agents can't, and never receive a credential or anything secret from a read.
- **Egress** (`server/runner-egress.ts`): HTTPS only; loopback, private, link-local, CGNAT and metadata addresses refused, checked again when connecting so DNS rebinding can't get through; off-origin redirects refused; timeouts and size caps; no cookies. Only named fields of a response go further.
- **Connections** live in the main store (`server/project-operations.ts`); **samples and hourly rollups** live in `operations.sqlite` beside it (`server/operations-data.ts`), because they churn and are expendable: 7 days of samples, 400 days of rollups, and losing the file loses only history.
- **Logs** (`server/operations-logs.ts`) are production lines the runner pulls from an app's `/logs` about every 30 seconds, one page per claim, and sooner while the app has more. They live in `operations-logs.sqlite`: 14 days from arrival, a 1 GB cap with the oldest removed first, searched through FTS5, and left out of backups because apps send what they still hold again. A page and the cursor after it commit together, so a restart on either side neither skips nor repeats lines. Reads are bounded and deletions run in small batches, because this all runs on the application's event loop. A failed pull says logs are unavailable and counts toward the project's dot; only health alerts, so an outage sends one push. Development logs stay in sessions and never reach this store: the only source is a connection's production address, which the egress guard keeps off private networks.
- **States:** a check changes state after two results in a row, except a first success. It's `stale` after three missed intervals and `blocked` while its connection is. A failing app is checked less often, up to every 15 minutes; a site check keeps its schedule so outages are timed accurately. The owner sees a banner when the runner has been silent for two minutes, so a workbench problem never looks like a site problem. A push goes out for a check going down or recovering, and for a refused signature or a wrong clock. Logs have their own signal on the Overview, and don't alert.

- **Queues** (`server/operations-queues.ts`) are decisions an app asks for, such as possible duplicates, with the actions it allows on each. The runner reads every queue about every 15 minutes, on Refresh and after a batch, and a snapshot replaces what's open. Only named fields go further, and values under credential names are withheld. Items live in `operations.sqlite` beside the samples, in a table of its own, so code from before queues still opens the file.
- **Operations** (`server/operations-catalogues.ts`, `server/operations-reads.ts`) are what an app's admins can do, with typed input. The runner reads the catalogue about every 15 minutes, on Refresh and after a batch, and normalises it with `check.mjs` (`readCatalogue`) into fields a form can always draw; an operation outside the schema subset is kept, marked unavailable with the reason. Catalogues live in `operations.sqlite`, too large for the connection record that claims read every few seconds. **Reads** need no approval: the application checks the input against the catalogue, queues the read for the runner, and keeps its output a day, beside the catalogue; agents get its first 64 KB, marked untrusted. Reads are limited to 60 a minute per connection and each is an activity entry. **Writes** are proposed like queue decisions, with secret fields left empty, and sent only once the owner applies them with a passkey.
- **Batches** (`server/operations-batches.ts`) are decisions on one queue's items, or up to 20 writes to one app's operations, proposed by the owner or by Workspace with a reason for each. Each queue action must be one the item offers in the latest snapshot, or `leave`; each operation must be a write in the latest catalogue, its input checked against it. A proposal sends nothing and expires after 7 days. **Applying** it happens in the owner's browser (`web/OperationsBatch.tsx`): it seals any secret the owner types to the app's `sealKey` (`web/seal.ts`, WebCrypto only), makes a one-time output key for each write with secret outputs, keeps its unexportable private half in IndexedDB (`web/output-keys.ts`), and builds each request's exact body. The passkey signs a statement listing each request's path and the hash of its body, the address, the sealing key's thumbprint when a secret was sealed, and an expiry within 10 minutes (`applyStatement` in `shared/operations.ts`, `workbench-apply/2`). The application checks the bodies are what was proposed, with only secrets and output keys added, keeps them apart from every view, and records the signature. The runner claims the batch, **rebuilds the statement from the bytes it's about to send and checks the signature itself**, reads the app's sealing key again before sending a sealed secret, then sends each body exactly with the key `{batchId}:{index}` and a token whose `bdh` is the signed hash. Secret outputs come back sealed to the approving device, are kept apart from the batch for at most 7 days, and are deleted once that device shows them; a value under a secret's name that isn't sealed is discarded. Bodies are deleted when the batch finishes. A lost answer or a runner restart sends the same key again, and the contract makes that safe. Each result is reported as it happens, so a restart resumes where the batch stopped, with no second prompt. The runner journals each batch it starts and finishes, bound to the hash of the approved statement. A finished batch can't run again even if the application's records are reset. If only its final report was lost, recovery reports it again and sends nothing. A finished batch sends one push, adds an activity entry, refreshes its queue, and reports back to the Workspace session that proposed it.
- **Hosting platforms** (`server/runner-platforms.ts` in the runner, `server/operations-platforms.ts` in the application): the owner connects an account once, in Settings → Accounts, and every project can use it. The browser seals the token to the runner's **intake key** (ECDH P-256, HKDF, AES-GCM, `shared/seal.ts`), bound to that one request and platform. The runner reports the key's public half with each claim, so the application only ever holds ciphertext, and deletes it once the runner has answered. The runner keeps tokens in its vault, one installation-wide list, as with passkeys. An account's token changes run one at a time, in order, in both the application and the runner: a disconnect waits for a replacement still being checked, a newer token is never overwritten by an older one, and a removed account's token can't be stored again. A runner that has lost a token asks for it again: the account and its resources show **needs sign-in**, checked hourly. It lists what a token can see, with named fields only, hourly and on Refresh. The **application** then matches each resource to a project: first by the repository it builds from, then by a domain the owner already checks. A clear match connects by itself, read-only, with site checks on its domains. Anything else waits in Accounts with the reason, and removing a discovered connection keeps it removed until it's linked again. The first platform is Cloudflare, with Pages projects and Workers, using a **user** token, because Workers Builds refuses account-owned tokens. Build settings, environment variables, build tokens and personal data are never read into a report. Each resource's deployments and domain statuses are collected every 5 minutes, and every minute while a build is on its way. They live in `operations.sqlite`: the last 100 per resource, plus whichever is live in production and the latest production outcome, however old they are, and the last 20 build logs. Production health comes from this stored history, so a failure a later collection can't see (builds access removed, or older than the pages it reads) stands until a newer production deployment settles. Production and preview are read separately (a Worker's build list, which can't be filtered by branch, is paged back to its newest finished production build), so a run of previews never hides the latest production outcome. A build log is read page by page (up to 50) and keeps its last 2,000 lines; one with more pages than that is marked incomplete and fetched again when next opened. A failed production build, or a domain in error, is a `degraded` check. It counts toward the project's dot and pushes once, including the first time it's seen. A preview failure is listed and nothing more. A token the platform refuses blocks every resource it watched, with one push for the account. The Overview's **Production** card lists the project's domains, what serves each, Cloudflare's status, reachability and TLS, plus the commit live now. A production commit that a main merge pushed links to its delivery. Each platform is one module behind the same interface in the runner, so another platform adds a module, not a new path.
- **Passkeys** (`server/runner-passkeys.ts`) are kept by the runner, as public keys only, in its vault: one list for the installation. Nothing the application sends, including the owner it names, chooses which list a signature is checked against. Every signature is checked against `RUNNER_APP_ORIGIN` from the runner's own configuration: the exact workbench host, never a preview's sibling hostname. User verification is required, and no library is used. Registration takes the public key the browser extracts, so there's no CBOR to parse. The first passkey is accepted on its own. Adding or removing one after that needs a signature from one already enrolled, so taking over the application isn't enough to add a passkey of one's own. A new passkey waits in the application as `awaiting` until one already enrolled signs for exactly its id and public key, from the same device or any other (Settings → Passkeys shows it there with a matching code), so a PC that can't reach a phone's passkey is approved from the phone. Each passkey keeps the transports its browser reported, which other browsers get back as hints. Each request is used once. Browsers work out a challenge before the click, because Safari shows Face ID only for a call made straight from it. **On one host** this protects against forged or mistaken approvals and bugs in the application, but not against someone who has already reached the host, as with the vault.
- **Activity**: checks going down or recovering, a refused signature, finished batches, reads, sites found on a platform, failed and recovered production builds, and domain problems are recorded per project in the main store, newest 500 kept, and shown on the Overview.

### Apps: the operations contract

An app on a server the owner runs implements a small contract, [`workbench-ops/1`](operations/contract.md). There's no shared secret: the runner signs short-lived requests (Ed25519) and the app holds only the public key, so setup involves no credential handling. **Make operable**, from the Connections section or Workspace, adds a connection, has the runner make the project's key, then starts a Build session with the contract and its checker attached. The agent implements it in the app's language and checks it against the development environment. Delivery stays the owner's. The connection waits as `awaiting_deploy` and connects by itself once production passes the same checker (`docs/operations/check.mjs`), which also runs hourly and on **Test connection**. Other apps get a site check, which needs no project code.

## Previews

Each session and port has a separate hostname, `s-SESSION-p-PORT.preview.example.com`.

- **Preview links:** they exchange a session- and port-bound, expiring capability for an HTTP-only, Secure, SameSite=None, partitioned cookie.
- **Stable addresses:** each port also has `http://s-SESSION.localhost:PORT` (the door), which admits owners through a one-time grant and visitors through seven-day share links.
- **Owner header:** requests forwarded for the owner carry `X-Workbench-Owner`, an HMAC that browser-supplied headers cannot forge.
- **What gateways forward:** they resolve only registered loopback services or a remote engine's publish host. They strip workspace cookies and authorization, and validate WebSocket origins.
- **No API access:** preview origins never reach owner or worker APIs.
