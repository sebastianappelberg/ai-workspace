# Local operation

Use Node.js 24+, Docker, and the repository's launcher. `npm run local` runs the application on loopback without a worker. `npm run local:agents` checks Docker/image, and both subscription credential formats before starting the application and worker. Ctrl+C stops the worker first and saves paused execution state before closing SQLite. Do not start another app or worker against the same data/runtime directories.

Shutdown allows the worker 55 seconds to interrupt active turns, checkpoint edits, record paused completion and close background work. The launcher enforces a 60-second limit per service, kills remaining processes in that service's own process group and then closes the application. A timeout is reported and exits with a failure status: existing durable state and session services are retained, but the latest checkpoint or pause report may be incomplete. The next worker reconciles orphan agent containers before claiming work. Repeated Ctrl+C signals keep the same shutdown sequence; they do not skip saving state.

`.env.local` is independent of `.env` and shell API keys. New profiles use:

| Path                                     | Purpose                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `.local/workbench-data/workbench.sqlite` | Projects, sessions, messages, evidence, delivery, and durable events                                                     |
| `.local/workbench-runtime/sessions`      | Separate checkouts, trusted Git history, persistent dependencies, runtime/agent homes, logs, and saved execution results |
| `.local/login/.codex/auth.json`          | Codex subscription login                                                                                                 |
| `.local/login/.claude/.credentials.json` | Claude subscription login                                                                                                |

The rebuilt installation started from fresh application/runtime directories; storage from before the rebuild is never imported. Since then data is kept across updates: the application applies forward-only migrations at start, keeping a copy of the database as `workbench.sqlite.pre-vN` first, and refuses data written by newer code.

## Setup

```sh
npm ci
npm run build
npm run local:image
npm run local:login -- codex
npm run local:login -- claude
npm run local
```

Use the model dropdowns in Settings to choose models for each provider and independent review. Choices come from the agent worker’s reported catalog, and effort options follow the selected model. `CODEX_MODEL` and `CLAUDE_MODEL` initialize new data only. Any model still unset when the worker reports its catalog defaults to Claude `opus` and Codex's first listed model; explicit choices are never replaced. Provider/model changes in a session apply to subsequent turns; interrupt the active turn first. Login commands mount only the dedicated login home. Refreshed native credentials are saved for future turns; raw credentials are never shown in diagnostics.

Claude choices are the family aliases reported by the installed harness, named by the version they currently resolve to; they follow harness updates. Completed responses display the actual model when the provider reports it. Model discovery uses the CLI's initialization handshake without sending a prompt.

After setup, stop the launcher and use:

```sh
npm run local:doctor
npm run local:agents
```

The launcher opens the workspace in your default browser, already signed in (`OPEN_BROWSER=false` in `.env.local` turns this off); `npm run local:open` signs in another browser the same way. It asks the running workspace for a one-time code that expires within two minutes and opens it, so the owner key never appears in a link, the terminal or a process list; only where no browser can be opened is that one-time address printed. The code sets an HTTP-only cookie for `http://localhost:3080` named after the port; later visits need nothing. Local owner authentication never trusts the request hostname, because containers can reach the local listener with any `Host` header. Host tools read owner APIs with `npm run -s local:api -- /api/state`, which signs the request without printing the key. Session preview hostnames under `.preview.localhost` use the same port and a separate browser origin. The authenticated worker gateway uses the next port. Its agent tools require an expiring capability scoped to one active execution. Use the hosted OAuth configuration for remote access.

### Following main

The launcher keeps the installation on its checkout's `origin/main`. It fetches about every minute and immediately after this installation's worker merges a session into main on the same remote. When main has moved and the checkout is a clean `main` that can fast-forward, it waits for running agent turns to finish, stops the worker and application, fast-forwards, runs `npm ci` if the lockfile changed, rebuilds the UI, and starts the application (which migrates data) and the worker again. A changed launcher hands over to its updated version. A local change, a commit not on `origin/main`, or another branch skips the update; a failed update is rolled back to the previous revision and data. The header reports each update. Set `AUTO_UPDATE=false` in `.env.local` to turn this off.

Connect GitHub in Settings for private clones and requested PR delivery. Public repositories clone anonymously. A configured `DELIVERY_TOKEN` is an optional trusted-worker override. No GitHub credential enters the checkout, runtime, terminal, or agent. The rebuild requires a fresh GitHub connection if older application storage held that connection.

