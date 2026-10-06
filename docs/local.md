# Local operation

Use Node.js 24+, Docker, and the repository's launcher. `npm run local` runs the application on loopback without a worker. `npm run local:agents` checks Docker/image, and both subscription credential formats before starting the application and worker. Ctrl+C stops the worker first and saves paused execution state before closing SQLite. Do not start another app or worker against the same data/runtime directories.

`.env.local` is independent of `.env` and shell API keys. New profiles use:

| Path                                     | Purpose                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `.local/workbench-data/workbench.sqlite` | Projects, sessions, messages, evidence, delivery, and durable events                                                     |
| `.local/workbench-runtime/sessions`      | Separate checkouts, trusted Git history, persistent dependencies, runtime/agent homes, logs, and saved execution results |
| `.local/login/.codex/auth.json`          | Codex subscription login                                                                                                 |
| `.local/login/.claude/.credentials.json` | Claude subscription login                                                                                                |

The rebuilt installation uses fresh application/runtime directories. It has no migration, import, or compatibility layer. Keep previous data offline if it is still needed.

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

Open **http://localhost:3080**. Session preview hostnames under `.preview.localhost` use the same port and a separate browser origin. The authenticated worker gateway uses the next port. Its agent tools require an expiring capability scoped to one active execution. Local owner authentication trusts local processes; use the hosted OAuth configuration for remote access.

Connect GitHub in Settings for private clones and requested PR delivery. Public repositories clone anonymously. A configured `DELIVERY_TOKEN` is an optional trusted-worker override. No GitHub credential enters the checkout, runtime, terminal, or agent. The rebuild requires a fresh GitHub connection if older application storage held that connection.

## Development and backups

`npm run build`, `npm test`, and `npm run test:browser` check this application; browser tests use a separate disposable database. `npm run test:containers` uses disposable runtime storage and the installed image. `npm run dev` runs frontend/backend development with an independent `.env` profile copied from `.env.example`. The example uses frontend origin `http://localhost:5173`, backend/preview port 3082, worker port 3083, and separate development data/runtime storage. Vite reads the configured backend port for HTTP and WebSocket forwarding. Keep `APP_ORIGIN` set to the frontend origin so mutations and terminals pass origin checks. For development agent execution, configure a random worker token and provider credentials/models and run `npm run worker` with this same profile. Never point development services at the launcher's active storage.

For a consistent backup, stop the launcher, stop/snapshot persistent session containers and Docker volumes, and protect `.env.local`, the data/runtime directories, subscription login homes, and backing-service data. Restoring code checkpoints does not restore database volumes. Never run a restored worker beside the original one.

## Workbench controls

Enter sends a chat message; Shift+Enter or Ctrl+Enter inserts a newline. Text composition does not submit unfinished input. From outside text fields, ⌘/Ctrl+Enter opens a new session. ⌘/Ctrl+K toggles the session switcher; Escape closes it, arrow keys move the highlighted result, and Enter opens it. Opening the switcher focuses its search field.

Session model selections apply immediately to subsequent turns; Settings and new-session forms retain their Save/Start actions. The read-only lock is a separate persistent permission, available only under **Context → Advanced settings**. It blocks code changes, manual editing, and delivery across clients until unlocked. Drag the vertical divider left or right to resize the workbench; its arrow keys also adjust the split. The sidebar panel icon switches between full navigation and a compact rail. Sidebar mode and each session’s panel split persist across reloads.

The composer and new-session prompt offer Plan/Build modes. Shift+Tab while the prompt is focused switches mode without losing the draft. Plan keeps the next turn read-only; Build permits implementation and preserves explicit review/PR requests. Build is the initial default, and the chosen mode is retained per session in this browser. The separate session read-only lock takes precedence. These controls preserve conversation context.

The sidebar **Quota** control displays Codex’s account-wide remaining allowance and opens five-hour/weekly bars with local reset times. The trusted worker reads the supported Codex app-server account RPC about every two minutes; it does not start a model turn. Quota includes activity outside this workbench. Failed refreshes keep and label the previous snapshot; after a reset time the display waits for a fresh report instead of assuming 100%. Other provider windows keep their reported durations. Claude quota is currently unavailable through the hosted harness and is labelled accordingly.

Files hides ignored build output and dependencies by default; use Find a file or Show ignored files when needed. Release returns control and continues the turn interrupted for that handoff or queued follow-ups.

For a compiled application without a watcher, declare `refresh` in the environment definition as the command that rebuilds its executable. It runs after source edits, restarts only the application, and reloads the embedded preview. **Reload preview** reloads the browser page. **Preview actions → Rebuild preview** forces a build and server restart, for example to retry a failed build or pick up terminal changes. Keep generated files and development data in ignored paths. `test` remains the configured full-suite command; `testOnTurn: true` opts into running it after every changed agent turn. Otherwise ordinary turns use agent-selected targeted validation, while changed repair turns retain the configured suite.
