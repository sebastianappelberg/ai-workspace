// The owner's approvals inbox: every proposal waiting for them, from each
// provider, as one list. Providers keep their own records and their own way of
// applying; this only merges their lists by time and finds who owns an id.
import { z } from "zod";
import {
  approvalAt,
  approvalPageMax,
  type ApprovalFilter,
  type ApprovalProvider,
  type ApprovalView,
} from "../contract/approvals.ts";
import { ensure } from "../contract/errors.ts";

export const approvalFilterSchema = z.object({
  status: z.enum(["open", "decided"]).optional(),
  projectId: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

/**
 * A provider's newest `count` approvals matching the filter (all of them for
 * Infinity), read page by page, since one page holds at most `approvalPageMax`.
 */
function newest(
  provider: ApprovalProvider,
  owner: string,
  filter: ApprovalFilter,
  count: number,
) {
  const out: ApprovalView[] = [];
  while (out.length < count) {
    const limit = Math.min(approvalPageMax, count - out.length);
    const page = provider.list(owner, { ...filter, offset: out.length, limit });
    out.push(...page);
    if (page.length < limit) break;
  }
  return out;
}

export type Approvals = ReturnType<typeof createApprovals>;
export function createApprovals(providers: ApprovalProvider[]) {
  function list(owner: string, raw: unknown = {}): ApprovalView[] {
    const filter: ApprovalFilter = approvalFilterSchema.parse(raw);
    const { offset = 0, limit = 50 } = filter;
    // Each provider's newest `offset + limit` hold the merged page.
    return providers
      .flatMap((p) => newest(p, owner, filter, offset + limit))
      .sort((a, b) => approvalAt(b).localeCompare(approvalAt(a)))
      .slice(offset, offset + limit);
  }
  function find(owner: string, id: string) {
    for (const provider of providers) {
      const approval = provider.get(owner, id);
      if (approval) return { provider, approval };
    }
  }
  return {
    list,
    get(owner: string, id: string) {
      const found = find(owner, id);
      ensure(found, "Approval not found", 404);
      return found.approval;
    },
    discard(owner: string, id: string) {
      const found = find(owner, id);
      ensure(found, "Approval not found", 404);
      return found.provider.discard(owner, id);
    },
    /** How many wait for the owner, for the inbox's count. */
    waiting(owner: string) {
      return providers
        .flatMap((p) => newest(p, owner, { status: "open" }, Infinity))
        .filter((a) => a.status === "pending").length;
    },
  };
}
