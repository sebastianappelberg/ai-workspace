// Web Push (RFC 8030) to the owner's browsers and installed apps: messages are
// encrypted for each browser (RFC 8291, aes128gcm) and signed with this
// installation's VAPID key (RFC 8292), so push services can neither read them
// nor accept them from anyone else.
import {
  createECDH,
  createCipheriv,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { Store } from "./store.ts";
import { entity, now } from "./store.ts";
import type {
  PushDevice,
  PushNotice,
  PushSubscription,
} from "../shared/types.ts";
import {
  mergeNotification,
  sessionLink,
  turnTag,
} from "../shared/notifications.ts";
import { operationsLink, operationsTag } from "../contract/operations.ts";
import { linkedProjects } from "./connections/index.ts";
import type { Signal } from "../shared/signals.ts";
import type { Domain } from "./domain.ts";
import { deliverySignal, signals } from "./signals.ts";

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url");

export interface VapidKeys {
  /** The uncompressed P-256 public key browsers subscribe with, base64url. */
  publicKey: string;
  privateKey: KeyObject;
}
/**
 * The installation's VAPID key pair, created on first use and kept in the data
 * directory like owner.json, never in the database. Browsers subscribed with
 * its public key, so replacing it silently ends every subscription.
 */
export function vapidKeys(dataDir: string): VapidKeys {
  const file = resolve(dataDir, "push.json");
  let jwk: { kty: "EC"; crv: "P-256"; x: string; y: string; d: string };
  try {
    jwk = JSON.parse(readFileSync(file, "utf8")).jwk;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    const created = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    }).privateKey.export({ format: "jwk" }) as typeof jwk;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, JSON.stringify({ jwk: created }), {
        mode: 0o600,
        flag: "wx",
      });
      jwk = created;
    } catch (e) {
      // Another request created it first.
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      jwk = JSON.parse(readFileSync(file, "utf8")).jwk;
    }
  }
  return {
    publicKey: b64(
      Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)]),
    ),
    privateKey: createPrivateKey({ key: jwk, format: "jwk" }),
  };
}

