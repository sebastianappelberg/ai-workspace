// The inbox's merged list: pages of any offset, across providers whose own
// pages are capped, and a waiting count that isn't.
import test from "node:test";
import assert from "node:assert/strict";
import { createApprovals } from "../server/approvals.ts";
import {
  approvalPage,
  approvalPageMax,
  type ApprovalProvider,
  type ApprovalView,
} from "../contract/approvals.ts";

const owner = "owner";
const start = Date.now() - 3600_000;
function provider(
  name: ApprovalView["provider"],
  count: number,
  at: (i: number) => number,
): ApprovalProvider & { calls: number } {
  const all: ApprovalView[] = Array.from({ length: count }, (_, i) => ({
    id: `${name}-${i}`,
    provider: name,
    kind: "action",
    title: `${name} ${i}`,
    status: "pending",
    needs: "apply",
    items: [],
    opens: { kind: "operations", projectId: "p" },
    createdAt: new Date(start + at(i) * 1000).toISOString(),
  }));
  const p = {
    calls: 0,
    list(_: string, filter = {}) {
      p.calls++;
      return approvalPage(all, filter);
    },
    get: (_: string, id: string) => all.find((a) => a.id === id),
    discard(): ApprovalView {
      throw new Error("unused");
    },
  };
  return p;
}

test("the inbox pages past each provider's page limit, and counts every waiting approval", () => {
  // 250 and 150, interleaved in time: even seconds and odd ones.
  const workspace = provider("workspace", 250, (i) => i * 2);
  const connections = provider("connections", 150, (i) => i * 2 + 1);
  const approvals = createApprovals([workspace, connections]);
  const ids = (page: ApprovalView[]) => page.map((a) => a.id);
  const everything = [
    ...Array.from({ length: 250 }, (_, i) => ({
      id: `workspace-${i}`,
      t: i * 2,
    })),
    ...Array.from({ length: 150 }, (_, i) => ({
      id: `connections-${i}`,
      t: i * 2 + 1,
    })),
  ]
    .sort((a, b) => b.t - a.t)
    .map((a) => a.id);
  assert.ok(everything.length > approvalPageMax);

  // Paging through all of it, 50 at a time, gives each approval once, in order.
  const seen: string[] = [];
  for (let offset = 0; ; offset += 50) {
    const page = approvals.list(owner, { status: "open", offset, limit: 50 });
    seen.push(...ids(page));
    if (page.length < 50) break;
  }
  assert.deepEqual(seen, everything);
  // Pages beyond 200 aren't empty: the oldest are the workspace's alone.
  assert.deepEqual(
    ids(approvals.list(owner, { status: "open", offset: 300, limit: 100 })),
    everything.slice(300, 400),
  );
  assert.deepEqual(
    ids(approvals.list(owner, { offset: "390", limit: "100" })),
    everything.slice(390),
  );
  // A single provider past its limit too.
  const alone = createApprovals([provider("workspace", 250, (i) => i)]);
  assert.equal(
    alone.list(owner, { status: "open", offset: 200, limit: 50 }).length,
    50,
  );
  assert.equal(
    alone.list(owner, { status: "open", offset: 240, limit: 50 }).length,
    10,
  );

  // The count isn't capped at a page.
  assert.equal(approvals.waiting(owner), 400);
  assert.equal(alone.waiting(owner), 250);
  // A provider whose page ends short isn't asked again.
  const few = provider("connections", 3, (i) => i);
  createApprovals([few]).waiting(owner);
  assert.equal(few.calls, 1);
});
