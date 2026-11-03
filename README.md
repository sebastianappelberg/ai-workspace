# Hosted Agent Workbench

AI Workspace is a private workspace for projects and persistent development sessions. Discuss an idea, implement an experiment, try its live application, and revise it in the same conversation. Independent sessions have separate code, branches, networks, databases, and caches.

The overview highlights questions, blocked work, and results to review. Background activity updates status without rearranging your sessions. The workbench keeps conversation beside a preview or supporting artifact; files, a CodeMirror editor, an xterm.js terminal, diffs, checkpoints, and diagnostics are available when needed.

## Run locally

Requires Node.js 24+ and Docker. Start Docker, then use the existing launcher:

```sh
npm ci
npm run build
npm run local:image
npm run local
```

The launcher starts the application and agent worker and opens **http://localhost:3080** in your browser, already signed in; `npm run local:open` does the same for another browser. Local sign-in is a cookie, never the hostname. `npm run local:agents` remains an alias for `npm run local`.

Sign in to Claude and/or Codex in **Settings → Subscriptions** (or with `npm run local:login -- codex` and `-- claude`), and check readiness with `npm run local:doctor`. Missing subscriptions do not block startup; you can sign in without restarting. The worker keeps the agent image on the newest Codex and Claude Code releases.

Until you choose models in Settings, Claude uses `opus` and Codex (including independent review) uses the first model its catalog lists. The launcher rebuilds the UI whenever frontend sources are newer than `dist`. Stop the launcher with Ctrl+C; it stops the worker before the application. Never run two launchers against one database.

When working on the workbench itself, run `npm run local:dev` instead of `npm run local`. The UI hot-reloads through Vite, the application restarts when its server code changes, and the worker restarts after its code changes once no agent turn is running, so a reload never interrupts an agent. Each service restarts only for changes in files it imports, and a replacement starts only after its predecessor has exited. New profiles use `.local/workbench-data/workbench.sqlite` and `.local/workbench-runtime`. Data is kept across updates through forward-only migrations (`server/migrations.ts`); storage from before the rebuild is never imported. The launcher follows `origin/main` of its checkout: when main moves, a clean `main` checkout fast-forwards and restarts after running agent turns finish (`AUTO_UPDATE=false` in `.env.local` turns this off). See [docs/local.md](docs/local.md) for environment capabilities (Open in tab, data volumes and project data, a session container engine) and for running the workbench in its own preview.

## Run hosted

`python3 scripts/launch.py up --domain example.com` creates a Hetzner Cloud server with Cloudflare DNS and installs the workspace; `deploy/install.sh` does the same on any Debian or Ubuntu host, including a Raspberry Pi. The first owner, the GitHub sign-in app and the subscription logins are then set up in the browser, and the host keeps its code, tools, agent image and certificates current by itself. See [docs/deployment.md](docs/deployment.md).

## Work in a session

1. Create a project, connect a GitHub repository, and optionally add instructions or documents. With one repository, selection is automatic; with several, the new-session form requires a selection.
2. Start a session with a prompt. Questions are exploratory. Clear requests to change code authorize edits; the optional read-only lock enforces a read-only checkout. Keep reusable instructions as skills in **Settings → Skills**, and turn them on for a session by typing `/` and part of a skill's name in a message; they stay on for its turns until you turn them off.
3. Try the running application in Preview. Runtime processes and backing services survive agent completion, interruption, and launcher restarts. Configured inactivity puts environments to sleep while retaining dependencies and development data.
4. Add feedback or queue a follow-up. Switch sessions without losing drafts, selected artifacts, scroll position, or layout. Selecting a panel pins it; unpinning lets relevant results follow the conversation.
5. Take manual control to edit or use the terminal. The worker stops the current agent before granting the writer, creates a checkpoint, and rejects stale file writes. Release control and resume when ready.
6. Ask for review to receive findings, or choose **Review and fix** in Changes for one repair and an independent verification, without publishing. Request **Open a draft PR** to authorize independent review, at most one repair, and delivery of the reviewed revision as a draft PR; final review and merge belong to you. Alternatively, choose **Merge to main**, or say “Merge these changes into main and push to GitHub,” to authorize integration, conflict resolution, independent review and repair, and a direct push: the session's changes land on GitHub's `main` as one commit, named and described by the session's own commit subject and change summary. Necessary decisions pause the delivery in the same session; reply in Build mode to continue. See [deliveries](docs/architecture.md#deliveries) for the exact rules.

