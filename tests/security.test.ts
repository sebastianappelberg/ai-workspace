import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import { digest, type Config } from "../server/auth.ts";

function setup(devAuth = false, fetcher?: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-security-"));
  const store = new Store();
  const config: Config = {
    origin: "http://localhost:5173",
    previewOrigin: "http://preview.localhost:3000",
    devAuth,
    dataDir: dir,
    allowedLogin: "owner",
    githubClientId: "test-client",
    githubClientSecret: "test-secret",
    workerToken: "worker-secret",
  };
  const app = createApp(store, config, fetcher);
  const request = (
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    method = "POST",
  ) =>
    app.request(
      config.origin + path,
      body === undefined
        ? { headers }
        : {
            method,
            headers: {
              Origin: config.origin,
              "Content-Type": "application/json",
              ...headers,
            },
            body: JSON.stringify(body),
          },
    );
  return {
    store,
    app,
    dir,
    config,
    request,
    close: () => {
      store.close();
      rmSync(dir, { recursive: true });
    },
  };
}

test("anonymous data and worker access are denied; cookie mutations require same origin", async () => {
  const s = setup();
  try {
    assert.equal((await s.request("/api/state")).status, 401);
    assert.equal((await s.request("/api/worker/claim", {})).status, 401);
    s.store.put("meta", {
      ...entity(`session:${digest("owner-session")}`),
      value: JSON.stringify({ login: "owner", expires: Date.now() + 60000 }),
    });
    const cookie = { Cookie: "workspace_session=owner-session" };
    assert.equal(
      (await s.request("/api/state", undefined, cookie)).status,
      200,
    );
    assert.equal(
      (
        await s.request(
          "/api/projects",
          { name: "Injected" },
          { ...cookie, Origin: "https://attacker.test" },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await s.request(
          "/api/projects",
          { name: "Injected" },
          { ...cookie, "Content-Type": "text/plain" },
        )
      ).status,
      403,
    );
    assert.equal(
      (await s.request("/api/projects", { name: "Allowed" }, cookie)).status,
      201,
    );
    const state = await (
      await s.request("/api/state", undefined, cookie)
    ).json();
    assert.deepEqual(state.meta, []);
    assert.ok(!JSON.stringify(state).includes("owner-session"));
    assert.equal((await s.request("/auth/logout", {}, cookie)).status, 200);
    assert.equal(
      (await s.request("/api/state", undefined, cookie)).status,
      401,
    );
  } finally {
    s.close();
  }
});

test("GitHub OAuth uses state and PKCE, restricts owner, and consumes callbacks once", async () => {
  let login = "intruder";
  const requests: { url: string; body?: string }[] = [];
  const fakeFetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    requests.push({ url: String(url), body: init?.body as string });
    return Response.json(
      String(url).includes("access_token")
        ? { access_token: "temporary-github-token" }
        : { login },
    );
  }) as typeof fetch;
  const s = setup(false, fakeFetch);
  try {
    const begin = async () => {
      const response = await s.request("/auth/github");
      const url = new URL(response.headers.get("location")!);
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.ok(url.searchParams.get("code_challenge"));
      return {
        state: url.searchParams.get("state")!,
        cookie: response.headers.get("set-cookie")!.split(";")[0],
      };
    };
    const first = await begin();
    assert.equal(
      (
        await s.request("/auth/callback?state=bad&code=code", undefined, {
          Cookie: first.cookie,
        })
      ).status,
      403,
    );
    assert.equal(requests.length, 0);
    assert.equal(
      (
        await s.request(
          `/auth/callback?state=${first.state}&code=code`,
          undefined,
          { Cookie: first.cookie },
        )
      ).status,
      403,
    );
    assert.ok(JSON.parse(requests[0].body!).code_verifier);
    assert.equal(
      (
        await s.request(
          `/auth/callback?state=${first.state}&code=code`,
          undefined,
          { Cookie: first.cookie },
        )
      ).status,
      403,
    );
    login = "Owner";
    const second = await begin();
    const accepted = await s.request(
      `/auth/callback?state=${second.state}&code=code`,
      undefined,
      { Cookie: second.cookie },
    );
    assert.equal(accepted.status, 302);
    const sessionCookie = accepted.headers
      .getSetCookie()
      .find((value) => value.startsWith("workspace_session="))!;
    assert.match(sessionCookie, /HttpOnly/);
    assert.match(sessionCookie, /SameSite=Lax/);
    assert.equal(
      (
        await s.request("/api/state", undefined, {
          Cookie: sessionCookie.split(";")[0],
        })
      ).status,
      200,
    );
    assert.ok(
      !JSON.stringify(s.store.list("meta")).includes("temporary-github-token"),
      "OAuth token is discarded",
    );
  } finally {
    s.close();
  }
});

