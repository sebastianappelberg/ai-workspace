// The owner's approvals, checked for every adapter before a write runs. The
// runner rebuilds the statement the passkey signed from the job it's about to
// run, so an item, input, address or key changed after signing fails, and the
// used list keeps an approval from running twice.
import { createHash } from "node:crypto";
import { approveStatement, canonicalJson } from "../contract/approvals.ts";
import type { JobApproval } from "../contract/runner-protocol.ts";

/** The SHA-256 of an item's input in canonical JSON, as the browser signs it. */
export const inputHash = (input: Record<string, unknown>) =>
  createHash("sha256").update(canonicalJson(input)).digest("base64url");
/** The statement as it would have to have been signed for this job. */
export const statementOf = (a: JobApproval) =>
  approveStatement({
    approvalId: a.id,
    kind: a.kind,
    connectionId: a.connectionId,
    resourceId: a.resourceId,
    ...(a.address && { address: a.address }),
    items: a.items.map((item) => ({
      index: item.index,
      operation: item.operation,
      hash: inputHash(item.input),
    })),
    ...(a.sealKey && { sealKey: a.sealKey }),
    expiresAt: a.expiresAt,
  });
/** A checked approval: what the adapter may run, and whether it's resuming. */
export type Approved = JobApproval & { state: "start" | "resume" };
