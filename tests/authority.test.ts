import test from "node:test";
import assert from "node:assert/strict";
import { effectiveOrigin, may, type Action } from "../server/authority.ts";
import type { Grant, Origin } from "../shared/types.ts";
import { Store, entity } from "../server/store.ts";
import type { Domain } from "../server/domain.ts";
import { connectionsHost } from "../server/connections-host.ts";

const automation = (grant: Grant): Origin => ({
  kind: "automation",
  automationId: "a",
  runId: "r",
  grant,
  depth: 1,
});
const workspace: Origin = { kind: "workspace", sessionId: "ws" };
const report: Origin = { kind: "report", workspaceSessionId: "ws" };
const actions: [string, Action][] = [
  ["edit", "edit"],
  ["review_fix", { deliver: "review_fix" }],
  ["draft_pr", { deliver: "draft_pr" }],
  ["merge_main", { deliver: "merge_main" }],
  ["resume_delivery", "resume_delivery"],
  ["request_report", "request_report"],
  ["propose", "propose"],
  ["promote_definition", "promote_definition"],
  ["start_session", "start_session"],
  // Connections: reading within access, and a write approved on its own.
  ["connection_read", "connection_read"],
  ["connection_write", "connection_write"],
  // The installation's own updates: no turn, whoever started it.
  ["host_updates", "host_updates"],
];
// Rows: who acts; columns follow `actions`. 1 = allowed.
const table: [string, Origin | undefined, number[]][] = [
  ["owner", undefined, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0]],
  ["workspace", workspace, [1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0]],
  ["report", report, [0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0]],
  ["automation read", automation("read"), [0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0]],
  [
    "automation build",
    automation("build"),
    [1, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 0],
  ],
  [
    "automation review_fix",
    automation("review_fix"),
    [1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0],
  ],
  [
    "automation draft_pr",
    automation("draft_pr"),
    [1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 0],
  ],
  [
    "automation merge_main",
    automation("merge_main"),
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0],
  ],
  // Delegated by a Workspace turn working for the run: its grant, and the
  // Workspace's rule that definitions are proposed.
  [
    "automation merge_main via the Workspace",
    { ...(automation("merge_main") as any), via: { sessionId: "ws" } },
    [1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0],
  ],
];

test("may() answers every action for every origin from one table", () => {
  for (const [who, origin, row] of table)
    actions.forEach(([name, action], i) => {
      const answer = may({ editable: true }, origin, action);
      if (row[i]) assert.equal(answer, true, `${who} may ${name}`);
      else assert.equal(typeof answer, "string", `${who} may not ${name}`);
    });
  // Edits also need an editable turn, whoever acts.
  assert.match(
    String(may({ editable: false }, undefined, "edit")),
    /Build turn/,
  );
  assert.match(
    String(may(undefined, report, { deliver: "draft_pr" })),
    /report-back turn can't/,
  );
  // The owner in Settings acts without a turn.
  assert.equal(may(undefined, undefined, "host_updates"), true);
  assert.equal(typeof may(undefined, workspace, "host_updates"), "string");
});

test("an automation's effective grant is the lower of its recorded and current grants, read once off", () => {
  const store = (a?: { enabled: boolean; grant: Grant }) =>
    ({
      get: () => (a ? { ...a, id: "a" } : undefined),
    }) as any;
  const grant = (s: any, g: Grant) =>
    (effectiveOrigin(s, automation(g)) as any).grant;
  assert.equal(
    grant(store({ enabled: true, grant: "merge_main" }), "draft_pr"),
    "draft_pr",
  );
  assert.equal(
    grant(store({ enabled: true, grant: "build" }), "merge_main"),
    "build",
  );
  assert.equal(
    grant(store({ enabled: false, grant: "merge_main" }), "merge_main"),
    "read",
  );
  assert.equal(grant(store(), "merge_main"), "read");
  assert.equal(effectiveOrigin(store(), workspace), workspace);
});

test("a write runs on its own only while its automation is on with a grant of at least build", () => {
  const store = new Store();
  const host = connectionsHost(store, {} as Domain);
  const put = (enabled: boolean, grant: Grant) =>
    store.put("automations", {
      ...entity("nightly"),
      ownerId: "owner",
      projectId: "garden",
      name: "Nightly",
      enabled,
      grant,
    } as any);
  const may = (automationId?: string) =>
    host.authority.mayWrite("owner", {
      projectId: "garden",
      ...(automationId && { automationId }),
    });
  // A project's turns are bounded by the grant's projects alone.
  assert.equal(may(), true);
  assert.match(String(may("nightly")), /deleted/);
  put(true, "build");
  assert.equal(may("nightly"), true);
  put(false, "build");
  assert.match(String(may("nightly")), /turned off/);
  put(true, "read");
  assert.match(String(may("nightly")), /may only read/);
  // Another owner's automation is no one's to name.
  assert.match(
    String(
      host.authority.mayWrite("someone-else", {
        projectId: "garden",
        automationId: "nightly",
      }),
    ),
    /deleted/,
  );
});