## Development and backups

`npm run build`, `npm test`, and `npm run test:browser` check this application; browser tests use a separate disposable database. `npm run test:containers` uses disposable runtime storage and the installed image. `npm run dev` runs frontend/backend development with an independent `.env` profile copied from `.env.example`. The example uses frontend origin `http://localhost:5173`, backend/preview port 3082, worker port 3083, and separate development data/runtime storage. Vite reads the configured backend port for HTTP and WebSocket forwarding. Keep `APP_ORIGIN` set to the frontend origin so mutations and terminals pass origin checks. For development agent execution, configure a random worker token and provider credentials/models and run `npm run worker` with this same profile. Never point development services at the launcher's active storage.

For a consistent backup, stop the launcher, stop/snapshot persistent session containers and Docker volumes, and protect `.env.local`, the data/runtime directories, subscription login homes, and backing-service data. Restoring code checkpoints does not restore database volumes. Never run a restored worker beside the original one.

## Environment capabilities

These are declared in a project's environment definition and work the same for every project.

- **Fast session start.** The worker keeps one trusted bare mirror per remote under `<EXECUTION_DIR>/mirrors`. A new session fetches what changed upstream into it and clones it locally, instead of cloning the remote twice. Each project's npm, Playwright, Go build and module, and pip caches are kept in shared volumes (`npm_config_cache`, `PLAYWRIGHT_BROWSERS_PATH`, `GOCACHE`, `GOMODCACHE` and `PIP_CACHE_DIR` point at them) in runtime, agent and review containers, so a compiled stack builds warm in every new session; a definition's own `variables` override them. A definition can declare more by name, such as `"caches": ["bazel"]` with a variable pointing the tool at `/var/cache/workbench/bazel`: each is a project volume mounted at `/var/cache/workbench/<name>` in those containers.
- **Slow preview starts.** Required setup, seed and initial build commands finish before the agent can edit. Preview HTTP checks then continue in the background for up to five minutes; the agent starts immediately and uses `wait_preview` only for work needing the application. A preview failure is recorded separately from the usable workspace, with the causal end of `preview.log`. An exited process or a loopback-only listener fails immediately (bind `0.0.0.0`). Configuration and sleep cancel obsolete checks, and worker restarts resume checks without restarting the application. An explicit environment retry waits for the full readiness result before saving a project definition. Startup milestones and workspace/preview timing appear in Context → Startup timings and bounded diagnostics. Watching servers can set `refreshOnPrepare: false` while retaining explicit rebuilds. Opt-in `setupCache` snapshots reuse ignored dependency directories only for matching project, image, setup command, variables and declared input contents; setup must have no other required per-session effects.
- **Open in tab.** Each declared port has a stable address `http://s-SESSION.localhost:PORT`, with a port from `PREVIEW_PORTS` (default `41000-41999`), whose own hostname keeps the workbench's and other sessions' cookies away from the application; this suits OAuth callbacks, cookies and service workers. The workbench itself listens there (the door) and forwards to the port Docker publishes on loopback, so the address is as private as the embedded preview: **Open in tab** passes through the workbench, which recognises its owner and lets the browser in with a cookie for the session's hostnames, and any page visit without that cookie makes the same round trip. The owner never handles a sign-in link, and bookmarks, OAuth redirects and links the application prints keep working. Other browsers, including a page rebinding a foreign name to loopback, are refused. The runtime receives the address as `WORKBENCH_PUBLIC_URL_<port>`; subdomains such as `preview.s-SESSION.localhost:PORT` reach the same port, and the application sees the Host as sent. A runtime started before the door holds its address itself until the session next wakes.
- **Knowing the owner.** Every request the workbench forwards for its owner, embedded or in a tab, carries `X-Workbench-Owner` with the value of the runtime's `WORKBENCH_OWNER_TOKEN`; the workbench drops that header from everyone else's requests. An application can treat a request with the matching header as its owner and skip a development login of its own. The value differs per session and grants nothing in the workbench.
- **Sharing a preview.** **Preview actions → Copy share link** creates a link anyone can use for seven days to view that port as a visitor: their requests never carry the owner header. Locally the address only resolves on this machine; to share beyond it, use hosted previews.
- **Archived sessions.** Archiving puts a session's environment to sleep at once. Its checkout keeps source, history and ignored files such as `.env`, but the worker removes the dependency directories setup installed (`node_modules`, `.venv` and `.cache` that Git ignores, at any depth); restoring the session runs setup again on its next preparation. A session without a setup command keeps everything.
- **Data volumes and seed.** `volumes: [{ "name": "home", "mount": "/data" }]` adds persistent volumes to the runtime container (mounts under `/data` or `/var/lib`). `seed` runs once after `setup` whenever a session's data volumes start empty.
- **Project data.** **Context → Project data → Save as project data** briefly pauses the session's containers and copies all its data volumes (runtime and services alike, PostgreSQL included) as the project's default. New sessions start from it instead of running the seed; **Reset to project data** recreates a session's volumes from it. Copies are crash-consistent, which databases recover from. Sign in to an application once in a preview and save, and every later session starts signed in. Project setup can also update project data whenever a session merges to main. Schema changes are each application's own migrations or seed.
- **Container engine.** `"engine": true` (or `{ "preload": ["image:tag"] }`) gives the session a private Docker engine, so the application can run containers as it would locally: `DOCKER_HOST` and the engine's own CLI are set in the runtime, ports its containers publish are on the runtime's `localhost`, and `/repo`, `/engine` and the data volumes are at the same paths in the engine, so bind mounts resolve. Preloaded images come from a shared engine template: the worker loads them from the host engine into a fresh engine once per engine image and exact image IDs, for every project that preloads the same images, and each new engine starts from a file copy of that template instead of loading the images again. The worker also keeps one ready copy of each template in use, so the next new or waking engine takes it over at once and the worker makes the next copy in the background. It rebuilds a template when an image is rebuilt and removes superseded and unused templates with their copies; if a copy fails, the engine loads the images directly. Engine storage is therefore bounded by the awake sessions plus a template and a ready copy per preload set in use. An engine's contents are disposable: when its session sleeps (after `idleMinutes`, including a failed environment nobody is working on, or when archived) its containers, pulled or built images, networks and engine-internal volumes are removed, and waking starts again from the template. Data volumes, `/engine`, the checkout and logins are kept. Copies of engine data need twice their size free on the workbench data disk and on Docker's disk, so preparation stops with a clear error rather than filling the disk. The worker's status in project diagnostics shows free space, Docker usage, session engines and templates. Locally it is a privileged `docker:dind` container, which effectively grants host-level access, so preparation fails until the owner enables **Allow a container engine in sessions** in Project setup. The host's Docker socket never enters a container.

