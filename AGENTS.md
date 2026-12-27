# Working on Hosted Agent Workbench

Use projects and persistent sessions as the domain. Give every project equal treatment: capabilities belong in generic environment definitions or ordinary product code, never repository-specific worker/runtime behavior.

## Setup

On a fresh clone, follow [the setup guide](docs/setup.md) for local or hosted installation. Check local readiness with `npm run local:doctor`, and check hosted server readiness without making changes using `sudo bash deploy/install.sh --check --app <app-host> --preview <preview-host>` (or `python3 scripts/launch.py install --host … --check`).

## Correctness

- SQLite owns durable work state; workers keep only rebuildable state. Use forward-only `server/migrations.ts` for stored-data changes, preserving transactional steps, pre-migration backups and refusal of newer data.
- Long work uses the fenced leases in `server/leases.ts`; persist progress between steps in `server/turn.ts`. Keep delivery transitions in `server/delivery-machine.ts` and default-branch following at safe claim points in `server/follow-machine.ts`.
- A main merge publishes only reviewed code, or a reviewed change that merged cleanly and unchanged onto a newer main and passed the project's tests there ([keeping a review](docs/architecture.md#keeping-a-review)); the owner accepted this instead of a second review.
- Define application/worker calls and agent tools in `server/protocol.ts`. Operations' external calls and platform credentials belong to `runner/`, through `contract/runner-protocol.ts`.
- Each integration is one folder, `integrations/<id>/`, with a description and an adapter; the runner imports only `contract/` and the adapters' registry. Core code reads descriptions and asks for integrations by profile or capability, never by id (`tests/integrations.test.ts`).
- Preserve module boundaries in `tests/boundaries.test.ts`; register new modules rather than bypassing checks. Shared contracts stay independent of application code. Access connections through `server/connections/index.ts` and their host through `ports.ts`.
- Keep authority in `may()` (`server/authority.ts`) and Workspace mutations in `server/actions.ts`. Preserve session/writer boundaries, read-only turns, delegated grants, read/propose-only Workspace report-back turns, sub-sessions held to their parent's authority and owner-only settings/data actions.
- Define UI colors in `shared/theme.ts` for light/dark; use `var(--name)`.

When changing these mechanisms, read the relevant [architecture](docs/architecture.md) section.

## Operation

Inspect scoped diagnostics/logs before asking the owner for errors. Local hosts use `npm run -s local:api -- /api/state`, then project/session diagnostics. Preserve causal errors; an anonymous GitHub 404 does not establish missing permissions. Never expose secrets, credential files or SQLite metadata, or mount infrastructure credentials/the host Docker socket in development/agent containers.

Use the existing launcher; inspect active work before restarting. Preserve services across turns. Code restore, data reset and saving project data are separate actions. Follow [local operation](docs/local.md).

## Validation

For code changes run `npm run verify` (build and unit tests), plus the relevant checks below. Run one file with `node --import tsx --test tests/<name>.test.ts`; full suite: `npm test`. Add meaningful regression coverage and report actual results or unavailable checks. Inside a workbench session, run single test files while working and use the `validate` operation for the final full run instead of `npm run verify`, with the launcher rule below. Don't change code afterwards: a check after the turn, if one runs, then reuses its pass, except during an unfinished integration merge.

- UI/UI-facing API: build, then `npx playwright test -g "<keyword>"`. Keep journeys independent with fresh seeded data. Attempt `npm run test:browser` for main delivery, preserving the owner's best-effort policy.
- Runtime/Git credentials: `npm run test:containers` against the installed agent image. Runtime/agent `/tmp` is executable; credential-only `/tmp` is noexec.
- Trusted host lifecycle: `npm run test:operations`.
- Launcher tests (`tests/launcher-*.test.ts`, grouped by that name) are slow: `npm run test:launcher` runs only them and `npm run verify:unit` everything else in `verify`; `npm run verify` and `npm test`, as CI runs them, include both groups. The workbench project runs `verify:unit` after each turn that changes code, and `test:launcher` once per delivery, after its review and before publication (`testBeforeMerge`). If you change the launcher (`scripts/local.ts`, `server/local.ts`), its supervisor (`server/supervisor.ts`) or its updates, run `npm run test:launcher` yourself while working: no check after your turn does.

## Working inside a workbench session

The rules below apply when running as an agent inside a Hosted Agent Workbench session (ignore them when working from a standalone checkout):

- Inspect scoped diagnostics/logs with session capability tools before asking the owner for errors.
- Hosted-agent behavior and trusted publication are described in the [agent interface](docs/agent-interface.md).
- Honor explicit delivery requests through the trusted flow without extra approval gates.

### Review bar

Only what a change introduces can block its delivery: an introduced P0 or P1. A pre-existing item never blocks, P0 included; reviewers still report it for the owner. Behaving no worse than the base is not introduced unless it is the case the owner asked to fix. Aim for the simplest correct implementation within the owner's request, redesigning the change when warranted. Credential masking in review and diagnostic text is best-effort defence in depth: a missed credential format is P2 hardening, and P0 only when a change adds a new place that stores or publishes text without the existing redaction. See `reviewInstruction` in `server/turn-context.ts` and `blocks` in `shared/review.ts`.
