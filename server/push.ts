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
import { filesChangedAfterReview } from "./delivery-machine.ts";
import type { Store } from "./store.ts";
import { entity, now } from "./store.ts";
import type {
  Delivery,
  DeliverySignal,
  PushDevice,
  PushNotice,
  PushSubscription,
  Session,
} from "../shared/types.ts";
import {
  deliveryNotification,
  mergedNotice,
  sessionLink,
  turnNotification,
  turnTag,
} from "../shared/notifications.ts";
import { summarize } from "./operations-batches.ts";
import { ciHeadline } from "../shared/ci.ts";
import {
  batchTerminal,
  operationsLink,
  operationsNotification,
  operationsTag,
} from "../shared/operations.ts";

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
 * How long a device's report of the session it shows counts. A focused window
 * renews it every 30 seconds (web/notifications.ts), so an app the phone
 * suspended without a word stops counting soon after.
 */
const presenceLifetime = 45_000;
export const presenceSchema = z.object({
  /** The reporting tab: each tab of a browser reports for itself. */
  tab: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(200).nullable(),
});

/** What the session list and alerts read of a session's open delivery. */
export function deliverySignal(store: Store, d: Delivery): DeliverySignal {
  const last = store
    .list("executions", { sessionId: d.sessionId, newest: true, limit: 20 })
    .find((e) => e.status !== "queued");
  return {
    mode: d.mode,
    status: d.status,
    findings: d.findings.length,
    ownsLastTurn: last?.deliveryId === d.id,
    changedByOwner: d.error === filesChangedAfterReview,
  };
}

/**
 * Push notifications for the owner: subscriptions, the outbox of notices that
 * session changes queue in their own transaction, and the loop that sends them.
 */
