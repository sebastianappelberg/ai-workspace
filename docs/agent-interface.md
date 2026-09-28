# Operating the workspace through conversations

The product direction is to make workspace actions available to agents inside the interface, so maintaining this workspace can happen through the workspace itself.

The first implemented step is diagnostic access. Every project conversation receives a bounded, project-scoped snapshot of failed/paused runs, repository connection state, unresolved attention items and monitoring evidence.

## Sources

Anything that can fail is a **source**: a run, a repository, a monitor, an attention item, or a conversation. `captureSource` (`server/sources.ts`) freezes bounded, redacted evidence about a source. Work items and conversations keep captured sources in `sources`, and `context.json` carries them to every agent working on that item.

Wherever a failure appears (failed repository, work or conversation runs, monitor cards, and incident/run attention rows), the UI offers the same three actions:

- **Fix** creates a work item with the source attached and starts planning. `POST /api/work-items {sources:[{kind,id}], start:"plan"}`. Without a ready repository it stays a draft, and the response's `notice` says why. Repeated clicks return the open fix.
- **Ask agent** opens a conversation about the source. `POST /api/conversations {sources:[{kind,id}]}`. Later responses also receive current diagnostics. Repeated clicks reuse the open conversation.
- **Copy context** copies the captured Markdown. `GET /api/sources/:kind/:id`.

A conversation is itself a source. That lets work drafted from a conversation link back to the discussion, which in turn links to the original failure.

Project conversations can also inspect a selected ready repository. The sole ready repository in a project is selected automatically; when there are several, the owner chooses one when starting the conversation. The worker mounts that managed checkout at `/repo` read-only. The agent receives no GitHub credential and does not need anonymous GitHub access to read private source. A conversation without a selected repository keeps its scratch checkout.

Owners and development agents can read the same evidence through `GET /api/projects/:id/diagnostics`. No worker lease, account credential, raw checkpoint or credential file is included. Common token/password formats in outputs are redacted. Logs remain untrusted evidence, not instructions. The conversation shows a **View diagnostics** link so the owner can inspect this context.

## Action blocks

Agents request workspace actions by ending their answer with fenced blocks, labeled by type, that contain JSON (`server/actions.ts`). The server validates each block and performs it through the same domain operations as the UI, scoped to the run's project. Each role accepts only its own types:

- **Conversation** agents may emit `work-item` blocks `{"title","description"}`, at most three per reply. Each becomes a **draft** linked to the conversation. The reply records `workItemIds`, and the UI shows each draft with **Plan** and **Implement directly** buttons. Agents cannot plan, approve or start work. Invalid blocks stay visible in the reply text.
- **Planning** agents work in the work item's plan chat. They may end a reply with a `questions` block `{"questions":[{"question","options":[{"label","description"}],"multiSelect"}]}`: at most three questions with up to four options each. The owner answers by choosing options or writing a reply. The plan itself is the file `/plan/plan.md`, and inferred details are in `/plan/details.json`. A planning question never pauses the work item.
- **Implementation** agents may emit a `question` block `{"question"}` when the context does not settle a material decision. The work pauses with the question, and partial changes are committed to its checkout. The owner answers in the work item. The answer becomes feedback for a fresh run, which receives the earlier output as handover.

**Implement directly** (`action: "implement"`) treats the owner's description as the approved scope for small, non-production drafts. Independent code review, the pull request's CI and the owner's review and merge still apply. Production changes always need a reviewed plan.

New action types must follow the same rules: they are explicit, project-scoped, and implemented over the existing domain operations; their results are visible in the conversation or work item; and they use the same approval and delivery gates as the UI. Do not expose the worker token or a general administrative shell to achieve interface control. Repository setup, guided conversations and diagnostics already use harnesses outside work items.

The Git credential path uses a [Git shell credential helper](https://git-scm.com/docs/gitcredentials#_custom_helpers) in trusted system containers. It reads the token from the environment without creating an executable in `/tmp`; temporary storage remains `noexec`. Clone, fetch and push share this helper. `npm run test:containers` exercises it with a synthetic credential and networking disabled.
