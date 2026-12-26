# AI Workspace

AI Workspace is a self-hosted workspace for a single owner, organized around projects and persistent development sessions. Discuss an idea, implement an experiment, try its live application, and revise it in the same conversation. Independent sessions have separate code, branches, networks, databases, and caches.

The overview highlights questions, blocked work, and results to review. Background activity updates status without rearranging your sessions. The workbench keeps conversation beside a preview or supporting artifact; files, a CodeMirror editor, an xterm.js terminal, diffs, checkpoints, and diagnostics are available when needed.

**Status:** 0.x software built for a single owner (no teams). Data migrations are forward-only and breaking changes are possible between releases. Local platform support: Linux is tested; macOS and Windows with Docker Desktop have not been recently verified, and reports are welcome.

## Run locally

See the step-by-step [setup guide](docs/setup.md#local-setup) for a full walkthrough (including prerequisites and agent-assisted setup). Requires Node.js 24+ and Docker. Start Docker, then use the existing launcher:

```sh
npm ci
npm run build
npm run local:image
npm run local
```

The launcher starts the application and agent worker and opens **http://localhost:3080** in your browser, already signed in; `npm run local:open` does the same for another browser. Local sign-in is a cookie, never the hostname.

Sign in to Claude, Codex and/or Antigravity in **Settings → Subscriptions** (or with `npm run local:login -- codex`, `-- claude` and `-- antigravity`), and check readiness with `npm run local:doctor`. Missing subscriptions do not block startup; you can sign in without restarting. The worker keeps the agent image on the newest Codex, Claude Code and Antigravity CLI releases.

Until you choose models in Settings, Claude uses `opus`, Antigravity `gemini-4-hydrogen`, and Codex (including independent review) uses the first model its catalog lists. The launcher rebuilds the UI whenever frontend sources are newer than `dist`. Stop the launcher with Ctrl+C; it stops the worker before the application. Never run two launchers against one database.

When working on the workbench itself, run `npm run local:dev` instead of `npm run local`. The UI hot-reloads through Vite, the application restarts when its server code changes, and the worker restarts after its code changes once no agent turn is running, so a reload never interrupts an agent. Each service restarts only for changes in files it imports, and a replacement starts only after its predecessor has exited. New profiles use `.local/workbench-data/workbench.sqlite` and `.local/workbench-runtime`. Data is kept across updates through forward-only migrations (`server/migrations.ts`). The launcher [keeps its checkout current](docs/local.md#updates) with the origin's releases or its main, as you choose in Settings → System. See [docs/local.md](docs/local.md) for environment capabilities (Open in tab, data volumes and project data, a session container engine) and for running the workbench in its own preview.

## Run hosted

Follow the [setup guide](docs/setup.md#hosted-setup) for prerequisites, DNS/TLS choices, and step-by-step verification. `python3 scripts/launch.py up --domain example.com` creates a Hetzner Cloud server with Cloudflare DNS and installs the workspace; `python3 scripts/launch.py install --host root@IP --app ai.example.com --preview preview.ai.example.com` installs it on a Debian or Ubuntu [server you already have](docs/deployment.md#on-a-server-you-have), including a Raspberry Pi, and leaves what runs there alone; `--tls on-demand` works with any DNS provider, and `--proxy external` puts it [behind your own web server](docs/deployment.md#behind-your-own-web-server). `--check` only reports what it would need and change. The first owner, the GitHub sign-in app and the subscription logins are then set up in the browser, and the host keeps its code, tools, agent image and certificates current by itself: it follows tagged releases, or `main`, and can wait for you to install them ([updates](docs/deployment.md#keeping-itself-current), [forks](docs/deployment.md#forks)). See [docs/deployment.md](docs/deployment.md).

## Work in a session

1. Create a project, connect a GitHub repository, and optionally add instructions or documents. With one repository, selection is automatic; with several, the new-session form requires a selection.
2. Start a session with a prompt. Questions are exploratory. Clear requests to change code authorize edits; the optional read-only lock enforces a read-only checkout.
3. Try the running application in Preview. Runtime processes and backing services survive agent completion, interruption, and launcher restarts. Configured inactivity puts environments to sleep while retaining dependencies and development data.
4. Add feedback or queue a follow-up. Switch sessions without losing drafts, selected artifacts, scroll position, or layout. Selecting a panel pins it; unpinning lets relevant results follow the conversation.
5. Take manual control to edit or use the terminal. The worker stops the current agent before granting the writer, creates a checkpoint, and rejects stale file writes. Release control and resume when ready.
6. Ask for review to receive findings, or choose **Review and fix** in Changes for one repair and an independent verification, without publishing. Request **Open a draft PR** to have the work independently reviewed, repaired if needed and delivered as a draft PR; final review and merge belong to you. Alternatively, choose **Merge to main**, or say “Merge these changes into main and push to GitHub,” to have it integrated, reviewed and pushed to GitHub's `main` as one commit. Necessary decisions pause the delivery in the same session; reply in Build mode to continue. See [deliveries](docs/architecture.md#deliveries) for the exact rules.

Restoring a code checkpoint and resetting development database/cache volumes are separate actions. Resetting development data requires an explicit confirmation. Starting, rebuilding, resetting and saving environments run in the background: the preview footer shows the operation and its outcome, and the session takes no other work until it finishes. If the worker stops while a turn runs, a turn whose model had already finished continues by itself once the worker is back; other turns wait for **Resume**.

## Environment definitions

Project setup holds a versioned environment definition with a runtime image or Docker build, setup/start/test commands, preview ports, backing services, development variables, and an inactivity timeout. Empty commands do nothing: a new project's sessions start with only the code checked out. Until someone settles the definition, the project's Build turns also tune it: the agent inspects the repository and proves setup, start, test commands and preview ports in its session, then explains its choices in an Environment profile artifact. Editing it yourself settles it; **Re-tune environment** in project setup hands it back. Configuration lives only in the project, never in the repository: when a session finds the environment broken, its agent can repair the definition, and a definition becomes the project default only once it prepares and its test commands pass in the session (or is saved flagged for a later turn to fix). Slower tests can run once per merge or draft PR instead of every turn (`testBeforeMerge`). Validation failures after a turn go back to the agent to fix before the turn ends. Plan turns and Workspace sessions only read code, so they start no runtime; the preview starts on a Build turn or with **Start environment**. A preview failure does not block a session; the agent sees the error and logs. Services use per-session named volumes and networks. PostgreSQL and Redis examples are available in setup; [the database example](examples/database) is a complete application, configured by [its project definition](examples/database.environment.json), with PostgreSQL and warm source reload.

Custom runtime images must include a POSIX shell, Bash, and Python 3 for supervised application processes and interactive terminals. Language toolchains other than Node and Python are installed by the project's setup into the shared `$WORKBENCH_TOOLCHAINS` cache, whose `bin` is on `PATH`; see [local hosting](docs/local.md). The same page covers [slow preview starts and dependency reuse](docs/local.md#environment-capabilities).

## Verification

```sh
npm test
npm run build
npm run test:browser
npm run test:containers
npm run test:operations
```

Browser tests use disposable application data. Container tests require the installed agent image and a running Docker engine; they exercise actual PostgreSQL, warm reload, parallel isolation, sleep/resume, executable `/tmp` for project code, and the Git credential helper on a noexec `/tmp`. Test evidence for a change belongs in its session's artifacts, not in the repository.

## Third-party CLIs and subscriptions

AI Workspace runs the official Claude Code, Codex, and Antigravity CLIs using your own subscriptions. You are responsible for complying with each provider's terms of service. AI Workspace is not affiliated with Anthropic, OpenAI, or Google.

## Issues, security, and license

Bug reports, platform reports, and installation help are welcome — please [open an issue](https://github.com/sebastianappelberg/ai-workspace/issues/new/choose). To report a security vulnerability privately, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

Licensed under the [MIT License](LICENSE).

Read the [setup guide](docs/setup.md), [using the workspace](docs/using.md), [local operation](docs/local.md), [architecture](docs/architecture.md), [session tools](docs/agent-interface.md), and [hosted deployment](docs/deployment.md). Repository guidance for coding agents lives in [AGENTS.md](AGENTS.md) (and [CLAUDE.md](CLAUDE.md)).