- **Engine DNS.** Each private engine uses a session-local DNS forwarder that reads the runtime's current parent resolver settings. Loopback resolvers, Docker Desktop, and private network DNS work in nested containers without falling back to public DNS servers. The forwarder supports UDP and TCP, starts with the runtime, and is recreated after sleep or runtime replacement. Its bounded startup errors and upstream failures appear in `engine-dns.log` in the session logs.

## Running the workbench in its own preview

The workbench is an ordinary project here. Its code honours `HOST` (listen address), `WORKBENCH_HOME` (where `.env.local`, data and logins live), `APP_ORIGIN`, `EXECUTION_DIR`, and `DOCKER_HOST`; `PUBLISH_HOST` and `WORKER_PUBLIC_URL` serve a remote engine. With the container engine allowed for the project, an owner-entered definition such as:

```json
{
  "setup": "npm ci",
  "setupCache": {
    "inputs": ["package.json", "package-lock.json"],
    "directories": ["node_modules"]
  },
  "refresh": "npm run build",
  "refreshOnPrepare": false,
  "start": "WORKBENCH_HOME=/data HOST=0.0.0.0 EXECUTION_DIR=/engine/runtime APP_ORIGIN=$WORKBENCH_PUBLIC_URL_3080 npm run local:dev",
  "ports": [3080],
  "volumes": [{ "name": "home", "mount": "/data" }],
  "engine": { "preload": ["workspace-agent:local"] }
}
```

runs a complete nested workbench with its own worker and agents. On first use, take manual control and run `npm run local:login -- codex` (and/or `claude`) in the session terminal, since the nested launcher waits for a login, then prepare the environment again. **Open in tab** arrives signed in, because the nested workbench accepts its enclosing workbench's owner header (and opens no browser of its own); connect GitHub (or set `DELIVERY_TOKEN` in `/data/.env.local`), create a project, and **Save as project data**. Every later session of the project starts with those logins and that data. A relocated installation does not follow `origin/main`.

