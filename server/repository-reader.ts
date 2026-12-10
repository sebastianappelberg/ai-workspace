// Trusted, bounded source inspection. No source checkout/index/ref is changed.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DomainError, ensure } from "../contract/errors.ts";
import { localGitEnvironment } from "./git-credentials.ts";
import { gitTransport, type AccessProvider } from "./sources.ts";
import { redact } from "../contract/redact.ts";
import { canonicalJson } from "../contract/approvals.ts";
import type { z } from "zod";
import {
  codeQuerySchema,
  repositoryReadOperationSchema,
  repositoryInspectSchema,
  codePositionSchema,
  type RepositoryReadSnapshot,
  type CodeQuery,
  type CodeResult,
} from "./protocol.ts";
import type { Runtime } from "./runtime.ts";

const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
const validPath = (path: string) => {
  ensure(
    Buffer.byteLength(path) <= 1000 &&
      !/^[\\/]|[\\\0:]/.test(path) &&
      (!path ||
        path
          .split("/")
          .every(
            (p) =>
              p &&
              ![".", ".."].includes(p) &&
              p.replace(/[. ]+$/g, "").toLowerCase() !== ".git" &&
              !/^git~\d+$/i.test(p),
          )),
    "Invalid repository path",
    403,
  );
  return path;
};
// Read a prefix/range, killing the process once it has produced enough. Unlike
// the general command runner this never retains only the tail of oversized output.
async function git(
  gitDir: string,
  args: string[],
  options: { workTree?: string; offset?: number; limit?: number } = {},
) {
  const limit = options.limit ?? 4_000_000,
    offset = options.offset ?? 0;
  return new Promise<{ data: Buffer; code: number; limited: boolean }>(
    (done, reject) => {
      const child = spawn(
        "git",
        [
          "--no-optional-locks",
          "--literal-pathspecs",
          "--git-dir",
          gitDir,
          ...(options.workTree ? ["--work-tree", options.workTree] : []),
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.attributesFile=/dev/null",
          ...args,
        ],
        {
          env: { ...localGitEnvironment(gitDir), GIT_OPTIONAL_LOCKS: "0" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let seen = 0,
        kept = 0,
        limited = false,
        error = "";
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      child.stdout.on("data", (chunk: Buffer) => {
        const start = Math.max(0, offset - seen);
        seen += chunk.length;
        if (start < chunk.length && kept < limit) {
          const part = chunk.subarray(start, start + limit - kept);
          chunks.push(part);
          kept += part.length;
        }
        if (seen > offset + limit) {
          limited = true;
          child.kill("SIGKILL");
        }
      });
      child.stderr.on(
        "data",
        (chunk) => (error = (error + chunk).slice(-3000)),
      );
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === null && !limited)
          reject(
            new DomainError(
              "Read time budget exceeded; narrow the source path",
              429,
            ),
          );
        else if (code && code !== 1 && !limited)
          reject(
            new DomainError(redact(error) || "Source object unavailable", 409),
          );
        else done({ data: Buffer.concat(chunks), code: code ?? 0, limited });
      });
    },
  );
}
const text = async (dir: string, args: string[]) => {
  const result = await git(dir, args);
  ensure(!result.limited, "Read budget exceeded; narrow the source path", 429);
  ensure(result.code === 0, "Source object not found", 404);
  return result.data.toString("utf8").trim();
};
export async function prepareRepositoryRead(
  runtime: Runtime,
  raw: unknown,
  access: AccessProvider,
  id: string,
): Promise<RepositoryReadSnapshot> {
  const input = repositoryReadOperationSchema.parse(raw);
  const source = gitTransport(
    runtime,
    {
      projectId: input.projectId,
      sourceId: input.sourceId,
      remote: input.remote,
    },
    access,
  );
  return source.mirror(async (dir) => {
    let ref: string;
    if (input.ref.kind === "default") {
      const head = await source
        .head(dir, { timeout: 30_000 })
        .catch((error: unknown) => {
          throw new DomainError(
            String(error).replace(/^(?:Domain)?Error: /, ""),
            502,
          );
        });
      ensure(head.revision, "Repository has no default branch commit", 404);
      ref = `refs/heads/${head.branch}`;
    } else if (input.ref.kind === "commit") ref = input.ref.sha;
    else {
      ensure(
        !/[\0\r\n]/.test(input.ref.name) && !input.ref.name.startsWith("-"),
        "Invalid repository ref",
      );
      ref = `refs/${input.ref.kind === "branch" ? "heads" : "tags"}/${input.ref.name}`;
      ensure(
        (await git(dir, ["check-ref-format", ref])).code === 0,
        "Invalid repository ref",
      );
    }
    const commitSha = await text(dir, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
    if (input.ref.kind === "commit") {
      const refs = await text(dir, [
        "for-each-ref",
        `--contains=${commitSha}`,
        "--format=%(refname)",
        "refs/heads",
        "refs/tags",
      ]);
      ensure(refs, "Commit is not reachable in this repository", 403);
    }
    const rootTreeSha = await text(dir, ["rev-parse", `${commitSha}^{tree}`]);
    await text(dir, ["update-ref", `refs/workbench/reads/${id}`, commitSha]);
    return {
      projectId: input.projectId,
      sourceId: input.sourceId,
      remote: input.remote,
      commitSha,
      rootTreeSha,
      fetchedAt: new Date().toISOString(),
    };
  }, 120_000);
}
interface Entry {
  path: string;
  type: string;
  byteSize?: number;
  blobSha?: string;
  mode?: string;
}
async function tree(
  dir: string,
  commit: string,
  path: string,
  recursive = false,
): Promise<Entry[]> {
  const target = path && !recursive ? `${commit}:${path}` : commit;
  const result = await git(dir, [
    "ls-tree",
    "-z",
    "-l",
    ...(recursive ? ["-r"] : []),
    target,
    ...(recursive && path ? ["--", path] : []),
  ]);
  ensure(
    !result.limited,
    "Tree scan budget exceeded; narrow the source path",
    429,
  );
  return result.data
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const split = row.indexOf("\t"),
        [mode, kind, blobSha, size] = row.slice(0, split).trim().split(/\s+/),
        name = row.slice(split + 1);
      return {
        path: path && !recursive ? `${path}/${name}` : name,
        type:
          kind === "tree"
            ? "directory"
            : mode === "120000"
              ? "link"
              : kind === "blob"
                ? "file"
                : "submodule",
        blobSha,
        byteSize: size === "-" ? undefined : Number(size),
        mode,
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
function cursor(query: CodeQuery, binding: string) {
  const { cursor: encoded, ...base } = query;
  const key = sha(canonicalJson({ binding, ...base, offset: undefined }));
  let position: z.infer<typeof codePositionSchema> = {};
  if (encoded) {
    try {
      const value = JSON.parse(Buffer.from(encoded, "base64url").toString());
      ensure(value.key === key, "Cursor does not match this read", 400);
      position = codePositionSchema.parse(value.position);
    } catch {
      throw new DomainError("Invalid cursor for this source/query", 400);
    }
  }
  return {
    position,
    encode: (p: unknown) =>
      Buffer.from(JSON.stringify({ key, position: p })).toString("base64url"),
  };
}
export async function inspectRepository(
  runtime: Runtime,
  id: string,
  raw: unknown,
): Promise<CodeResult> {
  const started = Date.now();
  const { source, query: q } = repositoryInspectSchema.parse(raw);
  const query = codeQuerySchema.parse(q);
  validPath(query.path);
  const live = source.kind === "session" && !source.revision;
  const dir =
    source.kind === "repository"
      ? runtime.mirror(source.remote)
      : resolve(runtime.directory(id), "git");
  const commit =
    source.kind === "repository"
      ? source.commitSha
      : (source.revision ?? (await text(dir, ["rev-parse", "HEAD"])));
  const headBefore =
    source.kind === "session" ? await text(dir, ["rev-parse", "HEAD"]) : commit;
  if (source.kind === "session" && source.revision) {
    const refs = await text(dir, [
      "for-each-ref",
      `--contains=${source.revision}`,
      "--format=%(refname)",
    ]);
    ensure(refs, "Revision is not reachable in this session", 403);
  }
  const { position, encode } = cursor(query, canonicalJson({ id, source }));
  let result: CodeResult;
  if (live && query.action !== "diff") {
    let files: string[] | undefined;
    if (query.action !== "read" && !query.includeIgnored) {
      const paths = await git(
        dir,
        [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          query.path || ".",
        ],
        { workTree: runtime.repo(id) },
      );
      ensure(
        !paths.limited,
        "Source listing budget exceeded; narrow the source path",
        429,
      );
      files = [
        ...new Set(paths.data.toString().split("\0").filter(Boolean)),
      ].filter((path) => {
        try {
          validPath(path);
          return true;
        } catch {
          return false;
        }
      });
    }
    result = await runtime.codeFiles(id, query, { position, files });
  } else if (query.action === "tree") {
    const entries = await tree(dir, commit, query.path);
    const after = entries.filter((e) => e.path > (position.path ?? ""));
    const items: Entry[] = [];
    for (const e of after) {
      if (
        items.length >= query.limit ||
        Buffer.byteLength(JSON.stringify(items)) +
          Buffer.byteLength(JSON.stringify(e)) >
          40000
      )
        break;
      items.push(e);
    }
    const complete = items.length === after.length;
    result = {
      entries: items,
      complete,
      ...(!complete && items.length
        ? { position: { path: items.at(-1)!.path } }
        : {}),
    };
  } else if (query.action === "read") {
    ensure(query.path, "Select a file");
    const parts = query.path.split("/"),
      name = parts.pop()!,
      parent = parts.join("/");
    const entry = (await tree(dir, commit, parent)).find(
      (e) => e.path === (parent ? `${parent}/` : "") + name,
    );
    ensure(entry, "File not found", 404);
    if (entry.type !== "file") result = { ...entry, contentUnavailable: true };
    else {
      ensure(
        !query.expectedVersion || query.expectedVersion === entry.blobSha,
        "source_changed: file version changed",
        409,
      );
      const { data } = await git(dir, ["cat-file", "blob", entry.blobSha!], {
        offset: query.offset,
        limit: query.limitBytes,
      });
      const eof = query.offset + data.length >= entry.byteSize!;
      result = {
        ...entry,
        blobSha: entry.blobSha,
        fileVersion: entry.blobSha,
        rangeHash: sha(data),
        offset: query.offset,
        eof,
        binary: data.includes(0),
        ...(!data.includes(0) && { content: data.toString("utf8") }),
        ...(!eof && { nextOffset: query.offset + data.length }),
      };
    }
  } else if (query.action === "search") {
    const entries = (await tree(dir, commit, query.path, true)).filter(
      (e) => e.type === "file" && e.path >= (position.path ?? ""),
    );
    const matches: {
      path: string;
      line: number;
      text: string;
      fileVersion?: string;
      truncated: boolean;
    }[] = [];
    let scanned = 0,
      skipped = 0,
      more: { path: string; line: number } | undefined;
    for (const entry of entries) {
      if ((entry.byteSize ?? 0) > 1000000) {
        skipped++;
        continue;
      }
      if (
        scanned + (entry.byteSize ?? 0) > 4000000 ||
        Date.now() - started > 4000
      ) {
        more = { path: entry.path, line: 0 };
        break;
      }
      scanned += entry.byteSize ?? 0;
      const { data } = await git(dir, ["cat-file", "blob", entry.blobSha!]);
      if (data.includes(0)) {
        skipped++;
        continue;
      }
      const lines = data.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (entry.path === position.path && i + 1 <= (position.line ?? 0))
          continue;
        const target = query.caseSensitive ? lines[i] : lines[i].toLowerCase();
        if (
          target.includes(
            query.caseSensitive ? query.query : query.query.toLowerCase(),
          )
        ) {
          if (
            matches.length >= Math.min(query.limit, 50) ||
            Buffer.byteLength(JSON.stringify(matches)) > 36000
          ) {
            more = { path: entry.path, line: i };
            break;
          }
          matches.push({
            path: entry.path,
            line: i + 1,
            text: lines[i].slice(0, 500),
            fileVersion: entry.blobSha,
            truncated: lines[i].length > 500,
          });
        }
      }
      if (more) break;
    }
    result = {
      matches,
      skipped,
      complete: !more,
      ...(more && { position: more }),
    };
  } else {
    const base = query.baseRevision ?? runtime.state(id)?.baseRevision;
    ensure(base, "Select an authorized base revision");
    ensure(
      (await git(dir, ["merge-base", "--is-ancestor", base, commit])).code ===
        0,
      "Base revision is not an ancestor of this source",
      403,
    );
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      // Dirty submodule inspection can execute filters from its writable config.
      "--ignore-submodules=dirty",
      base,
      ...(!live ? [commit] : []),
      "--",
      query.path || ".",
    ];
    const diff = await git(dir, args, {
      ...(live && { workTree: runtime.repo(id) }),
      limit: 1000000,
    });
    let content = diff.data.toString();
    let incomplete = diff.limited;
    if (live) {
      const paths = await git(
        dir,
        [
          "ls-files",
          "-z",
          "--others",
          "--exclude-standard",
          "--",
          query.path || ".",
        ],
        { workTree: runtime.repo(id) },
      );
      incomplete ||= paths.limited;
      for (const path of paths.data.toString().split("\0").filter(Boolean)) {
        if (Buffer.byteLength(content) > 800000) {
          incomplete = true;
          break;
        }
        try {
          const file = await runtime.codeFiles(
            id,
            codeQuerySchema.parse({ action: "read", path, limitBytes: 8000 }),
          );
          content += `\nNew file: ${path}\n${file.content ?? "[binary content]"}\n`;
          if (!file.eof) {
            content += "[file continues; use repo_read]\n";
            incomplete = true;
          }
        } catch {
          content += `\nNew file: ${path} [unavailable]\n`;
        }
      }
    }
    const offset = position.offset ?? query.offset;
    const bytes = Buffer.from(content),
      part = bytes.subarray(offset, offset + query.limitBytes),
      eof = offset + part.length >= bytes.length;
    result = {
      content: part.toString(),
      complete: eof && !incomplete,
      ...(!eof && { position: { offset: offset + part.length } }),
      truncated: incomplete,
    };
  }
  if (result.position) {
    result.nextCursor = encode(result.position);
    delete result.position;
  }
  const headAfter =
    source.kind === "session" ? await text(dir, ["rev-parse", "HEAD"]) : commit;
  result.provenance = {
    immutable: !live,
    observedAt: new Date().toISOString(),
    ...(live
      ? {
          headSha: headBefore,
          headChanged: headAfter !== headBefore,
          baseSha: runtime.state(id)?.baseRevision,
        }
      : {
          commitSha: commit,
          rootTreeSha: await text(dir, ["rev-parse", `${commit}^{tree}`]),
        }),
    ...(source.kind === "repository" && { fetchedAt: source.fetchedAt }),
  };
  ensure(
    Buffer.byteLength(JSON.stringify(result)) <= 65536,
    "Read response exceeds its byte budget; narrow the request",
    429,
  );
  return result;
}