Restoring a code checkpoint and resetting development database/cache volumes are separate actions. Resetting development data requires an explicit confirmation. Starting, rebuilding, resetting and saving environments run in the background: the preview footer shows the operation and its outcome, and the session takes no other work until it finishes. If the worker stops while a turn runs, a turn whose model had already finished continues by itself once the worker is back; other turns wait for **Resume**.

## Environment definitions

Project setup holds a versioned environment definition with a runtime image or Docker build, setup/start/test commands, preview ports, backing services, development variables, and an inactivity timeout. Empty commands are inferred from Node (npm, pnpm, Yarn) and Go manifests, and a repository without a server gets no preview port and records its tests every turn. Until someone settles the definition, the project's Build turns also tune it, and the agent explains its choices in an Environment profile artifact. Editing it yourself settles it; **Re-tune environment** in project setup hands it back. Configuration lives only in the project, never in the repository: when a session finds the environment broken, its agent can repair the definition, and a definition becomes the project default only once it prepares and its test command passes in the session (or is saved flagged for a later turn to fix). Validation failures after a turn go back to the agent to fix before the turn ends. Plan turns and Workspace sessions only read code, so they start no runtime; the preview starts on a Build turn or with **Start environment**. A preview failure does not block a session; the agent sees the error and logs. Services use per-session named volumes and networks. PostgreSQL and Redis examples are available in setup; [the database example](examples/database) is a complete application, configured by [its project definition](examples/database.environment.json), with PostgreSQL and warm source reload.

Custom runtime images must include a POSIX shell, Bash, and Python 3 for supervised application processes and interactive terminals. Language toolchains other than Node and Python are installed by the project's setup into the shared `$WORKBENCH_TOOLCHAINS` cache, whose `bin` is on `PATH`; see [local hosting](docs/local.md). The agent starts after required workspace setup, while preview HTTP health checks continue in the background. Preview starting, ready and failed are reported separately from workspace readiness. Agents use the session-scoped `wait_preview` tool when browser work needs a ready application. Setup, seeding and builds that can change the checkout finish before the agent gets its writer; background checks never rebuild or change source. Worker restarts resume checks and preserve the application's process.

Watching servers can set `refreshOnPrepare: false` to skip an unnecessary initial production build while retaining explicit `refresh` rebuilds. Installed dependencies can be reused with an opt-in `setupCache`, for example `{"inputs":["package.json","package-lock.json"],"directories":["node_modules"]}`. Declare every file affecting setup; directories must be wholly ignored by Git and cannot be links or source. Snapshots are private to the project and keyed by the runtime image, setup command, development variables and input contents. Opt in only when successful setup has no other required per-session side effects. Changed inputs invalidate the session's setup marker as well as shared snapshots. At most four completed dependency snapshots are kept per project; an unavailable snapshot falls back to setup. Startup milestones and workspace/preview timing are available in diagnostics and Context → Startup timings; the worker samples each session's container CPU and memory, and the host's, about once a minute for diagnostics and Context → Resource use. Runtime watchers use polling to observe atomic editor saves through Docker bind mounts; project variables can override the polling interval.

## Verification

```sh
npm test
npm run build
npm run test:browser
npm run test:containers
npm run test:operations
```

Browser tests use disposable application data. Container tests require the installed agent image and a running Docker engine; they exercise actual PostgreSQL, warm reload, parallel isolation, sleep/resume, executable `/tmp` for project code, and the Git credential helper on a noexec `/tmp`. Test evidence for a change belongs in its session's artifacts, not in the repository.

Read [local operation](docs/local.md), [architecture](docs/architecture.md), [session tools](docs/agent-interface.md), and [hosted deployment](docs/deployment.md).
