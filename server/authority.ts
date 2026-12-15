// Authority: what a piece of work may do, derived from who started it and
// never stored. One table for every check the workbench makes on behalf of
// the owner, the Workspace, report-back turns and automations; the agent
// prompts describe the same table.
import type { Automation, Execution, Grant, Origin } from "../shared/types.ts";
import { grants } from "../shared/types.ts";

export type DeliveryMode = "draft_pr" | "merge_main" | "review_fix";
export type Action =
  | "edit"
  | { deliver: DeliveryMode }
  | "resume_delivery"
  | "request_report"
  | "propose"
  | "promote_definition"
  | "start_session"
  /** Reading a connection, within access: changes nothing. */
  | "connection_read"
  /**
   * Having a connection write approved with no passkey, when an access
   * grant lets it run on its own. Proposing one is `propose`.
   */
  | "connection_write"
  /** Changing what the installation itself follows and when it updates. */
  | "host_updates";

/** A delivery control an agent uses on another session. */
export type SessionDelivery =
  "open_draft_pr" | "merge_main" | "review_fix" | "retry_review";
/** The delivery each control asks for, which its grant must allow. */
export const sessionDeliveryMode: Record<SessionDelivery, DeliveryMode> = {
  open_draft_pr: "draft_pr",
  merge_main: "merge_main",
  review_fix: "review_fix",
  retry_review: "draft_pr",
};

const delegatedDefinition =
  "Definitions delegated by the Workspace stay in the session; promoting them needs the owner's Apply";
const atLeast = (grant: Grant, needed: Grant) =>
  grants.indexOf(grant) >= grants.indexOf(needed);
const deliveryGrant: Record<DeliveryMode, Grant> = {
  review_fix: "review_fix",
  draft_pr: "draft_pr",
  merge_main: "merge_main",
};
const grantNames: Record<Grant, string> = {
  read: "read only",
  build: "build",
  review_fix: "review and fix",
  draft_pr: "draft PRs",
  merge_main: "merges to main",
};

/**
 * Whether work may take an action: `true`, or why not. `execution` is the
 * acting turn when there is one (its `editable` already reflects the mode and
 * the read-only lock); `origin` is who it acts for, with an automation's
 * effective grant (see `effectiveOrigin`).
 */
export function may(
  execution: Pick<Execution, "editable"> | undefined,
  origin: Origin | undefined,
  action: Action,
): true | string {
  if (action === "edit" && execution && !execution.editable)
    return "This turn can't edit: it needs a Build turn without the read-only lock";
  // Only the owner, in Settings: no turn may, not even one the owner started.
  if (action === "host_updates")
    return execution || origin
      ? "Only the owner can change how the workbench updates, in Settings → System"
      : true;
  // Reads change nothing: every origin may, within what access covers.
  if (action === "connection_read") return true;
  switch (origin?.kind) {
    case undefined:
      return true;
    case "report":
      // It reacts to other sessions' untrusted output: read and propose only.
      if (action === "propose") return true;
      if (action === "request_report")
        return "A report-back turn can't request further reports";
      if (action === "connection_write")
        return "A report-back turn's writes always wait for the owner's passkey";
      if (typeof action === "object")
        return "A report-back turn can't deliver; tell the owner and let them ask for it";
      if (action === "resume_delivery")
        return "A report-back turn can't continue a delivery; tell the owner and let them ask for it";
      return "A report-back turn can't start work or deliver; it can only read and propose";
    case "workspace":
      // Delivered for the owner's own request in the Workspace turn that
      // asked; definition changes stay in the session and are proposed.
      if (action === "promote_definition") return delegatedDefinition;
      return true;
    case "automation": {
      const grant = origin.grant;
      if (action === "propose") return true;
      // Delegated through a Workspace session: its definitions are proposed
      // there, as any Workspace delegation's are.
      if (action === "promote_definition" && origin.via)
        return delegatedDefinition;
      if (typeof action === "string" && action !== "resume_delivery")
        return atLeast(grant, "build")
          ? true
          : `This automation may only read (its grant is ${grantNames[grant]})`;
      const needed =
        action === "resume_delivery"
          ? "review_fix"
          : deliveryGrant[action.deliver];
      return atLeast(grant, needed)
        ? true
        : `This automation's grant (${grantNames[grant]}) doesn't allow ${grantNames[needed]}`;
    }
  }
}

/**
 * Who work acts for, without the report-back requests it carried: what work
 * started or reported on its behalf inherits, so it never asks for reports
 * of its own.
 */
export function authorityOf(origin: Origin | undefined): Origin | undefined {
  if (origin?.kind === "workspace")
    return {
      kind: "workspace",
      sessionId: origin.sessionId,
      ...(origin.executionId && { executionId: origin.executionId }),
    };
  if (origin?.kind === "automation" && origin.via)
    return {
      ...origin,
      via: {
        sessionId: origin.via.sessionId,
        ...(origin.via.executionId && { executionId: origin.via.executionId }),
      },
    };
  return origin;
}

/** The lower of two grants. */
export const lowerGrant = (a: Grant, b: Grant): Grant =>
  atLeast(a, b) ? b : a;

/**
 * An origin as it stands now: an automation's run is held to the lower of the
 * grant it started with and the automation's current one, and to read only
 * once the automation is disabled or deleted, so lowering or disabling it
 * takes effect on runs in progress.
 */
export function effectiveOrigin<T extends Origin | undefined>(
  store: {
    get(
      kind: "automations",
      id: string,
    ): Pick<Automation, "enabled" | "grant"> | undefined;
  },
  origin: T,
): T {
  if (origin?.kind !== "automation") return origin;
  const automation = store.get("automations", origin.automationId);
  const current: Grant = automation?.enabled ? automation.grant : "read";
  return { ...origin, grant: lowerGrant(origin.grant, current) } as T;
}

/** What an agent working for this origin is told it may do. */
export function authoritySentence(origin: Origin | undefined): string {
  switch (origin?.kind) {
    case undefined:
      return "";
    case "report":
      return "This is an automatic report-back turn: only read, summarize and publish proposals. Do not start, message, resume or deliver sessions; an owner's new Build request starts further work.";
    case "workspace":
      return "";
    case "automation": {
      const allowed = grants.filter(
        (g) => g !== "read" && atLeast(origin.grant, g),
      );
      return `This turn is an automation's run, not a message from the owner: the owner wrote its instructions, and it may ${allowed.length ? `go as far as ${grantNames[origin.grant]}` : "only read and report"}. The workbench requests any delivery after the turn succeeds; never ask for one in your reply. If you need the owner, end with a question.`;
    }
  }
}
