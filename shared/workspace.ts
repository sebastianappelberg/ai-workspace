// What a workspace session's agent may do, shared by its prompt and the UI.
export const workspaceLimits = { writes: 10, sessions: 5 };
/** Owner-only changes the agent proposes; the owner applies them from the artifact. */
export const proposalMime = "application/vnd.workbench.action+json";
export const proposalFormat = "workbench-action/2";
export const proposalActions = {
  create_project:
    "{name,instructions?,documents?,sources?,definition?,newRepository?:{name,description?,private?} (creates a GitHub repository on the connected account, private unless private:false; not with sources)}",
  update_project:
    "{projectId,name?,instructions?,documents?,sources?,definition? (partial fields preserve omitted values),removeDefinitionFields?:[field]}",
  update_settings:
    "{defaultProvider?,balanceProviders? (new sessions and their reviewers use the provider with the most quota to spare; turn it off to always use defaultProvider),providers?,review?,automation?:{harness,model,effort},capacity?,automationsPaused?}",
  update_session:
    "{sessionId,readOnly:false,title?,model?,reviewModel? (null lets its next review pick one),contextDocumentIds?}",
  allow_container_engine: "{projectId,allow:boolean}",
  promote_data_on_merge: "{projectId,promote:boolean}",
  save_project_data: "{sessionId}",
  reset_session_data: "{sessionId}",
  create_automation:
    "{projectId,name,trigger:{kind,filter?},schedule?:{cron,tz},action:{prompt,mode?,model?},grant?,limits?,enabled?} (grants above build, or any grant in the Workspace)",
  update_automation:
    "{automationId,name?,enabled?,trigger?,schedule?,action?:{prompt?,mode?,model?:{harness,model,effort}|null},grant?,limits?} (model:null restores the automation default; when the grant is above build, or one of the Workspace's)",
  enable_automation:
    "{automationId,enabled} (on: grant above build or one of the Workspace's; off: the built-in)",
  run_automation:
    "{automationId} (grant above build, or one of the Workspace's)",
  delete_automation:
    "{automationId} (one of the Workspace's that access names)",
  create_snippet:
    "{name,text} (when project or automation instructions already say {{name}})",
  update_snippet: "{snippetId,name?,text?} (when the snippet is in use)",
} as const;
