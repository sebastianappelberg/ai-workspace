import { assertPrivateMode } from "./private-mode.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  verify,
} from "node:crypto";
import { mkdtempDisposableSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import {
  deviceLabel,
  encryptPush,
  vapidAuthorization,
  vapidKeys,
} from "../server/push.ts";
import {
  deliveryNotification,
  turnNotification,
} from "../shared/notifications.ts";
import { closeAfterTest, configured, rated } from "./fixtures.ts";

const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url");

// RFC 8291, Appendix A.
const rfc = {
  plaintext: "When I grow up, I want to be a watermelon",
  senderPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  receiverPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  receiverPublic:
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  message:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

/** What a browser does with a push message (RFC 8291, section 3). */
function decrypt(
  body: Buffer,
  receiver: { privateKey: string; publicKey: string; auth: string },
) {
  const salt = body.subarray(0, 16),
    keyLength = body[20],
    senderKey = body.subarray(21, 21 + keyLength);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(unb64(receiver.privateKey));
  const hkdf = (
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    n: number,
  ) => Buffer.from(hkdfSync("sha256", ikm, salt, info, n));
  const ikm = hkdf(
    ecdh.computeSecret(senderKey),
    unb64(receiver.auth),
    Buffer.concat([
      Buffer.from("WebPush: info\0"),
      unb64(receiver.publicKey),
      senderKey,
    ]),
    32,
  );
  const key = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const record = body.subarray(21 + keyLength);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(record.subarray(-16));
  const padded = Buffer.concat([
    decipher.update(record.subarray(0, -16)),
    decipher.final(),
  ]);
  assert.equal(padded.at(-1), 2, "the only record is the last");
  return padded.subarray(0, -1).toString();
}

test("push messages are encrypted exactly as RFC 8291 specifies", () => {
  const body = encryptPush(
    Buffer.from(rfc.plaintext),
    { p256dh: rfc.receiverPublic, auth: rfc.auth },
    { privateKey: rfc.senderPrivate },
    unb64(rfc.salt),
  );
  assert.equal(b64(body), rfc.message);
});

test("each push message has a fresh key and salt and decrypts for its browser", () => {
  const browser = createECDH("prime256v1");
  browser.generateKeys();
  const receiver = {
    privateKey: b64(browser.getPrivateKey()),
    publicKey: b64(browser.getPublicKey()),
    auth: b64(Buffer.alloc(16, 7)),
  };
  const subscription = { p256dh: receiver.publicKey, auth: receiver.auth };
  const first = encryptPush(Buffer.from("hello"), subscription),
    second = encryptPush(Buffer.from("hello"), subscription);
  assert.notDeepEqual(first.subarray(0, 86), second.subarray(0, 86));
  assert.equal(decrypt(first, receiver), "hello");
  assert.equal(decrypt(second, receiver), "hello");
});

test("the VAPID key is created once, privately, and signs for the push service's origin", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "push-keys-"));
  const keys = vapidKeys(dir.path);
  assert.equal(vapidKeys(dir.path).publicKey, keys.publicKey);
  assertPrivateMode(join(dir.path, "push.json"));
  assert.equal(unb64(keys.publicKey).length, 65);
  const header = vapidAuthorization(
    "https://web.push.apple.com/QGuQyavXutnMH/abc",
    keys,
    "https://work.example.com",
    1_900_000_000,
  );
  const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
  assert.equal(k, keys.publicKey);
  const [h, claims, signature] = token.split(".");
  assert.deepEqual(JSON.parse(unb64(h).toString()), {
    typ: "JWT",
    alg: "ES256",
  });
  assert.deepEqual(JSON.parse(unb64(claims).toString()), {
    aud: "https://web.push.apple.com",
    exp: 1_900_000_000,
    sub: "https://work.example.com",
  });
  const raw = unb64(keys.publicKey);
  const publicKey = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64(raw.subarray(1, 33)),
      y: b64(raw.subarray(33)),
    },
    format: "jwk",
  });
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${h}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      unb64(signature),
    ),
  );
});

