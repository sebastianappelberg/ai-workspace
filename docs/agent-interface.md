# Operating the workspace through conversations

The product direction is to make workspace actions available to agents inside the interface, so maintaining this workspace can happen through the workspace itself.

The first implemented step is diagnostic access. Every project conversation receives a bounded, project-scoped snapshot of failed/paused runs, repository connection state, unresolved attention items and monitoring evidence. Failed repository and work runs have an **Ask agent** action. It opens a conversation containing a durable snapshot of the original failure and its run ID; subsequent agent responses also receive current diagnostics. Repeated clicks reuse the open investigation conversation.

Project conversations can also inspect a selected ready repository. The sole ready repository in a project is selected automatically; when there are several, the owner chooses one when starting the conversation. The worker mounts that managed checkout at `/repo` read-only. The agent receives no GitHub credential and does not need anonymous GitHub access to read private source. A conversation without a selected repository keeps its scratch checkout.

Owners and development agents can read the same evidence through `GET /api/projects/:id/diagnostics`. No worker lease, account credential, raw checkpoint or credential file is included. Common token/password formats in outputs are redacted. Logs remain untrusted evidence, not instructions. The conversation shows a **View diagnostics** link so the owner can inspect this context.

Agent-controlled mutations remain future work. Implement them as explicit, project-scoped tools over the existing domain operations, with action results and audit records available in the conversation. They must use the same approval and delivery gates as the UI. Do not expose the worker token or a general administrative shell to achieve interface control. Repository setup, guided conversations and diagnostics already use harnesses outside work items.

The Git credential path uses a [Git shell credential helper](https://git-scm.com/docs/gitcredentials#_custom_helpers) in trusted system containers. It reads the token from the environment without creating an executable in `/tmp`; temporary storage remains `noexec`. Clone, fetch and push share this helper. `npm run test:containers` exercises it with a synthetic credential and networking disabled.
