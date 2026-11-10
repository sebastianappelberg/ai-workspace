// What a workspace session's agent may do, shared by its prompt and the UI.
export const workspaceLimits = { writes: 10, sessions: 5 };
/** Owner-only changes the agent proposes; the owner applies them from the artifact. */
export const proposalMime = "application/vnd.workbench.action+json";
export const proposalFormat = "workbench-action/2";
export const proposalActions = {
  create_project:
    "{name,instructions?,documents?,repositories?,definition?,newRepository?:{name,description?,private?} (creates a GitHub repository on the connected account, private unless private:false; not with repositories)}",
  update_project:
    "{projectId,name?,instructions?,documents?,repositories?,definition? (partial fields preserve omitted values),removeDefinitionFields?:[field]}",
  update_settings:
    "{defaultProvider?,providers?,review?,capacity?,fixFailedUpdates?}",
  update_session:
    "{sessionId,readOnly:false,title?,model?,contextDocumentIds?}",
  allow_container_engine: "{projectId,allow:boolean}",
  promote_data_on_merge: "{projectId,promote:boolean}",
  save_project_data: "{sessionId}",
  reset_session_data: "{sessionId}",
} as const;