test("preview tickets are single-use, artifact-scoped, and cannot authenticate workspace APIs", async () => {
  const s = setup(true);
  try {
    mkdirSync(join(s.dir, "artifacts"));
    for (const artifactId of ["one", "two"]) {
      writeFileSync(
        join(s.dir, "artifacts", artifactId),
        "<h1>Preview</h1><script>alert(1)</script>",
      );
      s.store.put("artifacts", {
        ...entity(artifactId),
        projectId: "workspace",
        name: "preview.html",
        path: artifactId,
        mime: "text/html",
      });
    }
    const ticket = await (
      await s.request("/api/artifacts/one/preview", {})
    ).json();
    assert.equal(
      (
        await s.app.request(
          ticket.url.replace("preview.localhost:3000", "localhost:5173"),
        )
      ).status,
      403,
    );
    const open = await s.app.request(ticket.url);
    assert.equal(open.status, 302);
    assert.equal((await s.app.request(ticket.url)).status, 401);
    const cookie = open.headers.get("set-cookie")!.split(";")[0];
    const result = await s.app.request(
      s.config.previewOrigin + "/api/preview/artifacts/one",
      { headers: { Cookie: cookie } },
    );
    assert.equal(result.status, 200);
    assert.match(result.headers.get("content-security-policy")!, /^sandbox;/);
    assert.equal(
      (
        await s.app.request(
          s.config.previewOrigin + "/api/preview/artifacts/two",
          { headers: { Cookie: cookie } },
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await s.app.request(s.config.previewOrigin + "/api/state", {
          headers: { Cookie: cookie },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await s.app.request(
          s.config.previewOrigin + "/api/preview/artifacts/one",
        )
      ).status,
      401,
    );
    const download = await s.request("/api/artifacts/one/download");
    assert.equal(
      download.headers.get("content-type"),
      "application/octet-stream",
    );
    assert.match(download.headers.get("content-disposition")!, /^attachment/);
  } finally {
    s.close();
  }
});

test("conversation capture works before harness setup; wrap and revisions preserve traceable history", async () => {
  const s = setup(true);
  try {
    const conversation = await (
      await s.request("/api/conversations", {
        projectId: "everyday",
        title: "Garden",
      })
    ).json();
    const message = await (
      await s.request(`/api/conversations/${conversation.id}/messages`, {
        content: "We agreed to plant thyme in the sunny bed.",
      })
    ).json();
    assert.ok(message.id);
    assert.equal(s.store.list("runs").length, 0);
    assert.match(s.store.list("attention")[0].detail, /saved/);
    const document = await (
      await s.request(`/api/conversations/${conversation.id}/wrap`, {
        title: "Garden decision",
        content: "Plant thyme in the sunny bed.",
        sourceMessageIds: [message.id],
      })
    ).json();
    assert.equal(document.revision, 1);
    assert.deepEqual(
      s.store.list("revisions").find((r) => r.documentId === document.id)
        ?.sourceMessageIds,
      [message.id],
    );
    assert.equal(
      (
        await s.request(`/api/conversations/${conversation.id}/messages`, {
          content: "Too late",
        })
      ).status,
      409,
    );
    const duplicate = await (
      await s.request(`/api/conversations/${conversation.id}/wrap`, {
        title: "Ignored duplicate",
        content: "Not a new document",
      })
    ).json();
    assert.equal(duplicate.id, document.id);
    assert.equal(
      (
        await s.request(`/api/documents/${document.id}/revisions`, {
          content: "Plant thyme and sage.",
          expectedRevision: 1,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await s.request(`/api/documents/${document.id}/revisions`, {
          content: "Stale edit",
          expectedRevision: 1,
        })
      ).status,
      409,
    );
    assert.equal(
      s.store.list("revisions").filter((r) => r.documentId === document.id)
        .length,
      2,
    );
    assert.equal(
      s.store
        .list("revisions")
        .find((r) => r.documentId === document.id && r.number === 1)?.content,
      "Plant thyme in the sunny bed.",
    );
  } finally {
    s.close();
  }
});

test("cross-project sources, repositories and documents cannot enter work context", async () => {
  const s = setup(true);
  try {
    const conversation = await (
      await s.request("/api/conversations", {
        projectId: "everyday",
        title: "Private",
      })
    ).json();
    const message = await (
      await s.request(`/api/conversations/${conversation.id}/messages`, {
        content: "Private context",
      })
    ).json();
    assert.equal(
      (
        await s.request("/api/documents/workspace-vision/revisions", {
          content: "Leak",
          sourceMessageIds: [message.id],
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await s.request("/api/work-items", {
          projectId: "everyday",
          title: "Wrong document",
          description: "Invalid selection",
          documentIds: ["workspace-vision"],
        })
      ).status,
      409,
    );
    const repo = await (
      await s.request("/api/repositories", {
        projectId: "workspace",
        remote: "https://github.com/owner/repo",
      })
    ).json();
    assert.equal(
      (
        await s.request("/api/work-items", {
          projectId: "everyday",
          title: "Wrong repo",
          description: "Invalid selection",
          repositoryId: repo.id,
        })
      ).status,
      409,
    );
  } finally {
    s.close();
  }
});

test("concurrent document edits reject the stale revision without losing history", async () => {
  const s = setup(true);
  try {
    const results = await Promise.all([
      s.request("/api/documents/workspace-vision/revisions", {
        content: "First edit",
        expectedRevision: 1,
      }),
      s.request("/api/documents/workspace-vision/revisions", {
        content: "Second edit",
        expectedRevision: 1,
      }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    assert.equal(s.store.require("documents", "workspace-vision").revision, 2);
    assert.equal(
      s.store
        .list("revisions")
        .filter((revision) => revision.documentId === "workspace-vision")
        .length,
      2,
    );
  } finally {
    s.close();
  }
});

test("only the owner can archive; retained plan chats reject direct mutation routes", async () => {
  const s = setup();
  try {
    const path = "/api/work-items/first-improvement/actions";
    assert.equal((await s.request(path, { action: "archive" })).status, 401);
    assert.equal(
      (
        await s.request(
          path,
          { action: "archive" },
          { Authorization: "Bearer worker-secret" },
        )
      ).status,
      401,
    );
    s.store.put("meta", {
      ...entity(`session:${digest("archive-owner")}`),
      value: JSON.stringify({ login: "owner", expires: Date.now() + 60000 }),
    });
    const cookie = { Cookie: "workspace_session=archive-owner" };
    const work = s.store.require("workItems", "first-improvement");
    const chat = s.store.put("conversations", {
      ...entity(),
      projectId: work.projectId,
      title: work.title,
    });
    s.store.put("workItems", { ...work, conversationId: chat.id });
    const paused = s.store.put("runs", {
      ...entity(),
      projectId: work.projectId,
      conversationId: chat.id,
      role: "planning",
      harness: "codex",
      model: "test",
      effort: "high",
      status: "paused",
      attempt: 1,
      checkpoint: "",
      output: "",
    });
    assert.equal(
      (await s.request(path, { action: "archive" }, cookie)).status,
      200,
    );
    for (const route of ["messages", "respond", "distill", "wrap"])
      assert.equal(
        (
          await s.request(
            `/api/conversations/${chat.id}/${route}`,
            route === "messages"
              ? { content: "New" }
              : route === "wrap"
                ? { title: "New", content: "New" }
                : {},
            cookie,
          )
        ).status,
        409,
      );
    assert.equal(
      (
        await s.request(
          "/api/work-items/first-improvement",
          { title: "Edited" },
          cookie,
          "PATCH",
        )
      ).status,
      409,
    );
    assert.equal(
      (await s.request(path, { action: "plan" }, cookie)).status,
      409,
    );
    assert.equal(
      (await s.request(`/api/runs/${paused.id}/resume`, {}, cookie)).status,
      409,
    );
    assert.equal(s.store.require("runs", paused.id).status, "paused");
    assert.ok(s.store.require("workItems", work.id).archivedAt);
  } finally {
    s.close();
  }
});