export function createPush(
  store: Store,
  config: { dataDir: string; origin: string },
  fetcher: typeof fetch = fetch,
) {
  let keys: VapidKeys | undefined;
  const vapid = () => (keys ??= vapidKeys(config.dataDir));
  // The session each focused window shows, by device and tab. Pushes about
  // it skip that device: a banner there would only repeat what is on screen.
  // Tabs report apart, so a tab that lost focus late cannot clear the report
  // of the tab that gained it. Kept in memory: after a restart the windows
  // report again within seconds.
  const presence = new Map<
    string,
    Map<string, { sessionId: string; until: number }>
  >();
  const watching = (deviceId: string, sessionId?: string) =>
    [...(presence.get(deviceId)?.values() ?? [])].some(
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

  // A session whose turn stopped where the owner is needed queues a notice
  // in the transaction that changed it, if the owner has a subscription.
  const notify = (session: Session, body: string) => {
    if (
      !store.list("pushSubscriptions", { ownerId: session.ownerId, limit: 1 })
        .length
    )
      return;
    store.put("pushes", {
      ...entity(),
      ownerId: session.ownerId,
      sessionId: session.id,
      title: session.title,
      body,
      tag: turnTag(session.id),
      url: sessionLink(session.id),
      delivered: [],
      attempts: 0,
      nextAttemptAt: now(),
    });
    wake();
  };
  store.observe("sessions", (before, after) => {
    if (!turnNotification(before?.status, after)) return;
    const [latest] = store.list("deliveries", {
      sessionId: after.id,
      newest: true,
      limit: 1,
    });
    const delivery =
      latest && !["merged", "closed"].includes(latest.status)
        ? deliverySignal(store, latest)
        : undefined;
    const body = turnNotification(before?.status, { ...after, delivery });
    if (body) notify(after, body);
  });
  // Observers run once the transaction committed, so a delivery and a turn
  // that ended together read each other's final state and only one speaks.
  store.observe("deliveries", (before, after) => {
    // CI failing on a merged commit is news even though the merge itself is done.
    if (
      after.ci &&
      before?.ci?.status !== after.ci.status &&
      (after.ci.status === "failed" ||
        (after.ci.status === "timed_out" && after.ci.failures.length))
    )
      return notify(
        store.require("sessions", after.sessionId),
        ciHeadline(after.ci).slice(0, 200),
      );
    if (before?.status === after.status) return;
    const session = store.require("sessions", after.sessionId);
    // A merge usually archives its session, which turn notices leave out, and
    // this link is how the owner finds it again to continue.
    if (after.status === "merged") return notify(session, mergedNotice);
    const body = deliveryNotification(
      before?.status,
      deliverySignal(store, after),
      session,
    );
    if (body) notify(session, body);
  });

  // A connection that went down, recovered or stopped being trusted does the
  // same; the debounce in shared/operations.ts has already ruled out blips.
  store.observe("connections", (before, after) => {
    const notices = operationsNotification(before, after);
    if (
      !notices.length ||
      !store.list("pushSubscriptions", { ownerId: after.ownerId, limit: 1 })
        .length
    )
      return;
    const project = store.get("projects", after.projectId);
    for (const { key, body } of notices)
      store.put("pushes", {
        ...entity(),
        ownerId: after.ownerId,
        projectId: after.projectId,
        title: project?.name ?? after.name,
        body,
        tag: operationsTag(after.id, key),
        url: operationsLink(after.projectId),
        delivered: [],
        attempts: 0,
        nextAttemptAt: now(),
      });
    wake();
  });

  // A platform token that stopped working tells the owner once, for every
  // site it watched, not once per site.
  store.observe("providerAccounts", (before, after) => {
    if (
      after.status !== "needs_sign_in" ||
      !before ||
      before.status === "needs_sign_in" ||
      before.status === "connecting" ||
      !store.list("pushSubscriptions", { ownerId: after.ownerId, limit: 1 })
        .length
    )
      return;
    const watched = store
      .all("connections", { ownerId: after.ownerId })
      .filter((c) => c.accountId === after.id);
    store.put("pushes", {
      ...entity(),
      ownerId: after.ownerId,
      ...(watched[0] && { projectId: watched[0].projectId }),
      title: after.name,
      body: `${after.name} no longer accepts the workbench's token${watched.length ? `, so ${watched.length === 1 ? "1 site isn't" : `${watched.length} sites aren't`} being watched` : ""}. Replace it in Settings → Accounts.`,
      tag: `account:${after.id}`,
      url: watched[0] ? operationsLink(watched[0].projectId) : "/",
      delivered: [],
      attempts: 0,
      nextAttemptAt: now(),
    });
    wake();
  });

  // A batch the owner applied tells them once how it went, whoever proposed it.
  store.observe("opsBatches", (before, after) => {
    if (
      before?.status === after.status ||
      !["done", "partial", "failed"].includes(after.status) ||
      (before && batchTerminal.has(before.status)) ||
      !store.list("pushSubscriptions", { ownerId: after.ownerId, limit: 1 })
        .length
    )
      return;
    const project = store.get("projects", after.projectId);
    store.put("pushes", {
      ...entity(),
      ownerId: after.ownerId,
      projectId: after.projectId,
      title: project?.name ?? after.connectionName,
      body:
        after.status === "failed" && after.error
          ? `A batch on ${after.queueTitle} didn't run: ${after.error.slice(0, 150)}`
          : `Batch on ${after.queueTitle}: ${summarize(after)}.`,
      tag: operationsTag(after.connectionId, `batch:${after.id}`),
      url: operationsLink(after.projectId),
      delivered: [],
      attempts: 0,
      nextAttemptAt: now(),
    });
    wake();
  });

  async function deliver(notice: PushNotice) {
    const message: PushMessage = {
      title: notice.title,
      body: notice.body,
      tag: notice.tag,
      url: notice.url,
      sessionId: notice.sessionId,
      projectId: notice.projectId,
    };
    const delivered = [...notice.delivered];
    let retry = false;
    for (const subscription of store.all("pushSubscriptions", {
      ownerId: notice.ownerId,
    })) {
      if (delivered.includes(subscription.id)) continue;
      if (watching(subscription.id, notice.sessionId)) {
        delivered.push(subscription.id);
        continue;
      }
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
    /** Records which session a device shows in a focused window, or none. */
    present(
      ownerId: string,
      id: string,
      { tab, sessionId }: z.infer<typeof presenceSchema>,
    ) {
      const known = store.get("pushSubscriptions", id);
      if (!known || known.ownerId !== ownerId) return false;
      const tabs = new Map(
        [...(presence.get(id) ?? [])].filter(
          ([other, seen]) => other !== tab && seen.until > Date.now(),
        ),
      );
      if (sessionId)
        tabs.set(tab, { sessionId, until: Date.now() + presenceLifetime });
      if (tabs.size) presence.set(id, tabs);
      else presence.delete(id);
      return true;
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
    drain,
    stop: () => clearTimeout(retry),
  };
}
