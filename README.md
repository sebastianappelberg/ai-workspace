# AI Workspace

A private, single-owner workspace for projects, conversations, documents and work items. TypeScript, Hono, React/Vite, Node.js 24 SQLite, and local artifacts. Monitoring and the development workflow share the same durable state.

## Run locally

For local hosting without a server, domain, or GitHub OAuth:

```sh
npm ci
npm run local
```

Open **http://localhost:3080**. This uses a separate `.env.local` profile and `.local/` storage. To add the local execution worker, follow [the full local setup](docs/local.md): build the agent image, sign in with subscriptions, configure models, check `npm run local:doctor`, then run `npm run local:agents`. Codex, Claude and GitHub remain online services.

For development with hot reload:

```sh
npm ci
cp .env.example .env
# Set DEV_AUTH=true in .env for local development.
npm run dev
```

Open **http://localhost:5173**. Use this exact origin; mutations reject other origins. This checkout already has a local-only `.env` with development authentication enabled. No account, Docker, API key or model is needed to capture conversations, edit documents, define work, and register monitors. Data persists in `data/workspace.sqlite`; artifacts are in `data/artifacts`.

For the compiled application:

```sh
npm run build
APP_ORIGIN=http://localhost:3000 npm start
```

The server binds to loopback. Production requires GitHub OAuth and an allowed owner login; development authentication is rejected with `NODE_ENV=production`. Separate preview **hostnames** are required, because cookies are not isolated by port. Local previews can use `http://preview.localhost:3000`.

## Try the workspace

1. Capture a thought in Everyday or start a project conversation. Messages are saved before harness setup. Configure a model and use **Ask for a response** when ready.
2. Use **Wrap up** to request a distilled draft or write one yourself. Review it, select its sources, and save a new document or revision. Earlier revisions and conversation sources remain available.
3. Edit the AI Workspace project direction and add resource/visual-reference links. Connect a repository, then edit the seeded **Complete the first workspace improvement** draft with one small outcome.
4. Configure exact subscription-supported model identifiers in Settings. Planning/implementation use Codex by default and reviews use Claude, but any harness and model can review any author: each review starts a fresh session. When a run hits a usage limit, its blocker offers **Continue with another model** to carry on immediately on another harness or model instead of waiting for the reset. The item's later runs of that role keep the chosen model until you select **Use Settings**. A role can also name a fallback in Settings: a run stopped by a usage limit or expired sign-in then continues there automatically. The worker records requested model and effort, plus actual model identity when the native harness reports it.
5. Register an HTTP endpoint or a heartbeat/job monitor. Job tokens appear once. Keep the existing scheduler and invoke `scripts/report-job.py` around its command. Attention shows incidents and decisions, with optional browser notifications while the workspace is open.

## Enable native execution

Docker is required for agent execution. The application has no Docker access; a separate trusted worker polls its authenticated API. Do not give agent containers the Docker socket or infrastructure credentials.

```sh
docker build -f deploy/agent.Dockerfile -t workspace-agent:local deploy
# Configure the worker variables in your shell or a separate worker environment:
# WORKSPACE_URL=http://127.0.0.1:3000
# WORKER_TOKEN=<same random value configured for the application>
# EXECUTION_DIR=/absolute/path/to/executions
# REPOSITORY_ROOT=/absolute/path/to/repositories
# CODEX_AUTH_FILE=/absolute/path/to/subscription-codex-auth.json
# CLAUDE_CREDENTIALS_FILE=/absolute/path/to/subscription-claude-credentials.json
# DELIVERY_TOKEN=<optional GitHub token scoped to the selected repositories>
npm run worker
```

