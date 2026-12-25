import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { previewOwnerToken } from "../server/auth.ts";
import { config } from "./fixtures.ts";
import { setup, ownerCookie } from "./api-fixture.ts";

test("project documents keep immutable revisions and reject duplicate identities", async (t) => {
  const { request, project } = setup(t);
  const document = {
    id: "document",
    name: "Notes",
    content: "First",
    version: 1,
  };
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        documents: [document],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        documents: [{ ...document, content: "Second", version: 99 }],
      })
    ).status,
    200,
  );
  const response = await request(
    `/api/projects/${project.id}/documents/document/revisions`,
  );
  const rows = await response.json();
  assert.deepEqual(
    rows.map((r: any) => [r.version, r.content]),
    [
      [1, "First"],
      [2, "Second"],
    ],
  );
  assert.equal(
    (
      await request(`/api/projects/${project.id}`, "PATCH", {
        documents: [document, document],
      })
    ).status,
    400,
  );
});

test("workers record plans but no longer diffs, and the view lists each result once", async (t) => {
  const { request, domain, session } = setup(t);
  const job = domain.claim()!;
  const evidence = (artifact: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/evidence`,
      "POST",
      { leaseToken: job.execution.leaseToken, artifact },
      { Authorization: "Bearer worker-test-secret" },
    );
  const plan = (content: string) => ({
    action: "create",
    requestId: content,
    kind: "plan",
    name: "Plan",
    content,
    mime: "text/markdown",
  });
  const created = await evidence(plan("First"));
  assert.equal(created.status, 200);
  const { artifact } = await created.json();
  assert.equal(
    (
      await evidence({
        ...plan("Second"),
        action: "update",
        artifactId: artifact.artifactId,
        expectedVersionId: artifact.id,
      })
    ).status,
    200,
  );
  const diff = await evidence({
    kind: "diff",
    name: "Current changes",
    content: "",
    mime: "text/plain",
  });
  assert.equal(diff.status, 400);
  const view = await (await request(`/api/sessions/${session.id}`)).json();
  assert.deepEqual(
    view.artifacts.map((a: any) => [a.name, a.version, a.content]),
    [["Plan", 2, "Second"]],
  );
  assert.deepEqual(
    view.artifactIndex.map((a: any) => [a.name, a.version, a.executionId]),
    [
      ["Plan", 1, job.execution.id],
      ["Plan", 2, job.execution.id],
    ],
  );
});

test("preview owner credentials are redacted from stored evidence and diagnostics", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  const job = domain.claim()!;
  const credential = previewOwnerToken(config.workerToken!, session.id);
  const content = [
    `WORKBENCH_OWNER_TOKEN=${credential}`,
    JSON.stringify({ WORKBENCH_OWNER_TOKEN: credential }),
    JSON.stringify([`WORKBENCH_OWNER_TOKEN=${credential}`]),
    `X-Workbench-Owner: ${credential}`,
    JSON.stringify({ "x-workbench-owner": credential }),
    "Preview ready on port 5173",
  ].join("\n");
  const recorded = await request(
    `/api/worker/executions/${job.execution.id}/evidence`,
    "POST",
    {
      leaseToken: job.execution.leaseToken,
      artifact: {
        action: "create",
        requestId: "command-output",
        kind: "test",
        name: "Command output",
        content,
        mime: "text/plain",
      },
    },
    { Authorization: "Bearer worker-test-secret" },
  );
  assert.equal(recorded.status, 200);
  const artifact = store.latestArtifact(session.id, "test", "Command output")!;
  const check = (value: string) => {
    assert.ok(!value.includes(credential));
    assert.ok(value.includes("[redacted]"));
    assert.ok(value.includes("Preview ready on port 5173"));
  };
  check(artifact.content);
  check(await (await request(`/api/artifacts/${artifact.id}`)).text());
  // Diagnostics also protect evidence persisted before this redaction rule.
  store.put("artifacts", { ...artifact, content });
  for (const path of [
    `/api/projects/${project.id}/diagnostics`,
    `/api/sessions/${session.id}/diagnostics`,
  ]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    check(await response.text());
  }
});

test("harness activity is recorded in order, redacted, bounded and readable only within its session", async (t) => {
  const { request, domain, store, project, session } = setup(t);
  const job = domain.claim()!;
  const worker = { Authorization: "Bearer worker-test-secret" };
  const heartbeat = (activity: unknown[]) =>
    request(
      `/api/worker/executions/${job.execution.id}/heartbeat`,
      "POST",
      { leaseToken: job.execution.leaseToken, activity },
      worker,
    );
  assert.equal(
    (
      await heartbeat([
        { kind: "tool", title: "Bash · npm test", detail: '{"command":"x"}' },
        {
          kind: "output",
          title: "token",
          detail: "Authorization: Bearer abc.def-secret",
        },
      ])
    ).status,
    200,
  );
  assert.equal(
    (await heartbeat([{ kind: "event", title: "system · init" }])).status,
    200,
  );
  assert.equal((await heartbeat([{ kind: "other", title: "x" }])).status, 400);
  assert.equal(store.events(0).at(-1)!.type, "execution.progress");
  const path = `/api/sessions/${session.id}/executions/${job.execution.id}/activity`;
  const all = await (await request(path)).json();
  assert.deepEqual(
    all.map((a: any) => [a.seq, a.kind, a.title]),
    [
      [0, "tool", "Bash · npm test"],
      [1, "output", "token"],
      [2, "event", "system · init"],
    ],
  );
  assert.ok(!JSON.stringify(all).includes("abc.def-secret"));
  assert.equal(all[0].attempt, job.execution.attempt);
  assert.deepEqual(
    (await (await request(path + "?after=2")).json()).map((a: any) => a.seq),
    [2],
  );
  const view = await (await request(`/api/sessions/${session.id}`)).json();
  assert.equal(
    view.executions.find((x: any) => x.id === job.execution.id).activityCount,
    3,
  );
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Other",
    requestId: "other-activity",
  });
  assert.equal(
    (
      await request(
        `/api/sessions/${other.id}/executions/${job.execution.id}/activity`,
      )
    ).status,
    404,
  );
  store.put("executions", {
    ...store.require("executions", job.execution.id),
    activityCount: 4999,
  });
  await heartbeat([
    { kind: "event", title: "last" },
    { kind: "event", title: "dropped" },
  ]);
  assert.equal(
    store.require("executions", job.execution.id).activityCount,
    5000,
  );
});

test("Plan turns explicitly revise identities, reject stale writes, and deduplicate publication retries", async (t) => {
  const { request, domain, store, session, project } = setup(t);
  const job = domain.claim()!;
  assert.equal(job.execution.editable, false);
  const headers = { Authorization: "Bearer worker-test-secret" };
  const publish = (artifact: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/evidence`,
      "POST",
      { leaseToken: job.execution.leaseToken, artifact },
      headers,
    );
  const create = {
    action: "create",
    requestId: "create-plan",
    kind: "plan",
    name: "Plan",
    content: "Original decisions",
    mime: "text/markdown",
  };
  const first = (await (await publish(create)).json()).artifact;
  const retry = (await (await publish(create)).json()).artifact;
  assert.deepEqual(retry, first);
  assert.equal(
    (await publish({ ...create, content: "Different request" })).status,
    409,
  );
  const separate = (
    await (await publish({ ...create, requestId: "another-plan" })).json()
  ).artifact;
  assert.notEqual(first.artifactId, separate.artifactId);
  const update = {
    ...create,
    action: "update",
    requestId: "extend-plan",
    artifactId: first.artifactId,
    expectedVersionId: first.id,
    name: "Extended plan",
    content: "Original decisions\nNew scope",
  };
  const second = (await (await publish(update)).json()).artifact;
  assert.equal(second.artifactId, first.artifactId);
  assert.equal(second.version, 2);
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await (await publish(update)).json()).artifact, second);
  assert.equal(
    (await publish({ ...update, requestId: "stale-plan" })).status,
    409,
  );
  assert.equal(
    (
      await publish({
        ...update,
        requestId: "wrong-kind",
        kind: "document",
        expectedVersionId: second.id,
      })
    ).status,
    409,
  );
  assert.equal(
    (await publish({ ...update, requestId: "unknown", artifactId: "missing" }))
      .status,
    404,
  );
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Other",
    requestId: "other",
  });
  const foreign = domain.artifact(other, {
    kind: "plan",
    name: "Private",
    content: "Elsewhere",
    mime: "text/markdown",
  });
  assert.equal(
    (
      await publish({
        ...update,
        requestId: "foreign",
        artifactId: foreign.artifactId,
        expectedVersionId: foreign.id,
      })
    ).status,
    404,
  );
  const system = domain.systemArtifact(session, "checks", {
    kind: "test",
    name: "Checks",
    content: "Exit code: 0",
    mime: "text/plain",
  });
  assert.equal(
    (
      await publish({
        ...update,
        requestId: "trusted",
        kind: "test",
        artifactId: system.artifactId,
        expectedVersionId: system.id,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await publish({
        kind: "plan",
        name: "Old implicit format",
        content: "No action",
        mime: "text/markdown",
      })
    ).status,
    400,
  );
  const view = domain.view(session.id, "local-owner");
  assert.deepEqual(
    view.artifacts
      .filter((a) => a.kind === "plan")
      .map((a) => [a.name, a.version]),
    [
      ["Plan", 1],
      ["Extended plan", 2],
    ],
  );
  assert.equal(
    store.require("artifacts", first.id).content,
    "Original decisions",
  );
  assert.equal(store.require("artifacts", first.id).name, "Plan");
  const renameOnly = await publish({
    ...update,
    name: undefined,
    requestId: "retain-title",
    expectedVersionId: second.id,
  });
  assert.equal((await renameOnly.json()).artifact.name, "Extended plan");
});