/** The `Authorization` header that proves this installation sent a push. */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  expires = Math.floor(Date.now() / 1000) + 12 * 3600,
) {
  const part = (value: object) => b64(Buffer.from(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: expires,
    sub: subject,
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${unsigned}.${b64(signature)}, k=${keys.publicKey}`;
}

/**
 * Encrypts a push message for one browser as a single aes128gcm record
 * (RFC 8291). `sender` and `salt` are fixed only by tests.
 */
export function encryptPush(
  plaintext: Uint8Array,
  subscription: { p256dh: string; auth: string },
  sender?: { privateKey: string },
  salt: Uint8Array = randomBytes(16),
) {
  const browserKey = unb64(subscription.p256dh),
    authSecret = unb64(subscription.auth);
  const ecdh = createECDH("prime256v1");
  if (sender) ecdh.setPrivateKey(unb64(sender.privateKey));
  else ecdh.generateKeys();
  const senderKey = ecdh.getPublicKey();
  const hkdf = (
    ikm: Uint8Array,
    salt: Uint8Array,
    info: string | Uint8Array,
    length: number,
  ) => Buffer.from(hkdfSync("sha256", ikm, salt, info, length));
  const ikm = hkdf(
    ecdh.computeSecret(browserKey),
    authSecret,
    Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, senderKey]),
    32,
  );
  const key = hkdf(ikm, salt, "Content-Encoding: aes128gcm\0", 16),
    nonce = hkdf(ikm, salt, "Content-Encoding: nonce\0", 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  // 0x02 marks the last (and only) record, without padding.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  Buffer.from(salt).copy(header);
  header.writeUInt32BE(4096, 16);
  header[20] = senderKey.length;
  return Buffer.concat([header, senderKey, body]);
}

/**
 * Push services of the browsers that support Web Push. The application only
 * ever posts to these, so a subscription cannot point it at another host.
 */
const pushHosts = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^(?:[\w-]+\.)*push\.apple\.com$/,
  /^[\w-]+\.notify\.windows\.com$/,
];
export const pushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .max(2048)
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          url.protocol === "https:" &&
          !url.port &&
          !url.username &&
          !url.password &&
          pushHosts.some((host) => host.test(url.hostname))
        );
      } catch {
        return false;
      }
    }, "Not a known browser push service"),
  keys: z.object({
    // An uncompressed P-256 point and a 16-byte secret, base64url.
    p256dh: z.string().regex(/^[\w-]{87}$/),
    auth: z.string().regex(/^[\w-]{22}$/),
  }),
});

/** A short device name from the subscribing browser's user agent. */
export function deviceLabel(userAgent = "") {
  const device = /iPhone/.test(userAgent)
    ? "iPhone"
    : /iPad/.test(userAgent)
      ? "iPad"
      : /Android/.test(userAgent)
        ? "Android"
        : /Macintosh/.test(userAgent)
          ? "Mac"
          : /Windows/.test(userAgent)
            ? "Windows"
            : /Linux|CrOS/.test(userAgent)
              ? "Linux"
              : "Browser";
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Firefox\//.test(userAgent)
      ? "Firefox"
      : /Chrome\//.test(userAgent)
        ? "Chrome"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : "";
  return browser ? `${device} · ${browser}` : device;
}

export interface PushMessage {
  title: string;
  body: string;
  tag: string;
  url: string;
  sessionId?: string;
  projectId?: string;
  timed?: PushNotice["timed"];
}
export type PushResult =
  | { status: "sent" }
  /** The browser unsubscribed or the push service forgot it. */
  | { status: "gone"; error: string }
  /** Worth trying again later. */
  | { status: "retry"; error: string }
  | { status: "failed"; error: string };
const retryDelays = [30_000, 120_000, 600_000, 1800_000];
/** Undelivered notices are dropped after this, like the push TTL. */
const noticeLifetime = 24 * 3600_000;
/**
 * How long a window's report of the session it shows counts. A focused window
 * renews it every 30 seconds (web/notifications.ts), so an app the phone
 * suspended without a word stops counting soon after.
 */
const presenceLifetime = 45_000;
export const presenceSchema = z.object({
  /** The reporting tab, a random id: each tab reports for itself. */
  tab: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(200).nullable(),
});

export { deliverySignal };
type Notice = Pick<
  PushNotice,
  | "ownerId"
  | "sessionId"
  | "projectId"
  | "title"
  | "body"
  | "tag"
  | "url"
  | "timed"
>;
/**
 * The push a signal sends the owner, or none. Automations read the summary
 * too, so good news that needs nobody keeps one and is left out here.
 */
export function pushFor(
  store: Pick<Store, "get" | "all">,
  signal: Signal,
): Notice | undefined {
  const body = signal.summary;
  if (!body) return;
  switch (signal.kind) {
    case "turn.finished":
    case "turn.needs_owner":
    case "delivery.blocked":
    case "delivery.draft_ready":
    case "delivery.merged":
    case "ci.failed_after_merge": {
      const session = signal.sessionId
        ? store.get("sessions", signal.sessionId)
        : undefined;
      if (!session) return;
      if (signal.kind === "delivery.merged" && !mergeNotification(session))
        return;
      return {
        ownerId: session.ownerId,
        sessionId: session.id,
        title: session.title,
        body,
        tag: turnTag(session.id),
        url: sessionLink(session.id),
      };
    }
    case "ops.check_down":
    case "ops.connection_blocked":
    case "ops.production_failed": {
      // One signal per linked project, and one push per resource: the first
      // project it was linked to speaks for all of them.
      const r = store.get("resources", signal.facts.resourceId);
      const projects = r ? linkedProjects(store, r.id) : [];
      if (!r || projects[0] !== signal.projectId) return;
      const project =
        projects.length === 1 ? store.get("projects", projects[0]) : undefined;
      return {
        ownerId: r.ownerId,
        projectId: projects[0],
        title: project?.name ?? r.name,
        body,
        tag: operationsTag(r.id, signal.facts.key),
        url: operationsLink(projects[0]),
      };
    }
    case "account.needs_sign_in": {
      const c = store.get("connections", signal.facts.connectionId);
      if (!c) return;
      return {
        ownerId: c.ownerId,
        ...(signal.projectId && { projectId: signal.projectId }),
        title: c.name,
        body,
        tag: `connection:${c.id}`,
        url: signal.projectId ? operationsLink(signal.projectId) : "/",
      };
    }
    case "approval.waiting": {
      // Work asking for access: the owner signs it from the inbox.
      if (signal.facts.kind === "access") {
        const r = store.get("accessRequests", signal.facts.approvalId);
        if (!r) return;
        return {
          ownerId: r.ownerId,
          projectId: r.projectId,
          title: store.get("projects", r.projectId)?.name ?? r.connectionName,
          body,
          tag: `access-request:${r.id}`,
          url: "/",
        };
      }
      // Connection approvals wait for a passkey. A failure later replaces
      // this notice, under the same tag.
      const b = store.get("approvals", signal.facts.approvalId);
      if (!b) return;
      return {
        ownerId: b.ownerId,
        projectId: b.projectId,
        title: store.get("projects", b.projectId)?.name ?? b.resourceName,
        body,
        tag: operationsTag(b.resourceId, `batch:${b.id}`),
        url: operationsLink(b.projectId),
      };
    }
    case "approval.finished": {
      if (signal.facts.status === "done") return;
      const b = store.get("approvals", signal.facts.approvalId);
      if (!b) return;
      return {
        ownerId: b.ownerId,
        projectId: b.projectId,
        title: store.get("projects", b.projectId)?.name ?? b.resourceName,
        body,
        tag: operationsTag(b.resourceId, `batch:${b.id}`),
        url: operationsLink(b.projectId),
      };
    }
    default:
      return;
  }
}

/**
 * Push notifications for the owner: subscriptions, the outbox of notices that
 * session changes queue in their own transaction, and the loop that sends them.
 */
export function createPush(
  store: Store,
  domain: Pick<Domain, "limitPaused">,
  config: { dataDir: string; origin: string },
  fetcher: typeof fetch = fetch,
) {
  let keys: VapidKeys | undefined;
  const vapid = () => (keys ??= vapidKeys(config.dataDir));
  // The session each focused window shows, by owner and tab, whether or not
  // its browser receives push. Pushes about it reach none of the owner's
  // devices: they are reading it. Tabs report apart, so a tab that lost focus
  // late cannot clear the report of the tab that gained it. Kept in memory:
  // after a restart the windows report again within seconds.
  const presence = new Map<
    string,
    Map<string, { sessionId: string; until: number }>
  >();
  const watching = (ownerId: string, sessionId: string) =>
    [...(presence.get(ownerId)?.values() ?? [])].some(
      (seen) => seen.sessionId === sessionId && seen.until > Date.now(),
    );

  async function send(
    subscription: PushSubscription,
    message: PushMessage,
  ): Promise<PushResult> {
    try {
      const response = await fetcher(subscription.endpoint, {
        method: "POST",
        headers: {
          Authorization: vapidAuthorization(
            subscription.endpoint,
            vapid(),
            config.origin,
          ),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: String(noticeLifetime / 1000),
          Urgency: "high",
        },
        body: encryptPush(Buffer.from(JSON.stringify(message)), subscription),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      if (response.ok) return { status: "sent" };
      const error = `Push service answered ${response.status}`;
      if (response.status === 404 || response.status === 410)
        return { status: "gone", error };
      if (response.status === 429 || response.status >= 500)
        return { status: "retry", error };
      return { status: "failed", error };
    } catch (e) {
      return { status: "retry", error: (e as Error).message };
    }
  }
  /** Records how sending to a subscription went; a gone one is forgotten. */
  function record(subscription: PushSubscription, result: PushResult) {
    const current = store.get("pushSubscriptions", subscription.id);
    if (!current) return;
    if (result.status === "gone") store.remove("pushSubscriptions", current.id);
    else
      store.put("pushSubscriptions", {
        ...current,
        ...(result.status === "sent"
          ? { lastSentAt: now(), lastError: undefined }
          : { lastError: result.error }),
      });
  }

  // Notify: a signal the owner should hear about queues a notice in the
  // transaction that raised it, if the owner has a subscription. Wording is
  // the signal's summary (shared/notifications.ts, shared/ci.ts and
  // contract/operations.ts); tags keep one notice per session or check.
  // It subscribes after the automations: one that gives up its limited run
  // holds it, and only then does that pause need the owner.
  signals(store).subscribe("notify", (signal) => {
    if (signal.kind === "turn.needs_owner" && signal.sessionId) {
      const s = store.get("sessions", signal.sessionId);
      if (s?.status === "paused" && domain.limitPaused(s)) return;
    }
    const notice = pushFor(store, signal);
    if (notice) queue(notice);
  });
  /** Queues a notice for the owner's devices, in the caller's transaction. */
  function queue(notice: Notice) {
    if (
      !store.list("pushSubscriptions", { ownerId: notice.ownerId, limit: 1 })
        .length
    )
      return;
    store.put("pushes", {
      ...entity(),
      ...notice,
      delivered: [],
      attempts: 0,
      nextAttemptAt: now(),
    });
    wake();
  }

  async function deliver(notice: PushNotice) {
    const message: PushMessage = {
      title: notice.title,
      body: notice.body,
      tag: notice.tag,
      url: notice.url,
      sessionId: notice.sessionId,
      projectId: notice.projectId,
      timed: notice.timed,
    };
    const delivered = [...notice.delivered];
    let retry = false;
    for (const subscription of store.all("pushSubscriptions", {
      ownerId: notice.ownerId,
    })) {
      // Asked before each send: the owner may open the session meanwhile.
      if (notice.sessionId && watching(notice.ownerId, notice.sessionId)) {
        store.remove("pushes", notice.id);
        return;
      }
      if (delivered.includes(subscription.id)) continue;
      const result = await send(subscription, message);
      record(subscription, result);
      if (result.status === "retry") retry = true;
      else delivered.push(subscription.id);
    }
    const attempts = notice.attempts + 1;
    if (
      !retry ||
      attempts > retryDelays.length ||
      Date.parse(notice.createdAt) + noticeLifetime < Date.now()
    )
      store.remove("pushes", notice.id);
    else
      store.put("pushes", {
        ...notice,
        delivered,
        attempts,
        nextAttemptAt: new Date(
          Date.now() + retryDelays[attempts - 1],
        ).toISOString(),
      });
  }
  let running: Promise<void> | undefined,
    again = false,
    scheduled = false,
    retry: ReturnType<typeof setTimeout> | undefined;
  /** Sends every notice that is due, one drain at a time. */
  function drain(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        const due = store.all("pushes").filter((n) => n.nextAttemptAt <= now());
        for (const notice of due)
          await deliver(notice).catch((e) =>
            console.error(`Sending a push failed: ${(e as Error).message}`),
          );
      } while (again);
      // Come back for the earliest notice still waiting for a retry.
      const next = store
        .all("pushes")
        .map((n) => Date.parse(n.nextAttemptAt))
        .sort((a, b) => a - b)[0];
      clearTimeout(retry);
      if (next !== undefined) {
        retry = setTimeout(
          () => void drain(),
          Math.max(next - Date.now(), 1000),
        );
        retry.unref?.();
      }
    })()
      .catch((e) =>
        console.error(`Sending pushes failed: ${(e as Error).message}`),
      )
      .finally(() => (running = undefined));
    return running;
  }
  // Notices are queued inside a transaction: send them once it committed.
  function wake() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      void drain();
    }).unref?.();
  }
  // Notices a restart left behind.
  if (store.all("pushes").length) wake();

  return {
    publicKey: () => vapid().publicKey,
    devices: (ownerId: string): PushDevice[] =>
      store
        .all("pushSubscriptions", { ownerId })
        .map(({ id, label, createdAt, lastSentAt, lastError }) => ({
          id,
          label,
          createdAt,
          lastSentAt,
          lastError,
        })),
    /** Saves a browser's subscription; subscribing again updates it. */
    subscribe(
      ownerId: string,
      input: z.infer<typeof pushSubscriptionSchema>,
      userAgent?: string,
    ) {
      // One record per push address, whoever subscribed it last.
      const id = `push-${createHash("sha256").update(input.endpoint).digest("hex").slice(0, 32)}`;
      const known = store.get("pushSubscriptions", id);
      return store.put("pushSubscriptions", {
        ...(known ?? entity(id)),
        ownerId,
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        label: deviceLabel(userAgent),
        lastError: undefined,
      }).id;
    },
    unsubscribe(ownerId: string, id: string) {
      const known = store.get("pushSubscriptions", id);
      if (!known || known.ownerId !== ownerId) return false;
      store.remove("pushSubscriptions", id);
      return true;
    },
    /** Records which session a tab of the owner's shows in focus, or none. */
    present(
      ownerId: string,
      { tab, sessionId }: z.infer<typeof presenceSchema>,
    ) {
      const tabs = new Map(
        [...(presence.get(ownerId) ?? [])].filter(
          ([other, seen]) => other !== tab && seen.until > Date.now(),
        ),
      );
      if (sessionId)
        tabs.set(tab, { sessionId, until: Date.now() + presenceLifetime });
      if (tabs.size) presence.set(ownerId, tabs);
      else presence.delete(ownerId);
    },
    /** Sends a test notification to one device now and reports the outcome. */
    async test(ownerId: string, id: string) {
      const subscription = store.get("pushSubscriptions", id);
      if (!subscription || subscription.ownerId !== ownerId) return;
      const result = await send(subscription, {
        title: "Workbench",
        body: "Push notifications reach this device.",
        tag: "test",
        url: "/",
      });
      record(subscription, result);
      return result;
    },
    queue,
    drain,
    stop: () => clearTimeout(retry),
  };
}