Connect a repository by pasting its GitHub URL or `owner/repository`. The worker clones it into `REPOSITORY_ROOT` and detects the default branch without invoking a model. Setup is a durable background run, independent of work items; the project overview shows its status and retry controls. Repositories need an initial commit and a default branch. The implementing agent runs the repository's own checks as it works, guided by its instructions (`AGENTS.md`), scripts and CI; the repository's CI on the pull request is the gate. The worker creates a separate clone per work item, mounts one writable repository, and copies only selected document revisions into its context. Use **Connect GitHub** in the project overview or Settings to authorize cloning and pull requests through GitHub CLI’s browser flow. Saved access is available only to trusted system operations, never the model invocation. `DELIVERY_TOKEN` remains an optional repository-scoped override.

The adapters accept Codex `auth.json` containing ChatGPT OAuth `tokens`, and Claude `.credentials.json` containing `claudeAiOauth`. API-key-only files are rejected. Use files from supported subscription logins, restrict them to the worker user, and never commit them. A paused run retains native session data, checkout, logs and handover. If the native session is gone, a fresh invocation uses the durable context. Quota exhaustion retries after an hour or on explicit resume, unless the role has a fallback, which is another subscription harness or model; there is no paid fallback. To renew credentials, stop the worker, update its source credential file and the affected per-item harness credential copy, then resume.

The workflow is plan chat → independent plan review, revised by the planner until it passes → owner approval → implementation → independent code review → draft pull request → CI → your review and merge on GitHub. A new work item starts from one sentence: the planner explores the repository read-only, asks questions with options, and keeps a live plan beside the chat, like plan mode in a terminal harness. When the planner needs nothing more from you, it sends the plan to an independent review, and the planner addresses the findings on its own. You are asked only to answer the planner's questions (including a finding that needs your decision) and to approve the reviewed plan. If the planner disputes a finding, or findings remain after the configured rounds, you settle them in the chat or approve anyway with acknowledgement. Anything you add restarts the loop. Only a commit the independent review passed is pushed. The pull request stays a draft while CI runs; a failed Actions job runs once more, then code review findings and CI failures share one bounded budget of automatic fixes, renewed each time you start implementation. A review that could not run stops for you instead. When CI is green the pull request becomes ready for your review, with a description of what changed and where to look, and the work item links it and any preview deployment. Merging it is the acceptance. Comments and requested changes on the pull request go back to the agent, and a conflict with upstream goes to the implementer to integrate. The workspace never merges, force-pushes or bypasses repository protections. A next milestone recorded in the plan becomes a draft when the work is merged; you decide whether to plan it or archive it.

Every failure (failed runs, repository setup, monitors, attention items) offers **Fix**, **Ask agent** and **Copy context**. **Fix** creates a work item carrying the captured evidence and starts planning. **Ask agent** opens a conversation with the evidence. In any conversation, ask the agent to "make this a work item" to get a linked draft, then **Plan** it, or **Implement directly** to skip planning for a small change. Implementation agents pause with a question instead of guessing; planners ask in the plan chat. Stopped work states its reason (usage limit, sign-in, interruption, review findings, a failed check) instead of a generic pause. Agents receive refreshed project diagnostics automatically. Development agents can read the same evidence through `GET /api/projects/:id/diagnostics`; see [agent interface direction](docs/agent-interface.md) and [repository agent instructions](AGENTS.md).

## Verification

```sh
npm run check
npm test
npm run test:operations
npm run build
npx playwright install chromium
npm run test:browser
```

Browser tests launch an isolated temporary workspace and use synthetic reports. They do not modify your local workspace data. See [verification and remaining acceptance checks](docs/verification.md) for evidence and limitations. Node 24 may print an experimental warning for its built-in SQLite module.

## Deployment handoff

Use [the Hetzner/Caddy deployment runbook](docs/deployment.md) for provisioning, GitHub authentication, updates, rollback, backups, and snapshot restoration. The snapshot tool verifies an available snapshot before deletion and requires an explicit restoration-rehearsal acknowledgment. It removes only the recorded server and its unassigned primary IPs. Snapshot restoration and subscription/container integration still require rehearsal on the target host.

See [architecture and trust boundaries](docs/architecture.md). This local delivery does not provision a server, configure DNS, register your existing production services, or complete a real GitHub delivery.
