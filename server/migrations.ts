// Forward-only data migrations for an installation that keeps its data across
// updates. Each step runs in its own transaction and records its number in
// SQLite's user_version.
import { existsSync, rmSync } from "node:fs";
import { entity, eventData, eventRetentionMs, type Store } from "./store.ts";
import { canonicalJson } from "./validation.ts";
import { definitionHash } from "./follow-machine.ts";
import type { Origin, Settings } from "../shared/types.ts";
import { ensureBuiltIns } from "./automations.ts";

export type Migration = (store: Store) => void;
export const migrations: Migration[] = [
  // 1. Settings gained the provider whose model new sessions start with.
  (store) => {
    const settings = store.get("settings", "settings");
    if (settings && !settings.defaultProvider)
      store.put("settings", { ...settings, defaultProvider: "codex" });
  },
  // 2. Runtime readiness is separate from application preview readiness.
  (store) => {
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("environments", { limit: 500, offset });
      for (const environment of rows)
        if (!environment.preview)
          store.put("environments", {
            ...environment,
            preview: {
              status:
                environment.status === "ready" && environment.services.length
                  ? "ready"
                  : "none",
            },
          });
      if (rows.length < 500) break;
    }
  },
  // 3. Projects the Workspace created without documents or repositories
  // lost those lists; every project has both, even when empty.
  (store) => {
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("projects", { limit: 500, offset });
      for (const project of rows)
        if (
          !Array.isArray(project.documents) ||
          !Array.isArray(project.repositories)
        )
          store.put("projects", {
            ...project,
            documents: project.documents ?? [],
            repositories: project.repositories ?? [],
          });
      if (rows.length < 500) break;
    }
  },
  // 4. Projects record who settled their environment definition. Existing
  // customized definitions count as the owner's, so no turn re-tunes them.
  (store) => {
    // The default as of this step, compared regardless of key order.
    const untouched = canonicalJson({
      version: 1,
      image: "workspace-agent:local",
      setup: "",
      start: "",
      test: "",
      ports: [5173],
      services: [],
      variables: {},
      idleMinutes: 60,
    });
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("projects", { limit: 500, offset });
      for (const project of rows)
        if (
          !project.scope &&
          !project.tuned &&
          canonicalJson(project.definition) !== untouched
        )
          store.put("projects", {
            ...project,
            tuned: { by: "owner", at: project.updatedAt ?? project.createdAt },
          });
      if (rows.length < 500) break;
    }
  },
  // 5. Artifact identities are independent of their display titles. Keep exact
  // version IDs and existing groupings; differently named plans stay separate.
  (store) => {
    const groups = new Map<string, string>();
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("artifacts", { limit: 500, offset });
      for (const a of rows) {
        const key = JSON.stringify([
          a.sessionId,
          a.kind,
          a.kind === "attachment" ? a.id : a.name,
        ]);
        const artifactId = groups.get(key) ?? a.id;
        groups.set(key, artifactId);
        const stream =
          a.kind === "summary"
            ? "summary"
            : a.kind === "review" && a.name === "Independent review"
              ? "review"
              : a.kind === "log" && a.name === "Project environment"
                ? "project-environment"
                : a.kind === "test"
                  ? a.name === "Pull request feedback"
                    ? "pull-request-feedback"
                    : a.name.startsWith("Environment validation: ")
                      ? `environment-validation:${a.name.slice("Environment validation: ".length)}`
                      : `test:${a.name}`
                  : undefined;
        store.db
          .prepare("UPDATE records SET data=? WHERE kind='artifacts' AND id=?")
          .run(
            JSON.stringify({ ...a, artifactId, ...(stream && { stream }) }),
            a.id,
          );
      }
      if (rows.length < 500) break;
    }
    store.db
      .exec(`CREATE INDEX artifact_versions ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.artifactId'));
      CREATE INDEX artifact_streams ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.stream'));`);
  },
  // 6. Project-scoped GitHub repository creation is durable work. Older code
  // must refuse this version rather than leave new operations unprocessed.
  () => {},
  // 7. Events are notifications kept for a retention period, not copies of
  // records: expired ones go, and the rest keep only identifying fields.
  (store) => {
    store.pruneEvents(new Date(Date.now() - eventRetentionMs).toISOString());
    const update = store.db.prepare("UPDATE events SET data=? WHERE cursor=?");
    for (let after = 0; ;) {
      const rows = store.db
        .prepare(
          "SELECT cursor, data FROM events WHERE cursor>? ORDER BY cursor LIMIT 500",
        )
        .all(after);
      for (const row of rows)
        update.run(
          JSON.stringify(eventData(JSON.parse(String(row.data)))),
          Number(row.cursor),
        );
      if (rows.length < 500) break;
      after = Number(rows.at(-1)!.cursor);
    }
  },
  // 8. Added the skill library, since removed. Kept so the numbering of data
  // that already reached this version still matches the code.
  () => {},
  // 9. The skill library is gone: its records, sessions' active skills and
  // its events are removed, and recorded Workspace actions on skills stay in
  // the history without an Undo, since their inverse no longer exists.
  // Old proposals become plain documents, keeping their content and identity.
  // Records are rewritten in SQL, so their update times stay as they were.
  (store) => {
    store.db
      .exec(`DELETE FROM records WHERE kind IN ('skills','skillRevisions');
      UPDATE records SET data=json_remove(data,'$.activeSkillIds')
        WHERE kind='sessions' AND json_type(data,'$.activeSkillIds') IS NOT NULL;
      UPDATE requests SET result=json_remove(result,'$.activeSkillIds')
        WHERE scope LIKE 'new-session:%' AND json_type(result,'$.activeSkillIds') IS NOT NULL;
      DELETE FROM events WHERE type LIKE 'skill.%';
      UPDATE records SET data=json_set(data,'$.mime','text/plain')
        WHERE kind='artifacts' AND (
          json_extract(data,'$.mime')='application/vnd.workbench.skill+json'
          OR (json_extract(data,'$.mime') LIKE '%json%'
            AND instr(json_extract(data,'$.content'),'workbench-skill/1')>0));`);
    const removed = ["create_skill", "update_skill", "delete_skill"];
    const update = store.db.prepare(
      "UPDATE records SET data=? WHERE kind='actions' AND id=?",
    );
    const rows = store.db
      .prepare(
        "SELECT id, data FROM records WHERE kind='actions' AND (json_type(data,'$.undo') IS NOT NULL OR json_type(data,'$.applied') IS NOT NULL)",
      )
      .all();
    for (const row of rows) {
      const a = JSON.parse(String(row.data)) as {
        action: string;
        undo?: { action: string; input: Record<string, unknown> };
        applied?: { kind: string; fields: Record<string, unknown> };
      };
      let { undo, applied } = a;
      if (
        removed.includes(a.action) ||
        (undo && removed.includes(undo.action)) ||
        applied?.kind === "skill"
      )
        undo = applied = undefined;
      // A session change that also turned skills on or off undoes the rest;
      // one that changed nothing else has nothing left to undo.
      if (applied && "activeSkillIds" in applied.fields) {
        const { activeSkillIds: _, ...fields } = applied.fields;
        applied = { ...applied, fields };
      }
      if (undo && "activeSkillIds" in undo.input) {
        const { activeSkillIds: _, ...input } = undo.input;
        undo = { ...undo, input };
      }
      if (
        undo &&
        (undo !== a.undo || applied !== a.applied) &&
        !Object.keys(undo.input).some((k) => k !== "sessionId")
      )
        undo = undefined;
      if (!undo && a.undo) applied = undefined;
      if (undo === a.undo && applied === a.applied) continue;
      const { undo: _u, applied: _a, ...rest } = a;
      update.run(
        JSON.stringify({
          ...rest,
          ...(undo && { undo }),
          ...(applied && { applied }),
        }),
        String(row.id),
      );
    }
  },
  // Workspace approvals and repository reads need newer code. Legacy proposal
  // display marks stay readable; only newly compiled versions can execute.
  (store) => {
    store.db.exec(
      "CREATE INDEX IF NOT EXISTS workspace_proposal_identity ON records(kind,json_extract(data,'$.artifactId'))",
    );
    // Shapes as of this step; step 12 rewrote them.
    for (const e of store.all("executions") as any[]) {
      const m = store.get("messages", e.messageId) as any;
      const parent =
        e.parentExecutionId &&
        (store.get("executions", e.parentExecutionId) as any);
      const origin = m?.origin || (parent && parent.workspaceOrigin);
      const ws = store.get("projects", e.projectId)?.scope === "workspace";
      if (origin || (ws && m?.followUp && e.status === "queued"))
        store.put("executions", {
          ...e,
          ...(origin && { workspaceOrigin: origin }),
          ...(ws &&
            m?.followUp &&
            e.status === "queued" && { editable: false }),
        });
    }
    for (const d of store.all("deliveries")) {
      const latest = store.list("executions", {
        deliveryId: d.id,
        newest: true,
        limit: 1,
      })[0] as any;
      if (latest?.workspaceOrigin)
        store.put("deliveries", {
          ...d,
          workspaceOrigin: latest.workspaceOrigin,
        } as any);
    }
  },
  // 11. Sessions follow their project's environment definition unless they
  // tuned their own. A copy that differs only because the project moved on
  // (a stale copy from when the session was created) adopts the project's at
  // the next safe point; one this session tuned keeps it, marked as local.
  (store) => {
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("environments", { limit: 500, offset });
      for (const environment of rows) {
        if (environment.definitionBasis !== undefined) continue;
        const p = store.get("projects", environment.projectId);
        if (!p || p.scope === "workspace") continue;
        const basis = definitionHash(p.definition);
        if (
          canonicalJson(environment.definition) === canonicalJson(p.definition)
        ) {
          store.put("environments", { ...environment, definitionBasis: basis });
          continue;
        }
        const attempted = store
          .all("executions", { sessionId: environment.sessionId })
          .some(
            (e) =>
              (e.turn as { attempts?: unknown[] } | undefined)?.attempts
                ?.length,
          );
        const savedHere = p.tuned?.sessionId === environment.sessionId;
        const tuned = attempted || !!environment.validation || savedHere;
        store.put("environments", {
          ...environment,
          ...(tuned
            ? {
                definitionBasis: basis,
                localDefinition: {
                  by:
                    environment.validation?.by === "owner" ||
                    (savedHere && p.tuned?.by === "owner")
                      ? "owner"
                      : "agent",
                  at: environment.updatedAt,
                },
              }
            : // Never adopted: the next safe point adopts the project's.
              { definitionBasis: "" }),
        });
      }
      if (rows.length < 500) break;
    }
  },
  // 12. One provenance type: every origin says what kind it is (Workspace,
  // report-back or automation). Messages' followUp became a report origin,
  // executions' and deliveries' workspaceOrigin became origin, and a
  // Workspace origin's followUp became reportBack. Rewritten in SQL, in
  // batches, so update times stay and no observer reacts.
  (store) => {
    const legacy = (o: any): Origin | undefined => {
      if (!o || typeof o !== "object" || o.kind) return o;
      if (typeof o.sessionId !== "string") return undefined;
      return {
        kind: "workspace",
        sessionId: o.sessionId,
        ...(o.executionId && { executionId: o.executionId }),
        ...(o.followUp && {
          reportBack: {
            requestedAt: o.requestedAt ?? "",
            ...(o.reportedAt && { reportedAt: o.reportedAt }),
          },
        }),
      };
    };
    const rewrite = (kind: string, fn: (r: any) => any) => {
      for (let after = 0; ;) {
        const rows = store.db
          .prepare(
            "SELECT rowid, id, data FROM records WHERE kind=? AND rowid>? ORDER BY rowid LIMIT 500",
          )
          .all(kind, after);
        for (const row of rows) {
          const value = JSON.parse(String(row.data));
          const next = fn(value);
          if (next)
            store.db
              .prepare("UPDATE records SET data=? WHERE kind=? AND id=?")
              .run(JSON.stringify(next), kind, String(row.id));
        }
        if (rows.length < 500) break;
        after = Number(rows.at(-1)!.rowid);
      }
    };
    const reports = new Set<string>();
    rewrite("messages", (m) => {
      if (!m.followUp && !m.origin) return;
      const { followUp, origin, ...rest } = m;
      if (followUp) reports.add(m.id);
      const next = followUp
        ? { kind: "report", workspaceSessionId: m.sessionId }
        : legacy(origin);
      return { ...rest, ...(next && { origin: next }) };
    });
    rewrite("executions", (e) => {
      const { workspaceOrigin, ...rest } = e;
      const origin = reports.has(e.messageId)
        ? {
            kind: "report",
            workspaceSessionId: e.sessionId,
          }
        : legacy(workspaceOrigin ?? e.origin);
      if (!workspaceOrigin && !origin) return;
      return { ...rest, ...(origin && { origin }) };
    });
    rewrite("deliveries", (d) => {
      const { workspaceOrigin, ...rest } = d;
      const origin = legacy(workspaceOrigin ?? d.origin);
      if (!workspaceOrigin && !d.origin) return;
      return { ...rest, ...(origin && { origin }) };
    });
    rewrite("sessions", (s) => {
      if (!s.origin || s.origin.kind) return;
      const origin = legacy(s.origin);
      const { origin: _, ...rest } = s;
      return { ...rest, ...(origin && { origin }) };
    });
    rewrite("connections", (c) => {
      const origin = c.pendingSession?.origin;
      if (!origin || origin.kind) return;
      return {
        ...c,
        pendingSession: { ...c.pendingSession, origin: legacy(origin) },
      };
    });
  },
  // 13. Fixing failed workbench updates became the built-in automation "Fix
  // failed workbench updates", on as the setting was (absent meant on). The
  // Settings switch now edits it, and the setting is gone.
  (store) => {
    const settings = store.get("settings", "settings") as
      (Settings & { fixFailedUpdates?: boolean }) | undefined;
    const owners = new Set(store.all("projects").map((p) => p.ownerId));
    for (const owner of owners)
      ensureBuiltIns(store, owner, settings?.fixFailedUpdates !== false);
    if (settings && "fixFailedUpdates" in settings) {
      const { fixFailedUpdates: _, ...rest } = settings;
      store.db
        .prepare("UPDATE records SET data=? WHERE kind='settings' AND id=?")
        .run(JSON.stringify(rest), settings.id);
    }
  },
  // 14. Connections, resources and project links. Provider accounts become
  // connections; a platform resource and the per-project records that
  // watched it become one resource, linked to those projects; site checks and
  // apps get connections of their own (the owner's site checks, and the
  // project's signing key). What was collected under a per-project record's id
  // moves to its resource when the operations file next opens.
  (store) => {
    const raw = (kind: string): any[] =>
      store.db
        .prepare("SELECT data FROM records WHERE kind=?")
        .all(kind)
        .map((r) => JSON.parse(String(r.data)));
    const drop = (kind: string) =>
      store.db.prepare("DELETE FROM records WHERE kind=?").run(kind);
    const unleased = { leaseToken: undefined, leaseExpiresAt: undefined };
    const watchers = raw("connections").sort((a, b) =>
      String(a.createdAt).localeCompare(String(b.createdAt)),
    );
    const accounts = raw("providerAccounts");
    const requests = raw("accountRequests");
    const found = raw("platformResources");
    const dismissals = raw("opsDismissals");
    for (const kind of [
      "connections",
      "providerAccounts",
      "accountRequests",
      "platformResources",
      "opsDismissals",
    ])
      drop(kind);
    for (const { platform, ...a } of accounts)
      store.put("connections", { ...a, ...unleased, adapter: platform });
    for (const { accountId, platform, ...r } of requests)
      store.put("credentialRequests", {
        ...r,
        ...unleased,
        connectionId: accountId,
        adapter: platform,
      });
    // History to move in the operations file, and the resource each
    // per-project record became, for what refers to it.
    const rekey: Record<string, string | null> = {};
    const became: Record<string, string> = {};
    const link = (
      ownerId: string,
      projectId: string,
      resourceId: string,
      origin: "discovered" | "owner" | "agent",
      dismissed?: boolean,
    ) => {
      const id = `${projectId}:${resourceId}`;
      if (store.get("projectLinks", id)) return;
      store.put("projectLinks", {
        ...entity(id),
        ownerId,
        projectId,
        resourceId,
        origin,
        ...(dismissed && { dismissed }),
      });
    };
    // What a per-project record collected, without what moved elsewhere.
    const collected = (c: any) => {
      const {
        projectId: _p,
        origin: _o,
        provider: _v,
        resourceType: _t,
        resourceId: _r,
        accountId: _a,
        publicKey: _k,
        keyId: _i,
        platform: _f,
        ...rest
      } = c;
      return { ...rest, ...unleased };
    };
    const repositoryOf = (r?: {
      provider: string;
      owner: string;
      name: string;
    }) =>
      r && /^(github|git)$/i.test(r.provider)
        ? `${r.owner}/${r.name}`.toLowerCase()
        : undefined;
    const placed = new Set<string>();
    for (const r of found) {
      const watching = watchers.filter((c) => c.platform?.resourceId === r.id);
      const first = watching[0];
      for (const c of watching) {
        placed.add(c.id);
        rekey[c.id] = c === first ? r.id : null;
        became[c.id] = r.id;
        link(c.ownerId, c.projectId, r.id, c.origin);
      }
      const { live, active, missing, okAt, failedAt, error, domains } =
        first?.platform ?? {};
      store.put("resources", {
        ...(first ? collected(first) : { checks: {}, status: "connected" }),
        id: r.id,
        createdAt: first?.createdAt ?? r.createdAt,
        updatedAt: r.updatedAt,
        ownerId: r.ownerId,
        connectionId: r.accountId,
        adapter: r.platform,
        type: r.type,
        name: r.name,
        capabilities: ["deployments"],
        platform: {
          externalAccountId: r.externalAccountId,
          ...(r.externalAccountName && {
            externalAccountName: r.externalAccountName,
          }),
          tag: r.tag,
          repository: repositoryOf(r.repository),
          productionBranch: r.productionBranch,
          domains: domains ?? r.domains,
          details: r.details ?? {},
          seenAt: r.seenAt,
          live,
          active,
          missing,
          okAt,
          failedAt,
          error,
        },
      });
    }
    for (const d of dismissals)
      link(d.ownerId, d.projectId, d.resourceId, "discovered", true);
    for (const c of watchers) {
      if (placed.has(c.id)) continue;
      let connectionId: string;
      let adapter: string;
      let type: string;
      if (c.platform) {
        // Its platform no longer lists it, but it was still being watched.
        if (!c.accountId) continue;
        connectionId = c.accountId;
        adapter = c.provider;
        type = c.resourceType ?? "";
      } else if (c.provider === "probe") {
        connectionId = `site:${c.ownerId}`;
        adapter = "site";
        type = "site";
        if (!store.get("connections", connectionId))
          store.put("connections", {
            ...entity(connectionId),
            ownerId: c.ownerId,
            adapter: "site",
            name: "Site checks",
            status: "connected",
            accounts: [],
            proven: [],
            missing: [],
            credentialVersion: 0,
          });
      } else if (c.provider === "ops-contract") {
        connectionId = `ops-app:${c.projectId}`;
        adapter = "ops-app";
        type = "app";
        const known = store.get("connections", connectionId);
        store.put("connections", {
          ...(known ?? {
            ...entity(connectionId),
            ownerId: c.ownerId,
            adapter: "ops-app",
            name: store.get("projects", c.projectId)?.name ?? c.name,
            status: "connected",
            accounts: [],
            proven: [],
            missing: [],
            credentialVersion: 0,
            keyName: c.projectId,
          }),
          ...(c.publicKey && { publicKey: c.publicKey, keyId: c.keyId }),
        });
      } else continue;
      const { resourceId: _r, name: _n, ...platform } = c.platform ?? {};
      store.put("resources", {
        ...collected(c),
        connectionId,
        adapter,
        type,
        ...(c.platform && {
          platform: {
            ...platform,
            details: {},
            seenAt: c.updatedAt,
          },
        }),
      });
      link(c.ownerId, c.projectId, c.id, c.origin);
    }
    if (Object.keys(rekey).some((id) => rekey[id] !== id))
      store.put("meta", {
        ...entity("operations:rekey"),
        value: JSON.stringify(rekey),
      });
    const renamed = (kind: "opsBatches" | "opsReads") => {
      for (const { connectionId, ...b } of raw(kind))
        if (connectionId !== undefined)
          // Batches were stored as opsBatches until step 16 renamed them.
          store.put(kind as "opsReads", {
            ...b,
            resourceId: became[connectionId] ?? connectionId,
          });
    };
    renamed("opsBatches");
    renamed("opsReads");
    const kinds: Record<string, string> = {
      "connection.blocked": "resource.blocked",
      "connection.discovered": "resource.linked",
    };
    for (const a of raw("opsActivity")) {
      const { connectionId, ...refs } = a.refs ?? {};
      if (connectionId === undefined && !kinds[a.kind]) continue;
      store.put("opsActivity", {
        ...a,
        kind: kinds[a.kind] ?? a.kind,
        refs: {
          ...refs,
          ...(connectionId !== undefined && {
            resourceId: became[connectionId] ?? connectionId,
          }),
        },
      });
    }
    // Automations name resources and connections in their trigger filters,
    // and runs keep the signal they ran on.
    const facts = (f: Record<string, unknown> | undefined) => {
      if (!f) return f;
      const { connectionId, accountId, ...rest } = f;
      return {
        ...rest,
        ...(f.key === "connection" && { key: "sign-in" }),
        ...(typeof connectionId === "string" && {
          resourceId: became[connectionId] ?? connectionId,
        }),
        ...(typeof accountId === "string" && { connectionId: accountId }),
      };
    };
    const renames = (f?: Record<string, unknown>) =>
      !!f &&
      ("connectionId" in f || "accountId" in f || f.key === "connection");
    for (const a of raw("automations"))
      if (renames(a.trigger?.filter))
        store.db
          .prepare(
            "UPDATE records SET data=? WHERE kind='automations' AND id=?",
          )
          .run(
            JSON.stringify({
              ...a,
              trigger: { ...a.trigger, filter: facts(a.trigger.filter) },
            }),
            a.id,
          );
    for (const r of raw("runs"))
      if (renames(r.signal?.facts))
        store.db
          .prepare("UPDATE records SET data=? WHERE kind='runs' AND id=?")
          .run(
            JSON.stringify({
              ...r,
              signal: { ...r.signal, facts: facts(r.signal.facts) },
            }),
            r.id,
          );
  },
  // 15. Batches and reads from before connections kept the resource's name as
  // `connectionName`, which step 14 left, so their resource showed no name.
  // Rewritten in place, so a record keeps its updatedAt.
  (store) => {
    const update = store.db.prepare(
      "UPDATE records SET data=? WHERE kind=? AND id=?",
    );
    for (const kind of ["opsBatches", "opsReads"])
      for (const row of store.db
        .prepare(
          "SELECT id, data FROM records WHERE kind=? AND json_extract(data,'$.connectionName') IS NOT NULL",
        )
        .all(kind)) {
        const { connectionName, ...record } = JSON.parse(String(row.data));
        update.run(
          JSON.stringify({
            ...record,
            resourceName: record.resourceName || String(connectionName),
          }),
          kind,
          String(row.id),
        );
      }
  },
  // 16. Batches become the connections module's approvals: `opsBatches` is
  // now `approvals`, with a kind (`queue` or `write`), the connection the
  // passkey's statement names, and the proposing work's origin, absent for
  // the owner. What was signed under workbench-apply/2 can't run under
  // workbench-approve/1, so its bodies go: one approved but not yet started
  // waits for Apply again, and one already running stops at its next claim,
  // with what it sent kept and what it hadn't answered for marked unknown: a
  // runner may have sent it, so it's checked upstream before any retry.
  (store) => {
    const rows = (kind: string) =>
      store.db
        .prepare("SELECT id, data FROM records WHERE kind=?")
        .all(kind)
        .map((r) => ({ id: String(r.id), data: JSON.parse(String(r.data)) }));
    const insert = store.db.prepare(
      "INSERT INTO records(kind,id,data) VALUES('approvals',?,?)",
    );
    for (const { id, data } of rows("opsBatches")) {
      const {
        kind,
        proposedBy,
        approval,
        leaseToken: _l,
        leaseExpiresAt: _e,
        ...b
      } = data;
      const resource = store.db
        .prepare("SELECT data FROM records WHERE kind='resources' AND id=?")
        .get(b.resourceId);
      const connectionId = resource
        ? String(JSON.parse(String(resource.data)).connectionId ?? "")
        : "";
      // Approved but not started: nothing was sent, so it can be applied again.
      const again = b.status === "approved";
      insert.run(
        id,
        JSON.stringify({
          ...b,
          connectionId,
          kind: kind === "operations" ? "write" : "queue",
          ...(proposedBy && proposedBy.kind !== "owner" && { proposedBy }),
          ...(again ? { status: "proposed" } : approval && { approval }),
        }),
      );
    }
    store.db.prepare("DELETE FROM records WHERE kind='opsBatches'").run();
    store.db.prepare("DELETE FROM records WHERE kind='opsBatchBodies'").run();
  },
];

export const dataVersion = (store: Store) =>
  Number(store.db.prepare("PRAGMA user_version").get()!.user_version);

/**
 * Brings the store to the code's version. Data written by newer code is refused
 * rather than guessed at. Before changing existing data, a copy is kept beside
 * the database as `<path>.pre-v<version>`.
 */
export function migrate(store: Store, path?: string, steps = migrations) {
  const version = dataVersion(store);
  if (version > steps.length)
    throw new Error(
      `Workbench data is version ${version}, newer than this code (version ${steps.length}). Update the workbench code before starting it.`,
    );
  if (version === steps.length) return { from: version, to: version };
  const empty = !store.db.prepare("SELECT 1 FROM records LIMIT 1").get();
  if (path && path !== ":memory:" && !empty) {
    const backup = `${path}.pre-v${version}`;
    if (existsSync(backup)) rmSync(backup);
    store.db.prepare("VACUUM INTO ?").run(backup);
  }
  for (let next = version; next < steps.length; next++)
    store.transaction(() => {
      steps[next](store);
      store.db.exec(`PRAGMA user_version=${next + 1}`);
    });
  return { from: version, to: steps.length };
}