test("turn notifications follow busy sessions that stop where the owner is needed", () => {
  assert.equal(
    turnNotification("working", { status: "idle" }),
    "Turn finished",
  );
  assert.equal(
    turnNotification("queued", { status: "question" }),
    "Agent has a question",
  );
  assert.equal(
    turnNotification("working", { status: "review" }),
    "Review ready",
  );
  assert.equal(
    turnNotification("working", { status: "blocked" }),
    "Turn failed",
  );
  assert.equal(
    turnNotification("working", { status: "paused" }),
    "Paused: resume when ready",
  );
  assert.equal(turnNotification("idle", { status: "idle" }), undefined);
  assert.equal(turnNotification(undefined, { status: "idle" }), undefined);
  assert.equal(turnNotification("working", { status: "queued" }), undefined);
  assert.equal(
    turnNotification("working", { status: "idle", archivedAt: "now" }),
    undefined,
  );
  for (const status of ["idle", "question", "blocked", "paused"] as const)
    assert.equal(
      turnNotification("working", { status, reportTurn: true }),
      undefined,
      "a report-back turn retells what already alerted the owner",
    );
});

test("a delivery's step leaves the alert to the delivery, unless it needs the owner", () => {
  const delivery = (status: "ready" | "blocked" | "owner_review") => ({
    status,
    ownsLastTurn: true,
  });
  for (const stopped of ["ready", "blocked"] as const)
    assert.equal(
      turnNotification("working", {
        status: "review",
        delivery: delivery(stopped),
      }),
      undefined,
    );
  assert.equal(
    turnNotification("working", {
      status: "question",
      delivery: delivery("blocked"),
    }),
    "Agent has a question",
  );
  assert.equal(
    turnNotification("working", {
      status: "paused",
      delivery: delivery("blocked"),
    }),
    "Paused: resume when ready",
  );
  // An ordinary turn after the delivery stopped is news of its own.
  assert.equal(
    turnNotification("working", {
      status: "idle",
      delivery: { status: "blocked", ownsLastTurn: false },
    }),
    "Turn finished",
  );
  assert.equal(
    turnNotification("working", {
      status: "idle",
      delivery: delivery("owner_review"),
    }),
    "Turn finished",
  );
});

test("delivery notifications name what stopped, once", () => {
  const stopped = (fields: object = {}) => ({
    mode: "merge_main" as const,
    status: "blocked" as const,
    findings: 0,
    ...fields,
  });
  const session = { status: "review" as const };
  assert.equal(
    deliveryNotification("reviewing", stopped({ findings: 2 }), session),
    "Review failed: 2 issues remain",
  );
  assert.equal(
    deliveryNotification("reviewing", stopped({ findings: 1 }), session),
    "Review failed: 1 issue remains",
  );
  assert.equal(
    deliveryNotification("ready", stopped(), session),
    "Merge failed",
  );
  assert.equal(
    deliveryNotification("ready", stopped({ mode: "draft_pr" }), session),
    "Draft PR failed",
  );
  assert.equal(deliveryNotification("blocked", stopped(), session), undefined);
  assert.equal(
    deliveryNotification("draft", stopped({ changedByOwner: true }), session),
    undefined,
  );
  assert.equal(
    deliveryNotification("ready", stopped(), { status: "paused" }),
    undefined,
  );
  assert.equal(
    deliveryNotification("ready", stopped(), {
      status: "review",
      archivedAt: "now",
    }),
    undefined,
  );
  const draft = {
    mode: "draft_pr" as const,
    status: "draft" as const,
    findings: 0,
  };
  assert.equal(deliveryNotification("ready", draft, session), "Draft PR ready");
  assert.equal(deliveryNotification("checks", draft, session), undefined);
  assert.equal(
    deliveryNotification("reviewing", { ...draft, status: "ready" }, session),
    undefined,
  );
});

test("store observers see each committed change once, from before to after", () => {
  const store = new Store();
  const seen: [string | undefined, string][] = [];
  store.observe("meta", (before, after) =>
    seen.push([before?.value, after.value]),
  );
  const record = { id: "m", createdAt: "", updatedAt: "", value: "a" };
  store.put("meta", record);
  store.transaction(() => {
    store.put("meta", { ...record, value: "b" });
    store.put("meta", { ...record, value: "c" });
  });
  assert.throws(() =>
    store.transaction(() => {
      store.put("meta", { ...record, value: "d" });
      throw new Error("undone");
    }),
  );
  store.put("meta", { ...record, value: "e" });
  assert.deepEqual(seen, [
    [undefined, "a"],
    ["a", "c"],
    ["c", "e"],
  ]);
});

