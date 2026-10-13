// What a workspace session's agent may do, shared by its prompt and the UI.
export const workspaceLimits = { writes: 10, sessions: 5 };
/** Owner-only changes the agent proposes; the owner applies them from the artifact. */
export const proposalMime = "application/vnd.workbench.action+json";
export const proposalFormat = "workbench-action/1";
export const proposalActions = {
  allow_container_engine: "{projectId,allow:boolean}",
  promote_data_on_merge: "{projectId,promote:boolean}",
  save_project_data: "{sessionId}",
  reset_session_data: "{sessionId}",
} as const;
export type ProposalAction = keyof typeof proposalActions;