## Workbench controls

Enter sends a chat message; Shift+Enter or Ctrl+Enter inserts a newline. Text composition does not submit unfinished input. From outside text fields, ⌘/Ctrl+Enter opens a new session. ⌘/Ctrl+K toggles the session switcher; Escape closes it, arrow keys move the highlighted result, and Enter opens it. Opening the switcher focuses its search field.

Session model selections apply immediately to subsequent turns; Settings and new-session forms retain their Save/Start actions. The read-only lock is a separate persistent permission, available only under **Context → Advanced settings**. It blocks code changes, manual editing, and delivery across clients until unlocked. Drag the vertical divider left or right to resize the workbench; its arrow keys also adjust the split. The sidebar panel icon switches between full navigation and a compact rail. Sidebar mode and each session’s panel split persist across reloads.

The composer and new-session prompt offer Plan/Build modes. Shift+Tab while the prompt is focused switches mode without losing the draft. Plan keeps the next turn read-only; Build permits implementation and preserves explicit review/PR requests. Build is the initial default, and the chosen mode is retained per session in this browser. The separate session read-only lock takes precedence. These controls preserve conversation context.

The sidebar **Quota** control displays Codex’s account-wide remaining allowance and opens five-hour/weekly bars with local reset times. The trusted worker reads the supported Codex app-server account RPC about every five minutes; it does not start a model turn. Quota includes activity outside this workbench. Failed refreshes keep and label the previous snapshot; after a reset time the display waits for a fresh report instead of assuming 100%. Other provider windows keep their reported durations. Claude quota is currently unavailable through the hosted harness and is labelled accordingly.

Each finished turn records the tokens its harness reported: prompt tokens split into uncached input, cache reads and cache writes, output (including reasoning), model requests, the largest single request, and how much of the first request the cache served. The worker also records what it supplied: the size of `context.json` and the prompt, the message and artifact counts, and whether the turn resumed its native conversation. Activity shows a turn's line and Context → Token usage lists the session's turns and totals, including the title run. Project and session diagnostics, which the Workspace agent reads, include the same figures per session, execution kind and model. Claude counts come from the per-request stream events and the run's `result` usage; its cost and `modelUsage` accumulate over a resumed conversation and are not used. Codex's `turn.completed` usage is the thread's running total, so a resumed Codex turn is measured from the token counts its rollout file in the agent home gained during the run. Retries add to the same execution's totals. Turns before this tracking existed have no figures.

Context → Token usage → Context breakdown splits a turn's largest request using the conversation log the harness keeps in its agent home, Codex's thread rollout or Claude's session transcript, read at the end of each run. That log holds everything the native conversation carries, however earlier turns were recorded: the harness system prompt (sent with every request), then for earlier turns and for this turn, split at the log's size when the run began, the workbench instructions, the harness's own instructions and reminders, AGENTS.md, what each tool returned (reads of `/context` files, which hold the conversation, artifacts and diagnostics, apart), the agent's tool calls, messages and reasoning. Claude stores thinking without its text, so a message's reasoning is its measured output less its text and tool calls. After a compaction only what followed is counted. The largest single items, such as one command's output, are listed by command. The log has no tool definitions, so the rest of the request is shown as tool definitions and estimate error. The breakdown also sizes each section of `context.json` and its largest items, and says whether the turn read the file. Sizes are estimates at four bytes per token, with images at about 1,600 tokens, and are marked ≈.

Files hides ignored build output and dependencies by default; use Find a file or Show ignored files when needed. Release returns control and continues the turn interrupted for that handoff or queued follow-ups.

For a compiled application without a watcher, declare `refresh` in the environment definition as the command that rebuilds its executable. It runs after source edits, restarts only the application, and reloads the embedded preview. **Reload preview** reloads the browser page. **Preview actions → Rebuild preview** forces a build and server restart, for example to retry a failed build or pick up terminal changes. Keep generated files and development data in ignored paths. `test` remains the configured full-suite command; `testOnTurn: true` opts into running it after every changed agent turn. Otherwise ordinary turns use agent-selected targeted validation, while changed repair turns retain the configured suite.