const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  dataDir: "",
};
const endpoint = "https://fcm.googleapis.com/fcm/send/device-1";
function setup(t: TestContext, answer: (url: string) => number = () => 201) {
  const domain = new Domain(closeAfterTest(t, new Store())),
    store = domain.store;
  const dataDir = mkdtempSync(join(tmpdir(), "push-app-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  configured(store);
  const project = domain.createProject("local-owner", "Test"),
    session = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Discuss",
      requestId: "initial",
    });
  const browser = createECDH("prime256v1");
  browser.generateKeys();
  const receiver = {
    privateKey: b64(browser.getPrivateKey()),
    publicKey: b64(browser.getPublicKey()),
    auth: b64(Buffer.alloc(16, 3)),
  };
  const sent: { url: string; headers: Headers; message: any }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: new Headers(init.headers),
      message: JSON.parse(decrypt(init.body as Buffer, receiver)),
    });
    return new Response(null, { status: answer(url) });
  }) as typeof fetch;
  const gateway: Gateway = { call: async () => ({ ok: true }) };
  const app = createApp(
    store,
    { ...config, dataDir },
    gateway,
    undefined,
    undefined,
    fetcher,
  );
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`,
        "user-agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const subscription = {
    endpoint,
    keys: { p256dh: receiver.publicKey, auth: receiver.auth },
  };
  return { domain, store, session, request, sent, subscription };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a turn that stops pushes to the owner's devices, and nothing else does", async (t) => {
  const { domain, store, session, request, sent, subscription } = setup(t);
  // Without a device, nothing is queued.
  const first = domain.claim()!;
  domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(store.all("pushes").length, 0);

  const added = await request("/api/push/subscriptions", "POST", subscription);
  assert.equal(added.status, 200);
  const { id } = await added.json();
  // Subscribing again keeps one device.
  assert.equal(
    (
      await (
        await request("/api/push/subscriptions", "POST", subscription)
      ).json()
    ).id,
    id,
  );
  const listed = await (await request("/api/push")).json();
  assert.equal(unb64(listed.publicKey).length, 65);
  assert.deepEqual(
    listed.devices.map((d: any) => [d.id, d.label]),
    [[id, "iPhone · Safari"]],
  );

  domain.message(session.id, "local-owner", {
    content: "Continue",
    attachments: [],
    requestId: "second",
  });
  const second = domain.claim()!;
  await settle();
  assert.equal(sent.length, 0, "starting a turn does not notify");
  domain.complete(second.execution.id, second.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, endpoint);
  assert.match(sent[0].headers.get("authorization")!, /^vapid t=.+, k=.+$/);
  assert.equal(sent[0].headers.get("content-encoding"), "aes128gcm");
  assert.deepEqual(sent[0].message, {
    title: store.require("sessions", session.id).title,
    body: "Turn finished",
    tag: `turn:${session.id}`,
    url: `/?session=${session.id}`,
    sessionId: session.id,
  });
  assert.equal(store.all("pushes").length, 0, "a delivered notice is removed");
  assert.ok(store.require("pushSubscriptions", id).lastSentAt);

  // A step that queues the next one in the same transaction is not a stop.
  const s = store.require("sessions", session.id);
  store.transaction(() => {
    store.put("sessions", { ...s, status: "working" });
  });
  store.transaction(() => {
    store.put("sessions", { ...s, status: "review" });
    store.put("sessions", { ...s, status: "queued" });
  });
  await settle();
  assert.equal(sent.length, 1);
});

test("a report-back turn pushes nothing, while the owner's turns around it still do", async (t) => {
  const { domain, store, session, request, sent, subscription } = setup(t);
  const opening = domain.claim()!;
  domain.complete(opening.execution.id, opening.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(
    (await request("/api/push/subscriptions", "POST", subscription)).status,
    200,
  );
  const run = async (outcome: "succeeded" | "failed", question = false) => {
    const turn = domain.claim()!;
    domain.complete(turn.execution.id, turn.execution.leaseToken!, {
      status: outcome,
      output: "Summary",
      ...(question && { question: true }),
    });
    await settle();
    return sent.splice(0).map((p) => p.message.body);
  };
  const report = () =>
    domain.reportToWorkspace(
      "local-owner",
      { sessionId: session.id },
      "### Another session\nOutcome: the turn finished",
    );
  // Whether it summarizes, asks or fails, the reported sessions already spoke.
  for (const [outcome, question] of [
    ["succeeded", false],
    ["succeeded", true],
    ["failed", false],
  ] as const) {
    report();
    assert.equal(store.require("sessions", session.id).reportTurn, true);
    assert.deepEqual(await run(outcome, question), []);
  }
  // The owner's turns before and after a report still notify.
  domain.message(session.id, "local-owner", {
    content: "Continue",
    attachments: [],
    requestId: "owner-turn",
  });
  report();
  assert.equal(
    store.require("sessions", session.id).reportTurn,
    undefined,
    "the turn that runs next decides",
  );
  assert.deepEqual(await run("succeeded"), ["Turn finished"]);
  domain.message(session.id, "local-owner", {
    content: "And again",
    attachments: [],
    requestId: "owner-turn-2",
  });
  assert.deepEqual(await run("succeeded"), [], "the report between is quiet");
  assert.deepEqual(await run("succeeded"), ["Turn finished"]);
});

test("a device showing the session in a focused window gets no push about it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, session, request, sent, subscription } = setup(t);
  const phone = (
    await (
      await request("/api/push/subscriptions", "POST", subscription)
    ).json()
  ).id;
  const laptop = (
    await (
      await request("/api/push/subscriptions", "POST", {
        ...subscription,
        endpoint: `${endpoint}-laptop`,
      })
    ).json()
  ).id;
  const present = (id: string, sessionId: string | null, tab = "tab-1") =>
    request(`/api/push/subscriptions/${id}/presence`, "PUT", {
      tab,
      sessionId,
    });
  const stop = async () => {
    const s = store.require("sessions", session.id);
    store.put("sessions", { ...s, status: "working" });
    store.put("sessions", { ...s, status: "idle" });
    await settle();
  };
  const reached = () => sent.splice(0).map((p) => p.url);

  assert.equal((await present(phone, session.id)).status, 200);
  await stop();
  assert.deepEqual(reached(), [`${endpoint}-laptop`], "only the phone looks");
  assert.equal(store.all("pushes").length, 0, "a skipped device is done");

  await present(phone, "another-session");
  await stop();
  assert.deepEqual(reached().sort(), [endpoint, `${endpoint}-laptop`]);

  await present(phone, session.id);
  await present(phone, null);
  await stop();
  assert.equal(reached().length, 2, "leaving the session clears it");

  // Switching tabs: the tab that lost focus reports after the one that
  // gained it, and its late report clears only its own.
  await present(phone, "another-session", "tab-1");
  await present(phone, session.id, "tab-2");
  await present(phone, null, "tab-1");
  await stop();
  assert.deepEqual(reached(), [`${endpoint}-laptop`], "tab 2 still shows it");
  await present(phone, null, "tab-2");
  await stop();
  assert.equal(reached().length, 2);

  // A report lapses unless the window renews it.
  await present(phone, session.id);
  t.mock.timers.tick(30_000);
  await stop();
  assert.equal(reached().length, 1);
  t.mock.timers.tick(16_000);
  await stop();
  assert.equal(reached().length, 2, "a suspended app stops counting");

  store.put("pushSubscriptions", {
    ...store.require("pushSubscriptions", laptop),
    id: "someone-else",
    ownerId: "other",
  });
  assert.equal((await present("someone-else", session.id)).status, 404);
  assert.equal((await present("unknown", session.id)).status, 404);
  assert.equal((await present(phone, "")).status, 400);
  assert.equal(
    (
      await request(`/api/push/subscriptions/${phone}/presence`, "PUT", {
        sessionId: session.id,
      })
    ).status,
    400,
    "a report names its tab",
  );
  assert.equal(
    (
      await request(
        `/api/push/subscriptions/${phone}/presence`,
        "PUT",
        { sessionId: session.id },
        { origin: "https://attacker.example" },
      )
    ).status,
    403,
  );
});

test("push subscriptions only reach known push services and unsubscribe when gone", async (t) => {
  let status = 201;
  const { store, session, request, sent, subscription } = setup(
    t,
    () => status,
  );
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/x",
    "https://127.0.0.1/rpc",
    "https://fcm.googleapis.com.evil.example/x",
    "https://fcm.googleapis.com:8443/x",
  ])
    assert.equal(
      (
        await request("/api/push/subscriptions", "POST", {
          ...subscription,
          endpoint: bad,
        })
      ).status,
      400,
      bad,
    );
  const { id } = await (
    await request("/api/push/subscriptions", "POST", subscription)
  ).json();
  assert.deepEqual(
    await (await request(`/api/push/subscriptions/${id}/test`, "POST")).json(),
    { status: "sent" },
  );
  assert.equal(
    sent.at(-1)!.message.body,
    "Push notifications reach this device.",
  );

  status = 500;
  const s = store.require("sessions", session.id);
  store.put("sessions", { ...s, status: "working" });
  store.put("sessions", { ...s, status: "idle" });
  await settle();
  const [retried] = store.all("pushes");
  assert.equal(retried.attempts, 1, "a failing push service is retried");
  assert.ok(retried.nextAttemptAt > new Date().toISOString());
  assert.equal(
    store.require("pushSubscriptions", id).lastError,
    "Push service answered 500",
  );

  status = 410;
  assert.equal(
    (await (await request(`/api/push/subscriptions/${id}/test`, "POST")).json())
      .status,
    "gone",
  );
  assert.equal(store.get("pushSubscriptions", id), undefined);
  assert.equal(
    (await request(`/api/push/subscriptions/${id}`, "DELETE")).status,
    404,
  );
});

test("devices are removed only by their owner, from the workspace's own origin", async (t) => {
  const { store, request, subscription } = setup(t);
  const { id } = await (
    await request("/api/push/subscriptions", "POST", subscription)
  ).json();
  store.put("pushSubscriptions", {
    ...store.require("pushSubscriptions", id),
    id: "someone-else",
    ownerId: "other",
  });
  assert.equal(
    (await request("/api/push/subscriptions/someone-else", "DELETE")).status,
    404,
  );
  assert.equal(
    (await request("/api/push/subscriptions/someone-else/test", "POST")).status,
    404,
  );
  assert.equal(
    (
      await request(`/api/push/subscriptions/${id}`, "DELETE", undefined, {
        origin: "https://attacker.example",
      })
    ).status,
    403,
  );
  assert.equal(
    (await request(`/api/push/subscriptions/${id}`, "DELETE")).status,
    200,
  );
  assert.deepEqual((await (await request("/api/push")).json()).devices, []);
});

test("device labels name the phone or computer and its browser", () => {
  assert.equal(
    deviceLabel(
      "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36",
    ),
    "Android · Chrome",
  );
  assert.equal(
    deviceLabel(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:131.0) Gecko/20100101 Firefox/131.0",
    ),
    "Mac · Firefox",
  );
  assert.equal(deviceLabel(undefined), "Browser");
});

test("a merge sends one alert per outcome, and none while it retries", async (t) => {
  const { domain, store, session, request, sent, subscription } = setup(t);
  await request("/api/push/subscriptions", "POST", subscription);
  const first = domain.claim()!;
  domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "a".repeat(40),
  });
  await settle();
  sent.length = 0;
  const project = store.require("projects", session.projectId);
  store.put("projects", {
    ...project,
    sources: [
      {
        id: "repo",
        name: "owner/app",
        profile: "git_source",
        remote: "https://github.com/owner/app",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const finish = (result: object = {}) => {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  };
  const clean = { mainRevision: "c".repeat(40), conflictPaths: [] };
  const failing = rated({ L1: "a.ts:1", L2: "a.ts:2" });

  // A failed review, a repair, a crashed re-review and its automatic retry:
  // all silent.
  const d = domain.requestMerge(session.id, "local-owner", "merge");
  // The re-review rates both again, so they stay open.
  const again = rated({ L1: "a.ts:1", L2: "a.ts:2" }, ["L1", "L2"]);
  finish(clean);
  finish(failing);
  finish();
  const crashed = domain.claim()!;
  domain.complete(crashed.execution.id, crashed.execution.leaseToken!, {
    status: "failed",
    output: "",
    error: "Crashed",
  });
  finish(clean);
  await settle();
  assert.equal(sent.length, 0, "nothing while the merge is still trying");
  // The retried review stops the repairs: the one outcome the owner hears.
  finish(again);
  await settle();
  assert.deepEqual(
    sent.map((s) => s.message.body),
    ["Review failed: 2 issues remain"],
  );
  sent.length = 0;

  // A failed push, with nothing running, alerts just the same.
  domain.retryDeliveryReview(session.id, "local-owner", "retry");
  finish(clean);
  finish();
  finish(rated({}, ["L1", "L2"]));
  await settle();
  assert.equal(sent.length, 0, "a passing review on the way to a merge");
  assert.equal(store.require("deliveries", d.id).status, "ready");
  domain.updateDelivery(d.id, { status: "blocked", error: "push rejected" });
  await settle();
  assert.deepEqual(
    sent.map((s) => s.message.body),
    ["Merge failed"],
  );
  sent.length = 0;

  // An ordinary turn while it stays stopped still reports its own end.
  domain.message(session.id, "local-owner", {
    content: "Why did that fail?",
    attachments: [],
    requestId: "ask",
  });
  finish();
  await settle();
  assert.deepEqual(
    sent.map((s) => s.message.body),
    ["Turn finished"],
  );
});

test("a follow-up turn on an open draft PR reports its own end, not a failed delivery", async (t) => {
  const { domain, store, session, request, sent, subscription } = setup(t);
  await request("/api/push/subscriptions", "POST", subscription);
  const finish = (result: object = {}) => {
    const job = domain.claim()!;
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  };
  finish();
  await settle();
  const project = store.require("projects", session.projectId);
  store.put("projects", {
    ...project,
    sources: [
      {
        id: "repo",
        name: "owner/app",
        profile: "git_source",
        remote: "https://github.com/owner/app",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  finish({ review: { passed: true, findings: [], items: [] } });
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    prNumber: 1,
    prUrl: "https://github.com/owner/app/pull/1",
    status: "draft" as const,
  });
  await settle();
  sent.length = 0;

  domain.message(session.id, "local-owner", {
    content: "Rename the filter",
    attachments: [],
    requestId: "follow-up",
    mode: "build",
  });
  const turn = domain.claim()!;
  assert.equal(turn.execution.editable, true);
  await settle();
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(sent.length, 0, "starting the owner's own change is no failure");
  domain.complete(turn.execution.id, turn.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "b".repeat(40),
  });
  await settle();
  assert.deepEqual(
    sent.map((s) => s.message.body),
    ["Turn finished"],
  );
});

test("a merge pushes a link to the session, once, even when it archives the session", async (t) => {
  const { domain, store, session, request, sent, subscription } = setup(t);
  await request("/api/push/subscriptions", "POST", subscription);
  const first = domain.claim()!;
  domain.complete(first.execution.id, first.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  await settle();
  sent.length = 0;
  const project = store.require("projects", session.projectId);
  store.put("projects", {
    ...project,
    sources: [
      {
        id: "repo",
        name: "owner/app",
        profile: "git_source",
        remote: "https://github.com/owner/app",
      },
    ],
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  const review = domain.claim()!;
  domain.complete(review.execution.id, review.execution.leaseToken!, {
    status: "succeeded",
    output: "Reviewed",
    revision: "a".repeat(40),
    review: { passed: true, findings: [], items: [] },
  });
  await settle();
  assert.equal(sent.length, 0, "a passing review is not worth an alert");
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    prNumber: 1,
    prUrl: "https://github.com/owner/app/pull/1",
    status: "draft" as const,
  });
  await settle();
  assert.deepEqual(
    sent.map((s) => s.message.body),
    ["Draft PR ready"],
  );
  sent.length = 0;
  domain.updateDelivery(d.id, { status: "merged" });
  await settle();
  assert.ok(store.require("sessions", session.id).archivedAt);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.body, "Merged");
  assert.equal(sent[0].message.url, `/?session=${session.id}`);
  assert.throws(
    () => domain.updateDelivery(d.id, { status: "merged" }),
    /moved on/,
  );
  await settle();
  assert.equal(sent.length, 1, "a repeated report stays quiet");
});
