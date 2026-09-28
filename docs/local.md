# Run the full workspace on your computer

Local hosting keeps the browser app, Hono server, SQLite database, monitoring and execution worker on your computer. Agent tasks run in local Docker containers. Codex and Claude still connect to their online services using your subscriptions; reviewed work still goes to GitHub as a pull request. Hetzner, Caddy, a domain and GitHub OAuth are unnecessary for this mode.

## Open the application

Use Node.js 24 or newer. From this repository:

```sh
npm ci
npm run local
```

Open **http://localhost:3080**. The launcher creates `.env.local` with a random worker secret, builds the UI if necessary, and starts the application on loopback. You can immediately use projects, capture, document revisions, work drafts and monitoring. It does not start agent work in this mode.

The local profile is independent of `.env` and the Hetzner deployment. It stores new data in `.local/data`, so it does not overwrite the earlier development workspace in `data/`. To use that existing workspace instead, stop its development server and set `DATA_DIR=./data` in `.env.local`. Never run two application instances against the same data directory. Change `PORT` in `.env.local` if 3080 is occupied; application and preview addresses change together.

Local access trusts processes/users on your own computer. The listener binds to `127.0.0.1`; do not expose it through a public tunnel. Use the GitHub-authenticated deployment configuration for remote access.

## Enable agents

Start your local Docker engine, then build the agent image with the newest Codex and Claude Code releases:

```sh
npm run local:image
```

The default image includes Node.js, Python and Go 1.25.14, so agents can run the checks of common projects without a separate host installation. Adding a repository does not execute its code.

Sign in using your subscriptions. These commands run the login CLI in a temporary local container with only its dedicated login directory mounted:

```sh
npm run local:login -- codex
npm run local:login -- claude
```

Follow the CLI's browser/device-code instructions. Codex requests file-backed subscription credentials; Claude explicitly selects Claude subscription authentication. Login commands do not invoke models, mount project repositories, or receive shell API keys. The files are stored in `.local/login/.codex/auth.json` and `.local/login/.claude/.credentials.json`. Both subscriptions rotate refresh tokens, so the worker writes a token a harness refreshed during a run back to these files and seeds later run homes from the newest copy. If runs fail with an expired or unrefreshable session, sign in again.

Alternatively, set `CODEX_AUTH_FILE` and `CLAUDE_CREDENTIALS_FILE` in `.env.local` to existing compatible subscription credential files. A macOS Keychain login is not automatically available inside a Linux container. API-key-only credentials are rejected. Never paste credential contents into the workspace's conversations. See [official OpenAI documentation on headless login](https://developers.openai.com/codex/auth) and [Claude authentication](https://code.claude.com/docs/en/authentication) for browser/login troubleshooting.

In the running workspace, open **Settings** and select explicit model identifiers available to your subscriptions for conversation, planning, implementation and review. Any role may use either harness; reviews always start a fresh session, so the same harness and model can review its own work. Models can differ by role. `CODEX_MODEL` and `CLAUDE_MODEL` in `.env.local` supply defaults only before the first database initialization; Settings controls subsequent changes.

Check readiness:

```sh
npm run local:doctor
```

The doctor checks the Docker daemon/image, subscription credential formats, and the models saved in this local workspace. It does not call a model or verify online token validity. It reports missing setup without printing secrets.

Stop `npm run local` with Ctrl+C, then start the full local workspace:

```sh
npm run local:agents
```

This runs the same application plus its worker. It refuses to start agents when required setup is missing; it never silently switches to paid APIs. The launcher gives each service only its needed configuration. Ctrl+C stops the worker before the server so run state can be saved.

## Connect a repository and deliver work

In the project's **Add repository** form, paste a GitHub URL or `owner/repository`. That is the only field. The worker clones it into managed storage beneath `REPOSITORY_ROOT` (by default `.local/repositories`) and reads the remote's default branch. No model or work item is needed for setup.

The project overview shows setup progress. Interrupted or failed setup has a **Retry setup** button. A connection can be saved before the worker is configured and starts when it is available. A repository needs an initial commit and a default branch. Private repositories need the GitHub credential described below before cloning.

Project conversations use the ready repository as read-only context when there is exactly one. If a project has several ready repositories, choose the relevant one when starting the conversation. This lets the conversation agent inspect private source through the managed checkout without receiving a GitHub credential.