test("artifact discovery pages past recent contents and reads complete exact versions within its session", async (t) => {
  const { request, domain, store, session, project } = setup(t);
  const old = domain.artifact(session, {
    kind: "plan",
    name: "Older plan",
    content: "Start\n" + "x".repeat(30_000) + "\nEnd",
    mime: "text/markdown",
  });
  for (let i = 0; i < 105; i++)
    domain.artifact(session, {
      kind: "plan",
      name: `Plan ${i}`,
      content: "Scope",
      mime: "text/markdown",
    });
  const job = domain.claim()!;
  assert.equal(
    job.artifacts.some((a) => a.id === old.id),
    false,
  );
  assert.equal(job.plans?.length, 21);
  const read = (artifact: object) =>
    request(
      `/api/worker/executions/${job.execution.id}/artifacts`,
      "POST",
      { leaseToken: job.execution.leaseToken, artifact },
      { Authorization: "Bearer worker-test-secret" },
    );
  const page = await (
    await read({ action: "list", kind: "plan", offset: 100, limit: 5 })
  ).json();
  assert.equal(page.items.length, 5);
  assert.equal(page.nextOffset, 105);
  assert.equal("content" in page.items[0], false);
  const last = await (
    await read({ action: "list", kind: "plan", offset: page.nextOffset })
  ).json();
  assert.equal(last.items[0].id, old.id);
  assert.equal(last.nextOffset, undefined);
  const head = await (await read({ action: "read", id: old.id })).json();
  const tail = await (
    await read({ action: "read", id: old.id, offset: head.nextOffset })
  ).json();
  assert.equal(head.content + tail.content, old.content);
  assert.equal(head.artifactId, old.artifactId);
  assert.equal(tail.nextOffset, undefined);
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Other",
    requestId: "foreign-read",
  });
  const foreign = domain.artifact(other, {
    kind: "plan",
    name: "Private",
    content: "Other session",
    mime: "text/markdown",
  });
  assert.equal((await read({ action: "read", id: foreign.id })).status, 404);
  assert.equal(
    (await read({ action: "read", id: old.id, limit: 100_001 })).status,
    400,
  );
  const binary = domain.artifact(session, {
    kind: "screenshot",
    name: "Image",
    content: "aW1hZ2U=",
    mime: "image/png",
  });
  const image = await (await read({ action: "read", id: binary.id })).json();
  assert.equal(image.binary, true);
  assert.equal(image.content, "");
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.equal((await read({ action: "read", id: old.id })).status, 200);
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal((await read({ action: "read", id: old.id })).status, 409);
});

