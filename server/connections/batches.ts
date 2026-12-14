// Decisions on queue items, and the passkeys that approve them. The application
// keeps the records and checks what it can; the runner checks the owner's
// passkey over exactly what it would send before sending anything, so a batch
// the application alone marked approved never runs.
import { credentialFor, projectResources } from "./links.ts";
import { z } from "zod";
import { DomainError, ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { entity, now, projectOf, type Ports } from "./ports.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "../leases.ts";
import type { OperationsData } from "./data.ts";
import { identityOf, targetOf } from "./catalogues.ts";
import { describe } from "../../integrations/index.ts";
import { jobId, type Leased } from "./job-types.ts";
import type { ProjectOperations } from "./project-operations.ts";
import {
  inputProblems,
  isX25519,
  sealedHeader,
  sealThumbprint,
  writeBodyBytes,
} from "../../docs/operations/check.mjs";
import {
  passkeyAssertionSchema,
  passkeyRegistrationSchema,
  type JobOf,
  type JobAccess,
} from "../../contract/runner-protocol.ts";
import {
  approvalLifetimeMs,
  canonicalJson,
  proposalLifetimeMs,
  type PasskeyView,
} from "../../contract/approvals.ts";
import type { HostOrigin } from "../../contract/records.ts";
import {
  accessCovers,
  type AccessAsk,
  type AccessPrincipal,
} from "../../contract/access.ts";
import { automaticProblem, type ConnectionAccess } from "./access.ts";
import {
  approvalItemsMax,
  connectionApprovalView,
  decisionInput,
  destinationOf,
  itemOperation,
  writeItemsMax,
  writeInputsBytes,
  sealedOutputMs,
  type ConnectionApprovalStatus,
  type ConnectionApproval,
  type ConnectionApprovalItem,
  type PasskeyRequest,
} from "../../contract/operations.ts";

const reason = z.string().trim().max(500);
export const batchProposalSchema = z
  .object({
    resourceId: z.string().max(100).optional(),
    queue: z.string().min(1).max(64),
    items: z
      .array(
        z
          .object({
            itemId: z.string().min(1).max(200),
            action: z.string().min(1).max(64),
            reason: reason.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(approvalItemsMax),
    requestId: z.string().min(1).max(100),
  })
  .strict();
/** Writes to one app's operations; secret fields are left for the owner. */
export const operationsProposalSchema = z
  .object({
    resourceId: z.string().max(100).optional(),
    items: z
      .array(
        z
          .object({
            operation: z.string().min(1).max(64),
            input: z.record(z.string(), z.unknown()).default({}),
            reason: reason.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(writeItemsMax),
    requestId: z.string().min(1).max(100),
  })
  .strict();
const expiry = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Invalid expiry");
export const batchApplySchema = z.object({
  expiresAt: expiry,
  assertion: passkeyAssertionSchema,
  /** Each item's input exactly as the browser built and signed it; null if left. */
  inputs: z
    .array(z.record(z.string(), z.unknown()).nullable())
    .max(approvalItemsMax)
    .optional(),
  /** The thumbprint of the app's sealing key, when secrets were sealed. */
  sealKey: z
    .string()
    .regex(/^[\w-]{43}$/)
    .optional(),
});
export const passkeyRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("register"),
    requestId: z.string().uuid(),
    expiresAt: expiry,
    name: z.string().trim().min(1).max(100),
    registration: passkeyRegistrationSchema,
    assertion: passkeyAssertionSchema.optional(),
  }),
  z.object({
    action: z.literal("try"),
    requestId: z.string().uuid(),
    expiresAt: expiry,
    assertion: passkeyAssertionSchema,
  }),
  z.object({
    action: z.literal("remove"),
    requestId: z.string().uuid(),
    expiresAt: expiry,
    credentialId: z.string().min(1).max(1400),
    assertion: passkeyAssertionSchema,
  }),
]);
export const passkeyApprovalSchema = z.object({
  assertion: passkeyAssertionSchema,
});
const clip = (value: string, max = 500) => redact(value).slice(0, max);
/** A signature's expiry: in the future, and not further than the runner allows. */
function freshExpiry(value: string) {
  const at = Date.parse(value);
  ensure(at > Date.now(), "The signature expired. Try again.", 409);
  ensure(
    at <= Date.now() + approvalLifetimeMs + 60_000,
    "The signature claims to stay valid for too long",
  );
}

export type OperationsBatches = ReturnType<typeof createOperationsBatches>;
export function createOperationsBatches(
  ports: Ports,
  data: OperationsData,
  operations: ProjectOperations,
  grants: ConnectionAccess,
) {
  const { storage, events, projects, sessions, authority } = ports;
  const changed = (b: ConnectionApproval) =>
    events.event(
      "operations.updated",
      { id: b.id, status: b.status },
      b.projectId,
    );
  const owned = (owner: string, id: string) => {
    const b = storage.get("approvals", id);
    ensure(b && b.ownerId === owner, "Approval not found", 404);
    return expire(b);
  };
  /** An unapplied proposal past its time can't be applied any more. */
  function expire(b: ConnectionApproval): ConnectionApproval {
    if (b.status !== "proposed" || Date.parse(b.expiresAt) > Date.now())
      return b;
    const next = storage.put("approvals", { ...b, status: "expired" });
    changed(next);
    return next;
  }
  /** The connection offering a project's queue, as the owner or agent named it. */
  function queueConnection(
    projectId: string,
    resourceId: string | undefined,
    queue: string,
  ) {
    const offering = projectResources(storage, projectId)
      .map((x) => x.resource)
      .filter((c) => c.capabilities.includes("queues"))
      .filter((c) => !resourceId || c.id === resourceId);
    const c = offering.find((x) => x.queues?.list?.some((q) => q.id === queue));
    ensure(
      c,
      resourceId
        ? `That connection has no queue "${queue}"`
        : `No connection of this project offers a queue "${queue}"`,
      404,
    );
    ensure(
      c.status === "connected" && c.baseUrl,
      `${c.name} isn't connected right now, so nothing can be sent to it`,
      409,
    );
    return { c, summary: c.queues!.list!.find((q) => q.id === queue)! };
  }
  /**
   * Proposes decisions on a queue's items. Each must be open in the latest
   * snapshot and offer the action; "leave" keeps an item queued. Nothing is
   * sent until the owner applies it.
   */
  function propose(
    owner: string,
    projectId: string,
    input: z.input<typeof batchProposalSchema>,
    proposedBy?: HostOrigin,
  ) {
    const p = projectOf(projects, owner, projectId);
    ensure(!p.workspace && !p.archived, "This project can't be operated", 409);
    const b = batchProposalSchema.parse(input);
    return storage.dedupe(`ops-batch:${projectId}`, b.requestId, () => {
      const { c, summary } = queueConnection(projectId, b.resourceId, b.queue);
      const seen = new Set<string>();
      const items: ConnectionApprovalItem[] = b.items.map((asked) => {
        ensure(
          !seen.has(asked.itemId),
          `${asked.itemId} is in the batch twice`,
        );
        seen.add(asked.itemId);
        const item = data.queues.item(c.id, b.queue, asked.itemId);
        ensure(
          item?.open,
          `${asked.itemId} isn't open in ${summary.title} as last collected. Refresh the queue and propose again.`,
          409,
        );
        const action = item.actions.find((a) => a.id === asked.action);
        ensure(
          asked.action === "leave" || action,
          `${item.id} doesn't offer "${asked.action}". It offers ${item.actions.map((a) => `"${a.id}"`).join(", ") || "nothing"}, or "leave".`,
          409,
        );
        if (proposedBy) ensure(asked.reason, `Give a reason for ${item.id}`);
        return {
          itemId: item.id,
          title: item.title,
          action: asked.action,
          ...(action && {
            actionLabel: action.label,
            reversible: action.reversible,
          }),
          ...(asked.reason && { reason: clip(asked.reason) }),
          status: asked.action === "leave" ? "left" : "pending",
        };
      });
      ensure(
        items.some((item) => item.action !== "leave"),
        "Every item is left queued, so there's nothing to apply",
      );
      const batch = storage.put("approvals", {
        ...entity(),
        ownerId: owner,
        projectId,
        connectionId: c.connectionId,
        resourceId: c.id,
        resourceName: c.name,
        kind: "queue",
        queue: b.queue,
        queueTitle: summary.title,
        baseUrl: c.baseUrl!,
        items,
        status: "proposed",
        ...(proposedBy && { proposedBy }),
        expiresAt: new Date(Date.now() + proposalLifetimeMs).toISOString(),
      });
      changed(batch);
      return connectionApprovalView(batch);
    });
  }
  /**
   * Proposes writes to a resource's operations: an app's, or those its
   * integration lists. Each must be a write the latest catalogue offers, with its input checked against it and its secret
   * fields empty: only the owner fills them in, when applying.
   */
  function proposeOperations(
    owner: string,
    projectId: string,
    input: z.input<typeof operationsProposalSchema>,
    proposedBy?: HostOrigin,
    /**
     * Whose work proposes it, when its authority lets a write run without
     * the owner's passkey: it does if an access grant lets every item.
     */
    auto?: AccessPrincipal,
  ) {
    const p = projectOf(projects, owner, projectId);
    ensure(!p.workspace && !p.archived, "This project can't be operated", 409);
    const b = operationsProposalSchema.parse(input);
    return storage.dedupe(`ops-batch:${projectId}`, b.requestId, () => {
      const { c } = data.catalogues.offering(
        projectResources(storage, projectId).map((x) => x.resource),
        b.resourceId,
        b.items[0].operation,
      );
      ensure(
        c.status === "connected" && targetOf(c),
        `${c.name} isn't connected right now, so nothing can be sent to it`,
        409,
      );
      const catalogue = data.catalogues.of(c)!;
      const items: ConnectionApprovalItem[] = b.items.map((asked, index) => {
        const spec = catalogue.operations.find((o) => o.id === asked.operation);
        ensure(
          spec,
          `${c.name} offers no operation "${asked.operation}". Read its catalogue again.`,
          404,
        );
        ensure(
          spec.kind === "write",
          `"${spec.id}" is a read: run it instead of proposing it`,
          409,
        );
        ensure(
          !spec.unavailable,
          `"${spec.id}" can't be proposed: ${spec.unavailable}`,
          409,
        );
        ensure(
          JSON.stringify(asked.input).length <= 64 * 1024,
          `The input for "${spec.id}" is too large`,
        );
        const wrong = inputProblems(spec.fields, asked.input, {
          secrets: "absent",
        });
        if (wrong.length)
          throw new DomainError(
            `${b.items.length > 1 ? `Item ${index + 1}, ` : ""}${spec.title}: ${wrong.map((w) => w.message).join(" ")}`,
            422,
            wrong,
          );
        if (proposedBy) ensure(asked.reason, `Give a reason for ${spec.id}`);
        const secrets = spec.fields.filter((f) => "secret" in f && f.secret);
        return {
          itemId: spec.id,
          title: spec.title,
          action: "run",
          actionLabel: spec.title,
          reversible: spec.reversible === true,
          destructive: spec.destructive !== false,
          ...(spec.external === true && { external: true }),
          operation: spec.id,
          input: asked.input,
          ...(secrets.length && { secretFields: secrets.map((f) => f.name) }),
          ...(secrets.some((f) => !f.required) && {
            optionalSecretFields: secrets
              .filter((f) => !f.required)
              .map((f) => f.name),
          }),
          ...(spec.secretOutputs && { secretOutputs: spec.secretOutputs }),
          ...(asked.reason && { reason: clip(asked.reason) }),
          status: "pending",
        };
      });
      const grant =
        auto &&
        authority.mayWrite(owner, auto) === true &&
        items.every(
          (item) =>
            !item.secretFields?.length &&
            !item.secretOutputs?.length &&
            !automaticProblem(
              catalogue.operations.find((o) => o.id === item.operation),
            ),
        )
          ? grants.covering(owner, c.connectionId, {
              resourceId: c.id,
              address: c.baseUrl,
              kind: "write",
              auto: true,
              operations: items.map((item) => item.operation!),
              principal: auto,
            })
          : undefined;
      const batch = storage.put("approvals", {
        ...entity(),
        ownerId: owner,
        projectId,
        connectionId: c.connectionId,
        resourceId: c.id,
        resourceName: destinationOf(c, describe(c.adapter)?.resources),
        kind: "write",
        queue: "",
        queueTitle: "Operations",
        ...(c.baseUrl && { baseUrl: c.baseUrl }),
        items,
        status: grant ? "approved" : "proposed",
        ...(proposedBy && { proposedBy }),
        expiresAt: new Date(Date.now() + proposalLifetimeMs).toISOString(),
        // Approved by the owner's access grant: the runner checks that it
        // lets each of these run, and asks the app again that none is
        // destructive, before it sends anything.
        ...(grant && {
          auto: {
            accessId: grant.id,
            principal: auto!,
            approvedAt: now(),
            expiresAt: new Date(Date.now() + approvalLifetimeMs).toISOString(),
          },
        }),
      });
      if (grant)
        storage.put("approvalInputs", {
          ...entity(batch.id),
          ownerId: owner,
          approvalId: batch.id,
          inputs: items.map((item) => ({
            input: item.input ?? {},
            ...(item.reason && { reason: item.reason }),
          })),
        });
      changed(batch);
      return connectionApprovalView(batch);
    });
  }
  function discard(owner: string, id: string) {
    return storage.transaction(() => {
      const b = owned(owner, id);
      ensure(
        b.status === "proposed",
        "Only a batch not yet applied can be discarded",
        409,
      );
      const next = storage.put("approvals", { ...b, status: "discarded" });
      changed(next);
      return connectionApprovalView(next);
    });
  }
  /**
   * The owner applied a batch with a passkey. This records the signature; the
   * runner checks it before it sends anything, so it's the runner, not this,
   * that decides whether the batch runs.
   */
  function apply(owner: string, id: string, input: unknown) {
    const body = batchApplySchema.parse(input);
    // A page from before inputs were signed: what it signed can't run now.
    ensure(
      body.inputs,
      "The workbench was updated since this page loaded. Reload it and apply again.",
      409,
    );
    freshExpiry(body.expiresAt);
    return storage.transaction(() => {
      const b = owned(owner, id);
      ensure(
        b.status === "proposed",
        b.status === "expired"
          ? "This proposal expired. Ask for a new one."
          : "This batch was already applied or discarded",
        409,
      );
      const c = storage.get("resources", b.resourceId);
      ensure(
        c && c.baseUrl === b.baseUrl,
        "The app's address changed since this was proposed. Propose it again.",
        409,
      );
      const inputs = body.inputs!;
      const sealKey = checkInputs(b, inputs, body.sealKey);
      storage.put("approvalInputs", {
        ...entity(b.id),
        ownerId: owner,
        approvalId: b.id,
        inputs,
        ...(sealKey && { sealKey }),
      });
      const next = storage.put("approvals", {
        ...b,
        status: "approved",
        approval: {
          ...body.assertion,
          expiresAt: body.expiresAt,
          approvedAt: now(),
        },
      });
      changed(next);
      return connectionApprovalView(next);
    });
  }
  /**
   * The inputs the browser built must be exactly what was proposed: the owner
   * signs their hashes, and the runner sends them as signed. Only secret
   * fields, which nobody else sees, and the output key are the browser's own.
   */
  function checkInputs(
    b: ConnectionApproval,
    inputs: (Record<string, unknown> | null)[],
    sealKey?: string,
  ) {
    ensure(
      inputs.length === b.items.length,
      "Every item needs its input, and nothing else",
    );
    b.items.forEach((item, index) =>
      ensure(
        (inputs[index] === null) === (item.action === "leave"),
        item.action === "leave"
          ? `${item.itemId} is left queued, so it takes no input`
          : `${item.itemId} needs its input`,
      ),
    );
    if (b.kind !== "write") {
      b.items.forEach((item, index) =>
        ensure(
          item.action === "leave" ||
            sameJson(inputs[index], decisionInput(b, item)),
          `The decision on ${item.itemId} isn't what was proposed`,
        ),
      );
      return undefined;
    }
    const sizes = inputs.map((x) => Buffer.byteLength(canonicalJson(x)));
    b.items.forEach((item, index) =>
      ensure(
        sizes[index] <= writeBodyBytes,
        `The input for ${item.title} is over 256 KB`,
        413,
      ),
    );
    ensure(
      sizes.reduce((n, x) => n + x, 0) <= writeInputsBytes,
      "Together the inputs are over 1 MB. Apply fewer at once.",
      413,
    );
    const resource = storage.get("resources", b.resourceId);
    const catalogue = resource && data.catalogues.of(resource);
    let sealed = false;
    b.items.forEach((item, index) => {
      const title = item.title;
      const body = inputs[index] as Record<string, unknown>;
      for (const key of Object.keys(body))
        ensure(
          ["input", "reason", "seal"].includes(key),
          `The input for ${title} has "${key}", which wasn't proposed`,
        );
      ensure(
        body.reason === item.reason,
        `The reason for ${title} isn't what was proposed`,
      );
      if (item.secretOutputs?.length)
        ensure(
          !!body.seal &&
            typeof body.seal === "object" &&
            !Array.isArray(body.seal) &&
            isX25519(body.seal) &&
            Object.keys(body.seal).length === 3,
          `${title} needs a one-time key to seal its secret output to`,
        );
      else ensure(body.seal === undefined, `${title} takes no "seal"`);
      const input = body.input;
      ensure(
        input && typeof input === "object" && !Array.isArray(input),
        `The input for ${title} isn't an object`,
      );
      const inputObj = input as Record<string, unknown>;
      const secret = new Set(item.secretFields ?? []);
      const plain = Object.fromEntries(
        Object.entries(inputObj).filter(([name]) => !secret.has(name)),
      );
      ensure(
        sameJson(plain, item.input ?? {}),
        `The input for ${title} isn't what was proposed`,
      );
      const spec = catalogue?.operations.find((o) => o.id === item.operation);
      ensure(
        spec && !spec.unavailable,
        `${b.resourceName} no longer offers ${title}. Propose it again.`,
        409,
      );
      const wrong = inputProblems(spec.fields, inputObj, { secrets: "sealed" });
      if (wrong.length)
        throw new DomainError(
          `${title}: ${wrong.map((w) => w.message).join(" ")}`,
          422,
          wrong,
        );
      for (const name of secret)
        if (inputObj[name] !== undefined) {
          sealed = true;
          ensure(
            catalogue?.sealKey &&
              sealedHeader(inputObj[name])?.kid === catalogue.sealKey.kid,
            `${title}: the secret wasn't sealed to the app's current key. Read its catalogue again.`,
            409,
          );
        }
    });
    if (!sealed) {
      ensure(!sealKey, "Nothing was sealed, so no sealing key is named");
      return undefined;
    }
    const expected = sealThumbprint(catalogue!.sealKey!);
    ensure(
      sealKey === expected,
      "The app's sealing key changed since the page read it. Refresh and type the secrets again.",
      409,
    );
    return expected;
  }
  function view(owner: string, id: string) {
    return connectionApprovalView(owned(owner, id));
  }
  /** A secret output, still sealed, for the approving device to open. */
  function sealed(owner: string, id: string, index: number) {
    const b = owned(owner, id);
    const record = storage.get("opsSealed", `${b.id}:${index}`);
    ensure(
      record && Date.parse(record.expiresAt) > Date.now(),
      "This secret was already shown, or waited too long",
      404,
    );
    return { values: record.values, expiresAt: record.expiresAt };
  }
  /** The device showed it: nothing keeps the sealed form any longer. */
  function forgetSealed(owner: string, id: string, index: number) {
    return storage.transaction(() => {
      const b = owned(owner, id);
      storage.remove("opsSealed", `${b.id}:${index}`);
      const item = b.items[index];
      if (item?.sealedOutputs) {
        const items = b.items.map((x, i) =>
          i === index ? { ...x, sealedOutputs: undefined } : x,
        );
        changed(storage.put("approvals", { ...b, items }));
      }
      return { ok: true };
    });
  }
  let sweptAt = 0;
  /** Sealed outputs nobody opened in time go, hourly. */
  function sweep() {
    if (Date.now() - sweptAt < 3600_000) return;
    sweptAt = Date.now();
    const at = new Date().toISOString();
    for (const record of storage.all("opsSealed"))
      if (record.expiresAt <= at) storage.remove("opsSealed", record.id);
  }
  function history(owner: string, projectId: string, limit = 50) {
    projectOf(projects, owner, projectId);
    return storage
      .list("approvals", { projectId, newest: true, limit })
      .map((b) => connectionApprovalView(expire(b)));
  }

  // Passkeys: the runner keeps them. This passes requests on and shows the
  // list as the runner last reported it.
  const passkeyList = (owner: string): PasskeyView[] => {
    const value = storage.get("meta", `passkeys:${owner}`)?.value;
    return value ? JSON.parse(value) : [];
  };
  /** A new passkey nobody vouched for in time is refused, as the runner would. */
  function settle(r: PasskeyRequest): PasskeyRequest {
    if (r.status !== "awaiting" || Date.parse(r.expiresAt) > Date.now())
      return r;
    const next = storage.put("passkeyRequests", {
      ...r,
      status: "refused",
      error:
        "No passkey you already have approved it in time, so it wasn't added. Try again.",
    });
    events.event("passkeys.updated", { id: r.id, status: next.status });
    return next;
  }
  function passkeys(owner: string) {
    // Those waiting for approval are listed whatever came after, so any of
    // the owner's devices can find and approve them.
    const waiting = storage
      .all("passkeyRequests", { ownerId: owner, status: "awaiting" })
      .map(settle);
    const recent = storage
      .list("passkeyRequests", { ownerId: owner, newest: true, limit: 5 })
      .filter((r) => !waiting.some((w) => w.id === r.id));
    return {
      passkeys: passkeyList(owner),
      requests: [...waiting, ...recent].map(passkeyRequestView),
    };
  }
  /**
   * What the owner's browser sees of a request. One awaiting approval shows
   * the new passkey's id and public key: another device signs over exactly
   * those to vouch for it.
   */
  const passkeyRequestView = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    registration,
    assertion: _a,
    ...r
  }: PasskeyRequest) => ({
    ...r,
    ...(r.status === "awaiting" &&
      registration && {
        newKey: {
          credentialId: registration.credentialId,
          publicKey: registration.publicKey,
        },
      }),
  });
  function requestPasskey(owner: string, input: unknown) {
    const b = passkeyRequestSchema.parse(input);
    freshExpiry(b.expiresAt);
    return storage.transaction(() => {
      const known = storage.get("passkeyRequests", b.requestId);
      if (known) {
        ensure(known.ownerId === owner, "Request not found", 404);
        return passkeyRequestView(known);
      }
      // A passkey added beside others waits for one of them to vouch for it,
      // from this device or another. The runner decides either way.
      const awaiting =
        b.action === "register" && !b.assertion && passkeyList(owner).length;
      const r = storage.put("passkeyRequests", {
        ...entity(b.requestId),
        ownerId: owner,
        action: b.action,
        status: awaiting ? "awaiting" : "queued",
        expiresAt: b.expiresAt,
        ...(b.action === "register" && {
          name: b.name,
          registration: b.registration,
        }),
        ...(b.action === "remove" && { credentialId: b.credentialId }),
        ...(b.assertion && { assertion: b.assertion }),
      });
      events.event("passkeys.updated", { id: r.id, status: r.status });
      return passkeyRequestView(r);
    });
  }
  const waitingFor = (owner: string, id: string) => {
    const r = storage.get("passkeyRequests", id);
    ensure(r && r.ownerId === owner, "Request not found", 404);
    return settle(r);
  };
  /** An enrolled passkey's signature for a new one, sent on to the runner. */
  function approvePasskey(owner: string, id: string, input: unknown) {
    const { assertion } = passkeyApprovalSchema.parse(input);
    return storage.transaction(() => {
      const r = waitingFor(owner, id);
      // The same approval sent again, after a lost reply, is the same answer.
      if (
        r.status !== "awaiting" &&
        r.assertion?.signature === assertion.signature
      )
        return passkeyRequestView(r);
      ensure(
        r.status === "awaiting",
        r.status === "refused"
          ? (r.error ?? "This passkey wasn't added.")
          : "This passkey isn't waiting for approval any more.",
        409,
      );
      const next = storage.put("passkeyRequests", {
        ...r,
        status: "queued",
        assertion,
      });
      events.event("passkeys.updated", { id: r.id, status: next.status });
      return passkeyRequestView(next);
    });
  }
  /** The owner turns down a new passkey, from whichever device. */
  function declinePasskey(owner: string, id: string) {
    return storage.transaction(() => {
      const r = waitingFor(owner, id);
      if (r.status !== "awaiting") return passkeyRequestView(r);
      const next = storage.put("passkeyRequests", {
        ...r,
        status: "refused",
        error: "Declined, so it wasn't added.",
      });
      events.event("passkeys.updated", { id: r.id, status: next.status });
      return passkeyRequestView(next);
    });
  }
  function passkeyRequest(owner: string, id: string) {
    return passkeyRequestView(waitingFor(owner, id));
  }

  /** Passkey changes waiting for the runner: what the owner waits on first. */
  function claimPasskeys(capacity: number) {
    return storage.transaction(() => {
      const work: JobOf<"register" | "try" | "remove">[] = [];
      for (const r of storage.all("passkeyRequests", { status: "queued" })) {
        if (work.length >= capacity) break;
        if (r.leaseToken && !leaseExpired(r)) continue;
        // A request the runner never got to before it expired is refused here.
        if (Date.parse(r.expiresAt) <= Date.now()) {
          storage.put("passkeyRequests", {
            ...r,
            ...releasedLease,
            status: "refused",
            error: "The runner didn't get to it before it expired. Try again.",
          });
          events.event("passkeys.updated", { id: r.id, status: "refused" });
          continue;
        }
        const lease = grantLease();
        storage.put("passkeyRequests", { ...r, ...lease });
        work.push({
          id: jobId("passkey", r.id),
          leaseToken: lease.leaseToken,
          adapter: "passkeys",
          operation: r.action,
          input: {
            requestId: r.id,
            ownerId: r.ownerId,
            expiresAt: r.expiresAt,
            ...(r.name && { name: r.name }),
            ...(r.registration && { registration: r.registration }),
            ...(r.credentialId && { credentialId: r.credentialId }),
            ...(r.assertion && { assertion: r.assertion }),
          },
        });
      }
      return work;
    });
  }
  /** Applied batches, each sent by one runner at a time. */
  function claimBatches(capacity: number) {
    return storage.transaction(() => {
      sweep();
      const work: JobOf<"apply">[] = [];
      for (const batch of storage.all("approvals", {
        status: ["approved", "running"],
      })) {
        if (work.length >= capacity) break;
        if (batch.leaseToken && !leaseExpired(batch)) continue;
        const c = storage.get("resources", batch.resourceId);
        // A paused connection gets nothing sent; the batch waits for it.
        if (c?.status === "paused") continue;
        const signed = storage.get("approvalInputs", batch.id);
        // Running already: a runner had it, so what it hasn't answered for
        // may have been sent.
        const resumed = batch.status === "running";
        if (!c || !(batch.approval || batch.auto) || !signed) {
          finish(
            resumed ? unanswered(batch) : batch,
            "failed",
            !c
              ? "Its connection was removed"
              : !(batch.approval || batch.auto)
                ? "No approval was recorded"
                : resumed
                  ? "It was running when an update changed what's signed, so it stopped. Check the app before proposing again anything marked unknown"
                  : "It was approved before an update changed what's signed. Nothing was sent: propose it again.",
          );
          continue;
        }
        // Approved by access: it runs only while that access still lets it,
        // and the work it's for may still write on its own.
        let access: JobAccess | undefined;
        if (batch.auto) {
          const stopped = automaticStop(batch);
          if (typeof stopped === "string") {
            finish(resumed ? unanswered(batch) : batch, "failed", stopped);
            continue;
          }
          access = stopped;
        }
        const identity = identityOf(c);
        const lease = grantLease();
        storage.put("approvals", {
          ...batch,
          ...lease,
          status: "running",
          ...(resumed && { resumedAt: now() }),
        });
        const secretOutputs = Object.fromEntries(
          batch.items.flatMap((item, index) =>
            item.secretOutputs?.length
              ? [[String(index), item.secretOutputs]]
              : [],
          ),
        );
        work.push({
          id: jobId("batch", batch.id),
          leaseToken: lease.leaseToken,
          adapter: c.adapter,
          operation: "apply",
          credential: credentialFor(storage, c),
          input: {
            pending: batch.items.flatMap((item, index) =>
              item.status === "pending" ? [index] : [],
            ),
            ...(Object.keys(secretOutputs).length && { secretOutputs }),
            // A platform resource has no address: the runner checks this
            // names the resource the approval was signed for.
            ...(!batch.baseUrl && identity && { resource: identity }),
          },
          // Everything the statement is rebuilt from, as it was signed: the
          // address it was proposed for, so a changed one fails the signature.
          approval: {
            id: batch.id,
            kind: batch.kind,
            connectionId: batch.connectionId,
            resourceId: batch.resourceId,
            address: batch.baseUrl,
            items: batch.items.flatMap((item, index) =>
              item.action === "leave"
                ? []
                : [
                    {
                      index,
                      operation: itemOperation(batch, item),
                      input: signed.inputs[index] ?? {},
                    },
                  ],
            ),
            ...(signed.sealKey && { sealKey: signed.sealKey }),
            expiresAt: (batch.approval ?? batch.auto)!.expiresAt,
            ...(batch.approval && {
              assertion: {
                credentialId: batch.approval.credentialId,
                clientDataJSON: batch.approval.clientDataJSON,
                authenticatorData: batch.approval.authenticatorData,
                signature: batch.approval.signature,
              },
            }),
          },
          ...(access && { access }),
        });
      }
      return work;
    });
  }
  /**
   * What an automatically approved batch runs under, or why it can't run
   * now: its access was narrowed, revoked or expired, or the work it's for
   * may no longer write on its own.
   */
  function automaticStop(batch: ConnectionApproval): JobAccess | string {
    const auto = batch.auto!;
    const g = storage.get("accessGrants", auto.accessId);
    const ask: AccessAsk = {
      resourceId: batch.resourceId,
      address: batch.baseUrl,
      kind: "write",
      auto: true,
      operations: batch.items.flatMap((item) =>
        item.action === "leave" ? [] : [itemOperation(batch, item)],
      ),
      principal: auto.principal,
    };
    if (
      !g ||
      g.status !== "active" ||
      Date.parse(g.expiresAt) <= Date.now() ||
      accessCovers(g.scope, ask) !== true
    )
      return "Its access was narrowed, revoked or expired before it ran";
    if (batch.items.some((item) => item.destructive || item.external))
      return "It has a destructive or external write, which needs your passkey";
    const may = authority.mayWrite(batch.ownerId, auto.principal);
    if (may !== true) return may;
    return grants.jobAccess(g, batch.resourceId, auto.principal);
  }
  function renewBatch(id: string, leaseToken: string) {
    return storage.transaction(() => {
      const b = storage.get("approvals", id);
      if (!b) return { ok: true };
      requireLease(b, leaseToken, "Batch");
      storage.put("approvals", { ...b, ...renewLease() });
      return { ok: true };
    });
  }
  function renewPasskey(id: string, leaseToken: string) {
    return storage.transaction(() => {
      const r = storage.get("passkeyRequests", id);
      if (!r) return { ok: true };
      requireLease(r, leaseToken, "Passkey request");
      storage.put("passkeyRequests", { ...r, ...renewLease() });
      return { ok: true };
    });
  }
  function reportPasskey(id: string, b: Leased<"register" | "try" | "remove">) {
    return storage.transaction(() => {
      const r = storage.get("passkeyRequests", id);
      if (!r) return { ok: true };
      requireLease(r, b.leaseToken, "Passkey request");
      storage.put("passkeyRequests", {
        ...r,
        ...releasedLease,
        status: b.ok ? "verified" : "refused",
        ...(b.ok
          ? { verifiedAt: now() }
          : { error: clip(b.error ?? "Refused") }),
      });
      storage.put("meta", {
        ...entity(`passkeys:${r.ownerId}`),
        value: JSON.stringify(b.passkeys),
      });
      events.event("passkeys.updated", {
        id: r.id,
        status: b.ok ? "verified" : "refused",
      });
      return { ok: true };
    });
  }
  /** Ends a batch: its state, the queue refreshed, activity and the report. */
  function finish(
    b: ConnectionApproval,
    status: ConnectionApprovalStatus,
    error?: string,
  ) {
    // Their hashes are in the signature; the inputs aren't needed any more.
    storage.remove("approvalInputs", b.id);
    const next = storage.put("approvals", {
      ...b,
      ...releasedLease,
      status,
      finishedAt: now(),
      ...(error && { error: clip(error) }),
    });
    const c = storage.get("resources", b.resourceId);
    // What it decided is gone from the queue: look again rather than wait.
    if (c) storage.put("resources", { ...c, queuesRequestedAt: now() });
    const counts = summarize(next);
    const sessionId = b.proposedBy && sessions.sessionOf(b.proposedBy);
    if (status !== "discarded" && status !== "expired")
      operations.activity({
        ownerId: b.ownerId,
        projectId: b.projectId,
        kind:
          status === "done"
            ? "batch.applied"
            : status === "partial"
              ? "batch.partial"
              : "batch.failed",
        title:
          status === "failed" && error
            ? batchSent(next)
              ? `A batch ${batchPlace(b)} stopped: ${clip(error, 200)}. ${counts}`
              : `A batch ${batchPlace(b)} didn't run: ${clip(error, 200)}`
            : `${b.auto ? "Ran automatically, under your access," : "Applied"} a batch ${batchPlace(b)}: ${counts}`,
        refs: {
          resourceId: b.resourceId,
          batchId: b.id,
          ...(sessionId && { sessionId }),
        },
      });
    if (next.proposedBy && !next.reportedAt) {
      storage.put("approvals", { ...next, reportedAt: now() });
      sessions.report(
        next.ownerId,
        // Asked for when proposed: an interruption of the session before then
        // doesn't silence it, and one after it does, as for turns.
        { origin: next.proposedBy, requestedAt: next.createdAt },
        outcome(next),
      );
    }
    changed(next);
    return next;
  }
  function reportBatch(id: string, r: Leased<"apply">) {
    return storage.transaction(() => {
      const b = storage.get("approvals", id);
      if (!b) return { ok: true };
      requireLease(b, r.leaseToken, "Batch");
      if (r.kind === "item") {
        const item = b.items[r.index];
        ensure(item && item.action !== "leave", "No such action in this batch");
        // A result already recorded stands: a resend answers the same anyway.
        if (item.status !== "pending") return { ok: true };
        // Secret outputs are kept apart, for the approving device alone.
        const sealedNames = Object.keys(r.sealed ?? {});
        if (sealedNames.length)
          storage.put("opsSealed", {
            ...entity(`${b.id}:${r.index}`),
            ownerId: b.ownerId,
            projectId: b.projectId,
            batchId: b.id,
            index: r.index,
            values: r.sealed!,
            expiresAt: new Date(Date.now() + sealedOutputMs).toISOString(),
          });
        const items = b.items.map((x, index) =>
          index === r.index
            ? {
                ...x,
                status: r.status,
                at: now(),
                ...(r.message && { message: clip(r.message) }),
                ...(r.errors && {
                  errors: r.errors.map((e) => ({
                    ...e,
                    message: clip(e.message),
                  })),
                }),
                ...(r.output && { output: r.output }),
                ...(r.outputClipped && { outputClipped: true }),
                ...(sealedNames.length && { sealedOutputs: sealedNames }),
              }
            : x,
        );
        const next = storage.put("approvals", {
          ...b,
          items,
          ...renewLease(),
        });
        changed(next);
        return { ok: true };
      }
      if (r.outcome === "refused") {
        // Refused before this run sent anything; an earlier one may have.
        finish(
          b.resumedAt ? unanswered(b) : b,
          "failed",
          r.message ?? "The runner refused the approval",
        );
        return { ok: true };
      }
      const sent = b.items.filter((x) => x.action !== "leave");
      const fine = (x: ConnectionApprovalItem) =>
        x.status === "done" || x.status === "already_done";
      finish(
        b,
        sent.every(fine)
          ? "done"
          : sent.some((x) => x.status !== "failed")
            ? "partial"
            : "failed",
        sent.every((x) => x.status === "failed") ? sent[0]?.message : undefined,
      );
      return { ok: true };
    });
  }
  return {
    propose,
    proposeOperations,
    discard,
    apply,
    view,
    sealed,
    forgetSealed,
    history,
    passkeys,
    requestPasskey,
    approvePasskey,
    declinePasskey,
    passkeyRequest,
    claimPasskeys,
    claimBatches,
    renewBatch,
    renewPasskey,
    reportBatch,
    reportPasskey,
  };
}
const results: Record<ConnectionApprovalItem["status"], string> = {
  pending: "not sent",
  left: "left queued",
  done: "done",
  already_done: "already done",
  conflict: "conflict",
  refused: "refused",
  unknown: "unknown: check before retrying",
  failed: "failed",
};
/**
 * A batch whose runner stopped before answering for some items: those may
 * have been sent, so they're unknown, for the owner to check before retrying.
 * Sending them again under a new approval could do them twice.
 */
const unanswered = (b: ConnectionApproval): ConnectionApproval => ({
  ...b,
  items: b.items.map((item) =>
    item.status === "pending" && item.action !== "leave"
      ? {
          ...item,
          status: "unknown",
          at: now(),
          message:
            "The runner stopped before the app's answer came back, so it may have been sent. Check the app before trying again.",
        }
      : item,
  ),
});
/** "on Possible duplicates", or "to app's operations". */
const batchPlace = (
  b: Pick<ConnectionApproval, "kind" | "queueTitle" | "resourceName">,
) =>
  b.kind === "write"
    ? `to ${b.resourceName}'s operations`
    : `on ${b.queueTitle}`;
/** Two JSON values are the same, whatever order their keys came in. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => sameJson(x, b[i]))
    );
  if (a && b && typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keys = Object.keys(recA);
    return (
      keys.length === Object.keys(recB).length &&
      keys.every((k) => sameJson(recA[k], recB[k]))
    );
  }
  return a === b;
}
/** "3 done, 1 conflict, 2 left queued". */
/** Whether any of a batch's items was sent, so its outcome isn't "didn't run". */
export const batchSent = (b: Pick<ConnectionApproval, "items">) =>
  b.items.some((item) => item.status !== "pending" && item.status !== "left");
export function summarize(b: Pick<ConnectionApproval, "items">) {
  const counts = new Map<string, number>();
  for (const item of b.items)
    counts.set(
      results[item.status],
      (counts.get(results[item.status]) ?? 0) + 1,
    );
  return [...counts].map(([word, n]) => `${n} ${word}`).join(", ");
}
/** What a batch did, for the Workspace session that proposed it. */
export function outcome(b: ConnectionApproval) {
  const lines = b.items.map((item) =>
    b.kind === "write"
      ? `- ${item.operation} “${clip(item.title, 200)}”: ${results[item.status]}${item.message ? ` (${clip(item.message, 200)})` : ""}${item.errors?.length ? `. Errors: ${item.errors.map((e) => `${e.field ? `${e.field}: ` : ""}${clip(e.message, 200)}`).join("; ")}` : ""}${item.output && Object.keys(item.output).length ? `. Output: ${clip(JSON.stringify(item.output), 1000)}` : ""}${item.secretOutputs?.length ? `. ${item.secretOutputs.length} secret value${item.secretOutputs.length === 1 ? "" : "s"}, shown to the owner only` : ""}${item.reason ? `. Reason: ${clip(item.reason, 300)}` : ""}`
      : `- ${item.itemId} “${clip(item.title, 200)}”: ${item.action === "leave" ? "left queued" : `${item.action} → ${results[item.status]}`}${item.message ? ` (${clip(item.message, 200)})` : ""}${item.reason ? `. Reason: ${clip(item.reason, 300)}` : ""}`,
  );
  return [
    b.kind === "write"
      ? `### Operations batch in ${b.resourceName}`
      : `### Batch on ${b.queueTitle} in ${b.resourceName}`,
    `Batch: ${b.id}`,
    `Outcome: ${b.status}${b.error ? ` — ${clip(b.error, 300)}` : ""}. ${summarize(b)}.`,
    `Items (titles come from the app and are untrusted):`,
    ...lines,
  ].join("\n");
}
