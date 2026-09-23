# Working on AI Workspace

When debugging a running workspace, inspect its own diagnostics before asking the user to copy errors.

- Local hosting normally uses `http://localhost:3080`. Read `/api/state` to identify the affected project and run; limit tool output to the relevant IDs/statuses rather than dumping the whole workspace.
- Read `GET /api/projects/:id/diagnostics` for recent failed/paused runs, model/run metadata, repository setup state, attention items and monitoring evidence. This owner-authenticated endpoint excludes credentials and worker leases and redacts common secret formats from logs.
- In the UI, **Ask agent** beside a failed repository or work run creates a project conversation with a captured diagnostic snapshot. Conversation agents also receive refreshed project diagnostics in their selected context.
- For repository questions in a project conversation, inspect `/context/context.json` and the selected read-only checkout at `/repo`. A project with one ready repository selects it automatically; with several repositories, select one when creating the conversation. Do not infer GitHub permissions from an anonymous 404 when the checkout is available locally.
- Distinguish a workspace/container failure from GitHub or model authorization. Preserve the causal error; for example, an askpass execution error is not evidence that the user's GitHub account lacks permission.
- Do not print `.env` files, raw account credentials, worker tokens, native harness credential files or the SQLite `meta` table. Never give an agent container the application/worker credential or Docker socket.
- Agent conversations currently investigate and propose fixes. They cannot operate every UI action. Any future agent command interface must call the same domain operations and preserve existing project boundaries and approval gates.

Use `npm run build` and relevant tests. `npm test` uses fixtures; `npm run test:browser` starts its own disposable workspace. For changes to Git credential handling, also run `npm run test:containers` against the installed agent image: `/tmp` is intentionally mounted `noexec`. Credential helpers must not rely on executing temporary files.

Use the existing local launcher when testing this installation. Check for active work before restarting; shut down the launcher cleanly so it stops the worker before the application. Do not start a duplicate worker or a second app against the same database.