test("session views stay small with large screenshots, whose content loads on demand", async (t) => {
  const { request, domain, store, session } = setup(t);
  // Each payload alone exceeds the 30 KB view budget. Two identities test
  // ordering/version selection without storing megabytes of redundant images.
  const image = randomBytes(48_000);
  const shots = Array.from({ length: 2 }, (_, i) => {
    const first = domain.artifact(session, {
      kind: "screenshot",
      name: `Screen ${i}`,
      content: randomBytes(48_000).toString("base64"),
      mime: "image/png",
    });
    return domain.artifact(session, {
      kind: "screenshot",
      name: `Screen ${i}`,
      content: image.toString("base64"),
      mime: "image/png",
      artifactId: first.artifactId,
    });
  });
  const attachment = domain.artifact(session, {
    kind: "attachment",
    name: "photo.png",
    content: randomBytes(48_000).toString("base64"),
    mime: "image/png",
  });
  const long = domain.artifact(session, {
    kind: "document",
    name: "Long notes",
    content: "Start\n" + "x".repeat(40_000) + "\nEnd",
    mime: "text/markdown",
  });
  const plan = domain.artifact(session, {
    kind: "plan",
    name: "Plan",
    content: "Small plan",
    mime: "text/markdown",
    revision: "a".repeat(40),
  });
  const run = domain.artifact(session, {
    kind: "test",
    name: "npm test",
    content: "Exit code: 1\n" + "not ok\n".repeat(10_000),
    mime: "text/plain",
  });
  const response = await request(`/api/sessions/${session.id}`);
  const body = await response.text();
  assert.ok(body.length < 30_000, `the view is ${body.length} characters`);
  const view = JSON.parse(body);
  // The newest version of each artifact, oldest first, as before.
  assert.deepEqual(
    view.artifacts.map((a: any) => a.id),
    [...shots, attachment, long, plan, run].map((a) => a.id),
  );
  const listed = new Map<string, any>(
    view.artifacts.map((a: any) => [a.id, a]),
  );
  for (const shot of shots)
    assert.deepEqual(listed.get(shot.id), {
      id: shot.id,
      artifactId: shot.artifactId,
      kind: "screenshot",
      name: shot.name,
      version: 2,
      createdAt: shot.createdAt,
      mime: "image/png",
      sessionId: session.id,
      contentLength: shot.content.length,
    });
  assert.equal(listed.get(attachment.id).content, undefined);
  assert.equal(listed.get(attachment.id).name, "photo.png");
  assert.equal(listed.get(long.id).content, undefined);
  assert.equal(listed.get(long.id).contentLength, long.content.length);
  assert.equal(listed.get(long.id).projectId, session.projectId);
  // Small text stays inline with its whole record; tests report their result.
  assert.deepEqual(listed.get(plan.id), {
    ...plan,
    contentLength: plan.content.length,
  });
  assert.equal(listed.get(run.id).content, undefined);
  assert.equal(listed.get(run.id).exitCode, 1);
  // Pickers still list every version, without content.
  assert.equal(
    view.artifactIndex.filter((v: any) => v.kind === "screenshot").length,
    4,
  );
  assert.ok(view.artifactIndex.every((v: any) => !("content" in v)));

  // Metadata reads come from the covering index, never scanning records or
  // reading the content of every version.
  const prepare = store.db.prepare.bind(store.db),
    plans: string[] = [];
  store.db.prepare = ((sql: string) => {
    plans.push(
      prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(
          ...sql
            .split("?")
            .slice(1)
            .map(() => session.id),
        )
        .map((r) => String(r.detail))
        .join(" | "),
    );
    return prepare(sql);
  }) as typeof store.db.prepare;
  store.viewArtifacts(session.id);
  store.artifactIndex(session.id);
  store.artifactHeads(session.id);
  store.db.prepare = prepare;
  for (const detail of plans) {
    assert.match(detail, /COVERING INDEX artifact_metadata/);
    assert.doesNotMatch(detail, /SCAN records/);
  }
  // Images stream as bytes the browser may keep; text reads in full.
  const bytes = await request(`/api/artifacts/${shots[0].id}/content`);
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers.get("content-type"), "image/png");
  assert.match(bytes.headers.get("cache-control")!, /immutable/);
  assert.equal(bytes.headers.get("x-content-type-options"), "nosniff");
  assert.ok(Buffer.from(await bytes.arrayBuffer()).equals(image));
  const full = await (await request(`/api/artifacts/${long.id}`)).json();
  assert.equal(full.content, long.content);
  const text = await request(`/api/artifacts/${long.id}/content`);
  assert.equal(text.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(text.headers.get("content-disposition"), "attachment");
  assert.equal(await text.text(), long.content);
  // Agent output never renders as a page: other image types download.
  const vector = domain.artifact(session, {
    kind: "screenshot",
    name: "Vector",
    content: Buffer.from("<svg onload='alert(1)'/>").toString("base64"),
    mime: "image/svg+xml",
  });
  const svg = await request(`/api/artifacts/${vector.id}/content`);
  assert.equal(svg.headers.get("content-type"), "application/octet-stream");
  assert.equal(svg.headers.get("content-disposition"), "attachment");
  assert.match(svg.headers.get("content-security-policy")!, /sandbox/);
  assert.equal((await request(`/api/artifacts/missing/content`)).status, 404);
  // Turns omit binary payloads from claim and fetch exact bytes on demand.
  const job = domain.claim()!;
  const claimedShot = job.artifacts.find((a) => a.id === shots[0].id)!;
  assert.equal(claimedShot.content, "");
  assert.equal(claimedShot.contentLength, image.toString("base64").length);
  const workerHeaders = { Authorization: "Bearer worker-test-secret" };
  const fetched = await request(
    `/api/worker/executions/${job.execution.id}/artifact-content`,
    "POST",
    { leaseToken: job.execution.leaseToken, id: shots[0].id },
    workerHeaders,
  );
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get("content-type"), "application/octet-stream");
  assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(image));
  assert.equal(
    (
      await request(
        `/api/worker/executions/${job.execution.id}/artifact-content`,
        "POST",
        { leaseToken: job.execution.leaseToken, id: shots[0].id },
        { Authorization: "Bearer wrong-token" },
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await request(
        `/api/worker/executions/${job.execution.id}/artifact-content`,
        "POST",
        { leaseToken: "wrong-lease", id: shots[0].id },
        workerHeaders,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await request(
        `/api/worker/executions/${job.execution.id}/artifact-content`,
        "POST",
        { leaseToken: job.execution.leaseToken, id: long.id },
        workerHeaders,
      )
    ).status,
    400,
  );
  const other = domain.createSession("local-owner", {
    projectId: session.projectId,
    prompt: "Other",
    requestId: "other-binary",
  });
  const foreignShot = domain.artifact(other, {
    kind: "screenshot",
    name: "Foreign",
    content: image.toString("base64"),
    mime: "image/png",
  });
  assert.equal(
    (
      await request(
        `/api/worker/executions/${job.execution.id}/artifact-content`,
        "POST",
        { leaseToken: job.execution.leaseToken, id: foreignShot.id },
        workerHeaders,
      )
    ).status,
    404,
  );
  // Long text artifacts are tailed to 20 KB with full contentLength preserved.
  const claimedLong = job.artifacts.find((a) => a.id === long.id)!;
  assert.equal(claimedLong.content.length, 20_000);
  assert.equal(claimedLong.content, long.content.slice(-20_000));
  assert.equal(claimedLong.contentLength, long.content.length);
  // Diagnostics omit base64 screenshot payloads while redacting near the tail boundary.
  const secret = "sk-proj-secretValueBoundary1234567890";
  domain.artifact(session, {
    kind: "log",
    name: "Boundary log",
    content: `prefix-${"a".repeat(2000)}-token=${secret}-${"b".repeat(2985)}`,
    mime: "text/plain",
  });
  for (const path of [
    `/api/projects/${session.projectId}/diagnostics`,
    `/api/sessions/${session.id}/diagnostics`,
  ]) {
    const diag = await (await request(path)).json();
    const diagShot = diag.evidence.find((e: any) => e.id === shots[0].id);
    assert.equal(diagShot?.content, "");
    const diagLog = diag.evidence.find((e: any) => e.kind === "log");
    assert.ok(diagLog && !diagLog.content.includes(secret));
    assert.ok(diagLog.content.length <= 3000);
  }
});

