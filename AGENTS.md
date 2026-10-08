# Working on Hosted Agent Workbench

Use projects and persistent sessions as the domain. A session can discuss, experiment, implement, review, and deliver requested work without converting into another object. This is a clean rebuild with fresh storage and no migration/import/compatibility layer.

When investigating a running installation, inspect its own diagnostics before asking the owner to copy errors:

- Local hosting normally uses `http://localhost:3080`. Read `/api/state` and report only relevant project/session IDs, statuses, and execution metadata.
- Read `/api/projects/:id/diagnostics` or `/api/sessions/:id/diagnostics`. These bounded owner-authenticated views exclude infrastructure credentials and worker leases and redact common secret formats.
- Session agents read `/context/context.json`, selected repository `/repo`, attachments, and capability-authenticated session logs/evidence. Do not infer GitHub permissions from an anonymous 404 when the checkout is present.
- Preserve causal errors. A container or credential-helper execution failure is not evidence that the owner's GitHub account lacks permission.
- Never print `.env` files, raw provider/account credentials, worker tokens, native harness credential files, or SQLite metadata. Never mount application/worker/delivery credentials or the Docker socket in a development or agent container.
- UI and scoped agent tools must preserve the same project/session boundaries, single-writer permissions, and explicit delivery requests. Clear code-change requests authorize edits; exploratory questions and the read-only lock do not.
- Direct main delivery is intentionally low-friction: the owner wants to merge and push to GitHub `main` whenever they ask. A Build message that starts with "merge" and mentions main is an explicit request. Run checks, tests and independent review as best effort (a conflict-free integration may reuse a review or push without rerunning the test command), but do not add gates that stop an owner-requested merge.

Run `npm run build` and relevant `npm test` cases. When changing `web/` or UI-facing API behavior, run the related browser journeys with `npx playwright test -g "<keyword>"` (needs a current `dist/` from `npm run build`); run the full `npm run test:browser` suite (~35s) before merging to main. Browser tests use their own disposable data. For runtime or Git credential changes, run `npm run test:containers` against the installed agent image; `/tmp` is intentionally noexec and credential helpers must not execute temporary files. `npm run test:operations` covers retained trusted host lifecycle tooling.

Use the existing local launcher for this installation. Inspect active work before restart and stop the launcher cleanly so the worker stops before the application. Never start a duplicate worker or second application against the same database. Preserve runtime services across agent turns and interruption. Restoring code and resetting development database/cache data are separate owner actions.
