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
    "{defaultProvider?,providers?,review?,automation?:{harness,model,effort},capacity?,automationsPaused?}",
  update_session:
    "{sessionId,readOnly:false,title?,model?,contextDocumentIds?}",
  allow_container_engine: "{projectId,allow:boolean}",
  promote_data_on_merge: "{projectId,promote:boolean}",
  save_project_data: "{sessionId}",
  reset_session_data: "{sessionId}",
  create_automation:
    "{projectId,name,trigger:{kind,filter?},schedule?:{cron,tz},action:{prompt,mode?,model?},grant:review_fix|draft_pr|merge_main,limits?,enabled?} (grants above build)",
  update_automation:
    "{automationId,name?,enabled?,trigger?,schedule?,action?:{prompt?,mode?,model?:{harness,model,effort}|null},grant?,limits?} (model:null restores the automation default; when the grant is above build)",
  enable_automation: "{automationId,enabled:true} (grant above build)",
  run_automation: "{automationId} (grant above build)",
  create_snippet:
    "{name,text} (when project or automation instructions already say {{name}})",
  update_snippet: "{snippetId,name?,text?} (when the snippet is in use)",
} as const;