test("an attachment uploads as its own bytes and answers without its content", async (t) => {
  const { app, session, request } = setup(t);
  const bytes = randomBytes(300_000);
  const upload = (
    body: Uint8Array<ArrayBuffer>,
    type: string,
    name = "photo.jpg",
  ) =>
    app.request(
      `${config.origin}/api/sessions/${session.id}/attachments?name=${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: {
          origin: config.origin,
          cookie: ownerCookie,
          "content-type": type,
        },
        body,
      },
    );
  const response = await upload(bytes, "image/jpeg", "Beach photo.jpg");
  assert.equal(response.status, 201);
  const a = await response.json();
  assert.equal(a.name, "Beach photo.jpg");
  assert.equal(a.mime, "image/jpeg");
  assert.equal(a.kind, "attachment");
  assert.equal(a.content, undefined);
  assert.equal(a.contentLength, bytes.toString("base64").length);
  const stored = await request(`/api/artifacts/${a.id}/content`);
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), bytes);
  assert.equal((await upload(bytes, "image/heic")).status, 415);
  assert.equal(
    (await upload(new Uint8Array(4_000_001), "image/png")).status,
    413,
  );
  assert.equal(
    (await upload(new Uint8Array(4_000_000), "Image/PNG")).status,
    201,
  );
  // Without a declared size, reading stops at the limit.
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 65_536;
      controller.enqueue(new Uint8Array(65_536));
      if (pulled > 7_000_000) controller.close();
    },
  });
  const streamed = await app.request(
    `${config.origin}/api/sessions/${session.id}/attachments?name=big.png`,
    {
      method: "POST",
      headers: {
        origin: config.origin,
        cookie: ownerCookie,
        "content-type": "image/png",
      },
      body: endless,
      duplex: "half",
    } as RequestInit,
  );
  assert.equal(streamed.status, 413);
  assert.ok(pulled < 4_500_000, `read ${pulled} bytes`);
  // Without a name the upload is refused.
  assert.equal(
    (
      await app.request(
        `${config.origin}/api/sessions/${session.id}/attachments`,
        {
          method: "POST",
          headers: {
            origin: config.origin,
            cookie: ownerCookie,
            "content-type": "text/plain",
          },
          body: new TextEncoder().encode("notes"),
        },
      )
    ).status,
    400,
  );
  // The JSON form still works, whatever the media type's case, and also
  // leaves the content out.
  const cased = await app.request(
    `${config.origin}/api/sessions/${session.id}/attachments`,
    {
      method: "POST",
      headers: {
        origin: config.origin,
        cookie: ownerCookie,
        "content-type": "Application/JSON; charset=utf-8",
      },
      body: JSON.stringify({
        name: "cased.md",
        mime: "text/markdown",
        content: Buffer.from("# Cased").toString("base64"),
      }),
    },
  );
  assert.equal(cased.status, 201);
  const json = await request(
    `/api/sessions/${session.id}/attachments`,
    "POST",
    {
      name: "notes.md",
      mime: "text/markdown",
      content: Buffer.from("# Notes").toString("base64"),
    },
  );
  assert.equal(json.status, 201);
  assert.equal((await json.json()).content, undefined);
});
