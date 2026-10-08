// Trusted Docker boundary. No application, worker or GitHub credential is mounted into a development container.
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  constants,
} from "node:fs";
import { resolve, dirname, relative, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { sessionFile } from "./files.ts";
import { command, type WorkerConfig } from "./execution.ts";
import type {
  Session,
  Environment,
  EnvironmentDefinition,
  Project,
} from "../shared/types.ts";
import { DomainError, ensure, redact } from "./domain.ts";
import { gitCredentialArgs, hostGitEnvironment } from "./repository-clone.ts";
import { definitionSchema, idSchema } from "./validation.ts";
export const hash = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
export interface RuntimeState {
  definition: EnvironmentDefinition;
  baseRevision: string;
  revision: string;
  branch: string;
  services: { port: number; target: string }[];
  previewRevision?: string;
  previewTree?: string;
  generation: number;
  status: Environment["status"];
}
export class Runtime {
  private locks = new Map<string, Promise<unknown>>();
  constructor(
    public config: WorkerConfig,
    public run = command,
  ) {
    mkdirSync(config.root, { recursive: true, mode: 0o700 });
  }
  directory(id: string) {
    idSchema.parse(id);
    return resolve(this.config.root, "sessions", id);
  }
  repo(id: string) {
    return resolve(this.directory(id), "repo");
  }
  name(id: string, suffix = "runtime") {
    idSchema.parse(id);
    return `workbench-${id}-${suffix}`;
  }
  state(id: string): RuntimeState | undefined {
    try {
      return JSON.parse(
        readFileSync(resolve(this.directory(id), "runtime.json"), "utf8"),
      );
    } catch {
      return;
    }
  }
  save(id: string, s: RuntimeState) {
    writeFileSync(
      resolve(this.directory(id), "runtime.json"),
      JSON.stringify(s),
      { mode: 0o600 },
    );
    return s;
  }
  async lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const p = prev.catch(() => {}).then(fn);
    this.locks.set(id, p);
    try {
      return await p;
    } finally {
      if (this.locks.get(id) === p) this.locks.delete(id);
    }
  }
  async docker(args: string[], input?: string) {
    const r = await this.run("docker", args, { input });
    if (r.code)
      throw new Error(
        redact(
          (r.stderr || r.stdout || "Docker operation failed").slice(-5000),
        ),
      );
    return r.stdout.trim();
  }
  async git(id: string, args: string[], input?: string) {
    const r = await this.gitResult(id, args, input);
    if (r.code) throw new Error(redact((r.stderr || r.stdout).slice(-5000)));
    return r.stdout.trim();
  }
  // Session Git for callers that expect some non-zero exits.
  gitResult(id: string, args: string[], input?: string) {
    return this.run(
      "git",
      [
        "--git-dir",
        resolve(this.directory(id), "git"),
        "--work-tree",
        this.repo(id),
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "user.name=Workspace",
        "-c",
        "user.email=workspace@localhost",
        ...args,
      ],
      { input, env: hostGitEnvironment(this.directory(id)) },
    );
  }
  async initialize(
    id: string,
    project: Project,
    repositoryId?: string,
    token?: string,
  ) {
    const root = this.directory(id),
      repo = this.repo(id),
      git = resolve(root, "git");
    mkdirSync(repo, { recursive: true, mode: 0o755 });
    mkdirSync(resolve(repo, ".git"), { recursive: true });
    if (!existsSync(resolve(git, "HEAD"))) {
      const source = project.repositories.find((r) => r.id === repositoryId);
      if (source) {
        const bare = resolve(root, "source.git");
        const r = await this.run(
          "git",
          [
            ...gitCredentialArgs,
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "http.followRedirects=false",
            "clone",
            "--bare",
            source.remote,
            bare,
          ],
          { env: hostGitEnvironment(root, token || "") },
        );
        if (r.code)
          throw new Error(
            redact(
              (r.stderr || r.stdout).split(token || "\0").join("[redacted]"),
            ),
          );
        const clone = await this.run(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "clone",
            "--bare",
            "--no-local",
            bare,
            git,
          ],
          {
            env: {
              PATH: process.env.PATH,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
            },
          },
        );
        if (clone.code) throw new Error(redact(clone.stderr));
        rmSync(bare, { recursive: true, force: true });
        writeFileSync(
          resolve(git, "config"),
          '[core]\n repositoryformatversion = 0\n bare = false\n[remote "origin"]\n url = ' +
            source.remote +
            "\n fetch = +refs/heads/*:refs/remotes/origin/*\n",
        );
        await this.git(id, ["checkout", "-f", "HEAD", "--", "."]);
      } else {
        await this.run("git", ["init", "--bare", git]);
        writeFileSync(
          resolve(git, "config"),
          "[core]\n repositoryformatversion = 0\n bare = false\n",
        );
        writeFileSync(resolve(repo, "README.md"), "# Session workspace\n");
        await this.git(id, ["add", "--all"]);
        await this.git(id, [
          "commit",
          "--allow-empty",
          "-m",
          "Initial session workspace",
        ]);
      }
      await this.git(id, ["checkout", "-b", `workbench/${id}`]);
    }
    const exclude = resolve(git, "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(exclude, "node_modules/\n.venv/\n.cache/\n.workbench-*\n");
    return await this.git(id, ["rev-parse", "HEAD"]);
  }
  infer(id: string, definition: EnvironmentDefinition) {
    const d = structuredClone(definition);
    if (!d.setup && !d.start) {
      try {
        const p = JSON.parse(
          readFileSync(resolve(this.repo(id), "package.json"), "utf8"),
        );
        d.setup = existsSync(resolve(this.repo(id), "package-lock.json"))
          ? "npm ci"
          : "npm install";
        if (p.scripts?.dev) d.start = "npm run dev -- --host 0.0.0.0";
        else if (p.scripts?.start) d.start = "npm start";
        if (p.scripts?.test) d.test = "npm test";
      } catch {
        /* Keep missing setup visible. */
      }
    }
    return d;
  }
  async prepare(
    session: Session,
    environment: Environment,
    project: Project,
    token?: string,
  ) {
    return this.lock(session.id, async () => {
      const id = session.id;
      let state = this.state(id);
      if (state?.status === "ready") {
        const alive = await this.run("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          this.name(id),
        ]);
        if (alive.code === 0 && alive.stdout.trim() === "true") return state;
      }
      const base =
        state?.baseRevision ??
        (await this.initialize(id, project, session.repositoryId, token));
      const definition =
        state?.definition ?? this.infer(id, environment.definition);
      state = {
        definition,
        baseRevision: base,
        revision: state?.revision ?? base,
        branch: environment.branch,
        services: [],
        generation: state?.generation ?? 0,
        status: "preparing",
      };
      this.save(id, state);
      const network = this.name(id, "network");
      try {
        const found = await this.run("docker", ["network", "inspect", network]);
        if (found.code) await this.docker(["network", "create", network]);
        for (const service of definition.services) {
          const name = this.name(id, service.name);
          const check = await this.run("docker", ["inspect", name]);
          if (check.code) {
            const volume = service.volume
              ? this.name(id, `data-${service.volume}`)
              : undefined;
            if (volume) await this.docker(["volume", "create", volume]);
            await this.docker([
              "run",
              "-d",
              "--name",
              name,
              "--label",
              `workbench.session=${id}`,
              "--network",
              network,
              "--network-alias",
              service.name,
              ...(service.user ? ["--user", service.user] : []),
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--memory=1024m",
              "--pids-limit=256",
              ...(volume
                ? [
                    "--mount",
                    `type=volume,src=${volume},dst=${service.mount || "/data/store"}`,
                  ]
                : []),
              ...Object.entries(service.environment).flatMap(([k, v]) => [
                "-e",
                `${k}=${v}`,
              ]),
              ...(service.health
                ? [
                    "--health-cmd",
                    service.health.join(" "),
                    "--health-interval",
                    "2s",
                    "--health-retries",
                    "30",
                  ]
                : []),
              service.image,
            ]);
          } else await this.docker(["start", name]);
          if (service.health) {
            for (let i = 0; i < 60; i++) {
              const h = await this.docker([
                "inspect",
                "--format",
                "{{.State.Health.Status}}",
                name,
              ]);
              if (h === "healthy") break;
              if (h === "unhealthy" || i === 59) {
                const logs = await this.run("docker", [
                  "logs",
                  "--tail",
                  "40",
                  name,
                ]);
                throw new Error(
                  `Backing service ${service.name} did not become healthy:\n${redact(logs.stdout + "\n" + logs.stderr).slice(-5000)}`,
                );
              }
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
        }
        let image = definition.image;
        if (definition.build) {
          const dockerfile = this.safePath(id, definition.build.dockerfile);
          const context = this.safePath(id, definition.build.context, true);
          image = this.name(id, "image");
          await this.docker(["build", "-t", image, "-f", dockerfile, context]);
        }
        const name = this.name(id);
        const check = await this.run("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          name,
        ]);
        // Process IDs are local to a container lifetime and may be reused after
        // restarting or replacing it. Never adopt an old supervisor PID.
        if (check.code || check.stdout.trim() !== "true")
          rmSync(resolve(this.directory(id), "logs", "preview.pid"), {
            force: true,
          });
        mkdirSync(resolve(this.directory(id), "runtime-home"), {
          recursive: true,
          mode: 0o755,
        });
        mkdirSync(resolve(this.directory(id), "logs"), {
          recursive: true,
          mode: 0o755,
        });
        if (check.code) {
          await this.docker([
            "run",
            "-d",
            "--init",
            "--name",
            name,
            "--label",
            `workbench.session=${id}`,
            "--network",
            network,
            "--network-alias",
            "app",
            "--user",
            `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--pids-limit=512",
            "--memory=2048m",
            "--read-only",
            "--tmpfs",
            "/tmp:rw,nosuid,noexec,size=512m",
            "-e",
            "HOME=/home/agent",
            "-e",
            "CHOKIDAR_USEPOLLING=true",
            "-e",
            "CHOKIDAR_INTERVAL=300",
            ...Object.entries(definition.variables).flatMap(([k, v]) => [
              "-e",
              `${k}=${v}`,
            ]),
            ...definition.ports.flatMap((port) => ["-p", `127.0.0.1::${port}`]),
            "--mount",
            `type=bind,src=${this.repo(id)},dst=/repo`,
            "--mount",
            `type=bind,src=${resolve(this.directory(id), "git")},dst=/repo/.git,readonly`,
            "--mount",
            `type=bind,src=${resolve(this.directory(id), "runtime-home")},dst=/home/agent`,
            "--mount",
            `type=bind,src=${resolve(this.directory(id), "logs")},dst=/session-logs`,
            "-w",
            "/repo",
            image,
            "sh",
            "-c",
            "exec sleep infinity",
          ]);
        } else await this.docker(["start", name]);
        if (
          !existsSync(resolve(this.directory(id), "setup.done")) &&
          definition.setup
        ) {
          const result = await this.exec(id, definition.setup);
          writeFileSync(
            resolve(this.directory(id), "logs", "setup.log"),
            result.output,
          );
          if (result.code)
            throw new Error(
              `Environment setup failed:\n${result.output.slice(-3000)}`,
            );
          writeFileSync(resolve(this.directory(id), "setup.done"), "done");
        }
        if (definition.refresh) {
          const rebuilt = await this.exec(id, definition.refresh);
          ensure(
            rebuilt.code === 0,
            `Preview rebuild failed:\n${rebuilt.output.slice(-3000)}`,
          );
        }
        if (definition.start) await this.startPreview(id, definition.start);
        for (const port of definition.start ? definition.ports : []) {
          const target = await this.docker(["port", name, String(port)]);
          const mapped = target
            .split("\n")
            .find((x) => x.startsWith("127.0.0.1:"));
          ensure(mapped, "Preview did not bind to loopback");
          state.services.push({ port, target: `http://${mapped}` });
        }
        await Promise.all(
          state.services.map(async (service) => {
            const address = new URL(service.target);
            for (let attempt = 0; attempt < 120; attempt++) {
              let listening = false;
              try {
                const response = await fetch(address, {
                  signal: AbortSignal.timeout(1000),
                  redirect: "manual",
                });
                await response.body?.cancel();
                listening = true;
              } catch {
                /* Docker's published socket can open before the app starts. */
              }
              if (listening) return;
              await new Promise((done) => setTimeout(done, 500));
            }
            const logs = await this.logs(id);
            throw new Error(
              `Preview port ${service.port} did not start. ${logs.find((log) => log.name === "preview.log")?.content.slice(-3000) || "Inspect the start command."}`,
            );
          }),
        );
        state.status = "ready";
        if (!(await this.mergeHead(id))) {
          await this.git(id, ["add", "--all"]);
          state.previewTree = await this.git(id, ["write-tree"]);
        }
        this.save(id, state);
        return state;
      } catch (error) {
        state.status = "failed";
        this.save(id, state);
        throw error;
      }
    });
  }
  // A session needs its checkout; it does not need a working preview. Once the
  // repository is in place, setup/start/service failures are reported so the
  // agent can repair the environment instead of the turn being blocked.
  async prepareChecked(
    target: { session: Session; environment: Environment; project: Project },
    token?: string,
  ): Promise<{ state: RuntimeState; error?: string }> {
    try {
      return {
        state: await this.prepare(
          target.session,
          target.environment,
          target.project,
          token,
        ),
      };
    } catch (error) {
      const state = this.state(target.session.id);
      if (!state?.baseRevision) throw error;
      state.status = "failed";
      this.save(target.session.id, state);
      return { state, error: redact(String(error)).slice(-5000) };
    }
  }
  async startPreview(id: string, start: string) {
    const check = await this.run("docker", [
      "exec",
      this.name(id),
      "python3",
      "-c",
      "import os; p='/session-logs/preview.pid'; pid=int(open(p).read()) if os.path.isfile(p) else 0; os.kill(pid,0) if pid>1 else exit(1)",
    ]);
    if (check.code === 0) return;
    const script =
      "import os,subprocess\nlog=open('/session-logs/preview.log','a')\np=subprocess.Popen(" +
      JSON.stringify(start) +
      ",shell=True,stdout=log,stderr=log,start_new_session=True)\nopen('/session-logs/preview.pid','w').write(str(p.pid))\ncode=p.wait()\nlog.write('\\nPreview process exited with code '+str(code)+'\\n');log.flush()";
    await this.docker([
      "exec",
      "-d",
      this.name(id),
      "python3",
      "-u",
      "-c",
      script,
    ]);
  }
  async stopPreview(id: string) {
    await this.run("docker", [
      "exec",
      this.name(id),
      "python3",
      "-c",
      "import os,signal,time; p='/session-logs/preview.pid'; pid=int(open(p).read()) if os.path.isfile(p) else 0\nif pid>1:\n try: os.killpg(pid,signal.SIGTERM)\n except ProcessLookupError: pass\n for _ in range(100):\n  try: os.killpg(pid,0)\n  except ProcessLookupError: break\n  time.sleep(0.05)\n else:\n  try: os.killpg(pid,signal.SIGKILL)\n  except ProcessLookupError: pass",
    ]);
    rmSync(resolve(this.directory(id), "logs", "preview.pid"), { force: true });
  }
  async refreshPreview(id: string, force = false) {
    return this.lock(id, async () => {
      const state = this.state(id);
      ensure(
        state?.status === "ready",
        "Prepare the environment before refreshing its preview",
      );
      ensure(
        !(await this.mergeHead(id)),
        "Resolve merge conflicts before rebuilding the preview",
        409,
      );
      await this.git(id, ["add", "--all"]);
      const tree = await this.git(id, ["write-tree"]);
      if (!force && state.previewTree === tree) return state;
      if (state.definition.refresh) {
        const result = await this.exec(id, state.definition.refresh);
        writeFileSync(
          resolve(this.directory(id), "logs", "refresh.log"),
          result.output,
        );
        ensure(
          result.code === 0,
          `Preview rebuild failed:\n${result.output.slice(-3000)}`,
        );
        await this.stopPreview(id);
        await this.startPreview(id, state.definition.start);
        for (const service of state.services) {
          let ready = false;
          for (let attempt = 0; attempt < 120; attempt++) {
            try {
              const response = await fetch(service.target, {
                signal: AbortSignal.timeout(1000),
              });
              await response.body?.cancel();
              ready = true;
              break;
            } catch {
              await new Promise((done) => setTimeout(done, 250));
            }
          }
          ensure(
            ready,
            "Rebuilt preview did not become available; inspect service logs",
          );
        }
      }
      return this.save(id, {
        ...state,
        previewTree: tree,
        previewRevision: String(Date.now()),
      });
    });
  }
  async reviewSnapshot(id: string, directory: string, revision: string) {
    const repo = resolve(directory, "review-repo"),
      git = resolve(directory, "review-git");
    // A retried review may target a newer revision, so always start from a fresh clone and an empty tree.
    rmSync(repo, { recursive: true, force: true });
    rmSync(git, { recursive: true, force: true });
    mkdirSync(repo, { recursive: true, mode: 0o755 });
    mkdirSync(resolve(repo, ".git"), { recursive: true });
    const r = await this.run("git", [
      "-c",
      "core.hooksPath=/dev/null",
      "clone",
      "--bare",
      "--no-local",
      resolve(this.directory(id), "git"),
      git,
    ]);
    ensure(r.code === 0, redact(r.stderr));
    writeFileSync(
      resolve(git, "config"),
      "[core]\n repositoryformatversion = 0\n bare = false\n",
    );
    const checkout = await this.run("git", [
      "--git-dir",
      git,
      "--work-tree",
      repo,
      "-c",
      "core.hooksPath=/dev/null",
      "checkout",
      "-f",
      revision,
      "--",
      ".",
    ]);
    ensure(checkout.code === 0, redact(checkout.stderr));
    return { repo, git };
  }
  async configure(id: string, definition: EnvironmentDefinition) {
    definition = definitionSchema.parse(definition);
    return this.lock(id, async () => {
      const state = this.state(id);
      ensure(state, "Prepare the environment before configuring it");
      const topology = (d: EnvironmentDefinition) =>
        JSON.stringify({
          image: d.image,
          build: d.build,
          ports: d.ports,
          services: d.services,
          variables: d.variables,
        });
      if (topology(state.definition) !== topology(definition)) {
        for (const suffix of [
          "runtime",
          ...state.definition.services.map((x) => x.name),
        ])
          await this.run("docker", ["rm", "-f", this.name(id, suffix)]);
        state.status = "sleeping";
        state.services = [];
        state.generation++;
      } else if (
        state.definition.start !== definition.start ||
        state.definition.setup !== definition.setup ||
        state.definition.refresh !== definition.refresh
      ) {
        await this.stopPreview(id);
        state.status = "sleeping";
      }
      if (state.definition.setup !== definition.setup)
        rmSync(resolve(this.directory(id), "setup.done"), { force: true });
      if (state.definition.setup !== definition.setup)
        state.status = "sleeping";
      return this.save(id, { ...state, definition });
    });
  }
  safePath(id: string, path: string, directory = false) {
    ensure(
      path.length <= 1000 &&
        !path.includes("\0") &&
        !path.startsWith("/") &&
        !path.split(/[\\/]/).some((p) => p === ".." || p === ".git"),
      "Invalid session path",
      403,
    );
    const root = realpathSync(this.repo(id));
    const target = resolve(root, path || ".");
    ensure(
      target === root || target.startsWith(root + sep),
      "Path escapes session",
      403,
    );
    let current = root;
    for (const part of relative(root, target).split(sep).filter(Boolean)) {
      current = resolve(current, part);
      if (existsSync(current) || this.isLink(current)) {
        const st = lstatSync(current);
        ensure(
          !st.isSymbolicLink(),
          "Symbolic links are not writable session paths",
          403,
        );
        if (current !== target) ensure(st.isDirectory(), "Invalid path", 403);
      }
    }
    if (existsSync(target)) {
      const st = lstatSync(target);
      ensure(
        directory ? st.isDirectory() : st.isFile(),
        "Expected a regular session file",
        400,
      );
    }
    return target;
  }
  private isLink(path: string) {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  }
  async files(id: string, includeIgnored = false) {
    if (!includeIgnored) {
      const paths = (
        await this.git(id, [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
        ])
      )
        .split("\0")
        .filter(Boolean);
      return [...new Set(paths)]
        .filter((path) => {
          try {
            const info = lstatSync(this.safePath(id, path));
            return info.isFile() && info.nlink === 1;
          } catch {
            return false;
          }
        })
        .sort()
        .slice(0, 3000);
    }
    const root = this.repo(id);
    const files: string[] = [];
    const visit = (path: string) => {
      if (files.length >= 3000) return;
      for (const e of readdirSync(path, { withFileTypes: true })) {
        if (
          [".git", "node_modules", ".cache", ".venv", "dist"].includes(
            e.name,
          ) ||
          e.isSymbolicLink()
        )
          continue;
        const full = resolve(path, e.name);
        if (e.isDirectory()) visit(full);
        else if (e.isFile()) files.push(relative(root, full));
        if (files.length >= 3000) break;
      }
    };
    visit(root);
    return files.sort();
  }
  read(id: string, path: string) {
    idSchema.parse(id);
    return sessionFile(this.repo(id), path);
  }
  async write(id: string, path: string, content: string, version: string) {
    return this.lock(id, async () =>
      sessionFile(this.repo(id), path, { content, version }),
    );
  }
  async checkpoint(id: string, label: string, message?: string) {
    return this.lock(id, async () => {
      const merging = await this.mergeHead(id);
      if ((await this.mergeConflicts(id)).length)
        return {
          revision: await this.git(id, ["rev-parse", "HEAD"]),
          label: "Merge conflicts awaiting resolution",
        };
      await this.git(id, ["add", "--all"]);
      const paths = (
        await this.git(id, ["diff", "--cached", "--name-only", "-z"])
      )
        .split("\0")
        .filter(Boolean);
      // A new commit is labelled by what changed; otherwise the caller's label
      // describes the moment, such as the start of the session.
      if (paths.length || merging) {
        label = (
          message ||
          (paths.length === 1
            ? `Update ${paths[0]}`
            : `Update ${paths.length} files`)
        )
          .replace(/[\r\n]/g, " ")
          .slice(0, 120);
        await this.git(id, ["commit", "-m", label]);
      }
      const revision = await this.git(id, ["rev-parse", "HEAD"]);
      const state = this.state(id)!;
      this.save(id, { ...state, revision });
      return { revision, label };
    });
  }
  async revision(id: string) {
    if (await this.mergeHead(id)) return undefined;
    await this.git(id, ["add", "--all"]);
    const tree = await this.git(id, ["write-tree"]);
    const head = await this.git(id, ["rev-parse", "HEAD^{tree}"]);
    return tree === head
      ? await this.git(id, ["rev-parse", "HEAD"])
      : undefined;
  }
  async mergeHead(id: string): Promise<string | undefined> {
    const path = resolve(this.directory(id), "git", "MERGE_HEAD");
    return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
  }
  async mergeConflicts(id: string) {
    return (
      await this.git(id, ["diff", "--name-only", "--diff-filter=U", "-z"])
    )
      .split("\0")
      .filter(Boolean);
  }
  async mergeMain(id: string, revision: string) {
    ensure(/^[a-f0-9]{40,64}$/.test(revision), "Invalid main revision");
    return this.lock(id, async () => {
      const pending = await this.mergeHead(id);
      if (pending)
        return {
          mainRevision: pending,
          conflicts: await this.mergeConflicts(id),
        };
      ensure(
        await this.revision(id),
        "Checkpoint changes before integrating main",
        409,
      );
      const result = await this.gitResult(id, [
        "-c",
        "commit.gpgSign=false",
        "merge",
        "--no-ff",
        "--no-commit",
        revision,
      ]);
      const conflicts = await this.mergeConflicts(id);
      ensure(
        result.code === 0 || conflicts.length,
        redact(result.stderr || result.stdout),
      );
      return { mainRevision: revision, conflicts };
    });
  }
  async resolveMergeConflicts(id: string, paths: string[]) {
    return this.lock(id, async () => {
      ensure(await this.mergeHead(id), "No merge is awaiting resolution", 409);
      const conflicts = await this.mergeConflicts(id);
      ensure(
        paths.length && paths.every((p) => conflicts.includes(p)),
        "Select unresolved conflict paths",
        409,
      );
      for (const path of paths) {
        const target = this.safePath(id, path);
        if (existsSync(target)) {
          const info = lstatSync(target);
          ensure(
            info.isFile() && info.nlink === 1,
            "Conflict resolution must be a regular file",
          );
          ensure(
            !/^(?:<{7,}|>{7,}|\|{7,})(?:\s|$)/m.test(
              readFileSync(target, "utf8"),
            ),
            `Conflict markers remain in ${path}`,
            409,
          );
        }
      }
      await this.git(id, [
        "--literal-pathspecs",
        "add",
        "--all",
        "--",
        ...paths,
      ]);
      return { conflicts: await this.mergeConflicts(id) };
    });
  }
  async diff(id: string) {
    const s = this.state(id)!;
    const committed = await this.git(id, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      s.baseRevision,
      "--",
      ".",
    ]);
    const untracked = await this.git(id, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);
    return {
      content:
        committed +
        "\n" +
        untracked
          .split("\n")
          .filter(Boolean)
          .map((p) => `New file: ${p}`)
          .join("\n"),
      revision: s.revision,
    };
  }
  async restore(id: string, revision: string) {
    ensure(/^[a-f0-9]{40,64}$/.test(revision), "Invalid checkpoint revision");
    return this.lock(id, async () => {
      await this.git(id, ["reset", "--hard", revision]);
      await this.git(id, ["clean", "-fd"]);
      const state = this.state(id)!;
      return this.save(id, { ...state, revision });
    });
  }
  async exec(id: string, script: string) {
    const r = await this.run("docker", [
      "exec",
      this.name(id),
      "sh",
      "-c",
      script,
    ]);
    return {
      code: r.code,
      output: redact(r.stdout + "\n" + r.stderr).slice(-100_000),
    };
  }
  async logs(id: string) {
    const logs = resolve(this.directory(id), "logs");
    if (!existsSync(logs)) return [];
    return readdirSync(logs)
      .filter(
        (p) =>
          /\.log$/.test(p) && !lstatSync(resolve(logs, p)).isSymbolicLink(),
      )
      .slice(0, 40)
      .flatMap((p) => {
        let fd: number | undefined;
        try {
          fd = openSync(
            resolve(logs, p),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) return [];
          const buffer = Buffer.alloc(Math.min(stat.size, 30_000));
          const length = readSync(
            fd,
            buffer,
            0,
            buffer.length,
            Math.max(0, stat.size - buffer.length),
          );
          return [
            {
              name: p,
              content: redact(buffer.subarray(0, length).toString("utf8")),
            },
          ];
        } catch {
          return [];
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      });
  }
  async sleep(id: string) {
    return this.lock(id, async () => {
      const s = this.state(id);
      if (!s) return;
      for (const suffix of [
        "runtime",
        ...s.definition.services.map((x) => x.name),
      ])
        await this.run("docker", [
          "stop",
          "--time",
          "10",
          this.name(id, suffix),
        ]);
      rmSync(resolve(this.directory(id), "logs", "preview.pid"), {
        force: true,
      });
      return this.save(id, { ...s, status: "sleeping", services: [] });
    });
  }
  async resetData(id: string) {
    return this.lock(id, async () => {
      const s = this.state(id)!;
      for (const service of s.definition.services) {
        await this.run("docker", ["rm", "-f", this.name(id, service.name)]);
        if (service.volume)
          await this.run("docker", [
            "volume",
            "rm",
            this.name(id, `data-${service.volume}`),
          ]);
      }
      this.save(id, {
        ...s,
        status: "sleeping",
        generation: s.generation + 1,
        services: [],
      });
      return this.state(id);
    });
  }
}
export const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