The implementing agent runs the repository's checks as it works, guided by its instructions, manifests and CI workflows. The repository's CI runs on the pull request, and failures return the work to implementation for repair. Each work item still gets a separate isolated checkout. Connecting needs no disk path, display name, branch or command list.

Click **Connect GitHub** in the repository section or Settings. Copy the one-time code, open **Authorize on GitHub**, and approve the GitHub CLI connection. The page updates with your account name. Then retry any repository setup that failed for lack of access. No token needs to be pasted, no custom OAuth app is needed, and the worker picks up the saved access without a restart.

GitHub CLI (`gh`) must be installed on the workspace host; it is already present on this machine. The app runs its [official browser login flow](https://cli.github.com/manual/gh_auth_login) in an isolated configuration directory under `.local/data/github/`, separate from your terminal's GitHub login. Credentials are stored in private local files and included in the data backup. GitHub CLI requests its standard repository, organization-read and gist permissions; GitHub shows the consent screen. Only trusted repository operations receive the credential, never the model containers or frontend. **Disconnect GitHub** deletes the workspace's saved access; revoke the GitHub CLI grant in GitHub settings if you also want to revoke that authorization at GitHub.

For narrower repository-scoped access, `DELIVERY_TOKEN` in `.env.local` remains an optional override with code and pull-request permissions. An explicitly configured override takes precedence over the UI connection and requires restarting the worker after changes. Public repositories can be cloned anonymously; private clones and PR delivery require repository access.

Use the normal flow: shape the plan in the work item's plan chat; when the planner needs nothing more from you, an independent review checks it and its findings go back to the planner. Approve the reviewed plan. Implementation and an independent code review follow; the reviewed commit becomes a draft pull request, CI runs, and the workspace repairs failures. When CI is green the pull request is ready for your review on GitHub: comment there to send it back, or merge it to accept the work. The workspace never merges or bypasses branch protections, and nothing is deployed to production automatically.

The GitHub access needs to push branches and read and write pull requests, check runs, Actions job logs and deployments. The GitHub CLI login grants this. A `DELIVERY_TOKEN` also needs those permissions, plus workflow permission if agents may change workflow files.

## Previews, monitoring and persistence

Protected static previews use **http://preview.localhost:3080**, a separate browser origin served by the same loopback listener. Open previews through the workspace's short-lived links. No reverse proxy or public DNS is needed in browsers that resolve `.localhost` to loopback. The browser checks verify that host and cookie separation works in Chromium.

The application monitors itself. Add other local services using their `http://127.0.0.1:PORT/health` addresses, or public services by HTTPS URL. Local scheduled jobs can report to `http://127.0.0.1:3080`; the existing Python reporting wrapper works unchanged. Remote jobs cannot reach this loopback-only workspace unless you separately arrange connectivity.

Monitoring and agents run only while these processes and the computer are running. Sleep, shutdown and restart preserve work on disk. Missed monitoring ticks create an observation gap on return; missing/stale reports are not reported as successful checks. Native session and container state are reconciled when a paused run resumes.

| Path                  | Contents                                                  |
| --------------------- | --------------------------------------------------------- |
| `.env.local`          | Local settings and worker/GitHub secrets                  |
| `.local/data`         | SQLite database, document history and artifacts           |
| `.local/executions`   | Isolated checkouts, native sessions, checkpoints and logs |
| `.local/repositories` | Source repository clones                                  |
| `.local/login`        | Subscription login files                                  |

These paths are ignored by Git. To back up, stop the launcher cleanly and include `.env.local` and `.local/` in your protected local backup. Include custom data/repository/credential paths too if you changed the defaults. Restore the files to the same locations while the application is stopped. Do not run a restored copy and the original worker simultaneously.

After changing or updating application source, stop the launcher and run `npm ci && npm run build` before restarting. The worker keeps the agent image on the newest harness releases (see [architecture](architecture.md#harness-updates)); run `npm run local:image` after changing the Dockerfile. For frontend/backend hot reload during development, the existing `npm run dev` and `.env` path remains available.

## Verification boundary

Local configuration, secret isolation, prerequisite checks, login arguments, persistence and sleep-gap behavior have automated tests. The local server and preview workflow are exercised in a browser. A Docker engine and valid subscription accounts are still needed to verify real native execution on your machine; creating the local profile does not authenticate those accounts or claim they work.
