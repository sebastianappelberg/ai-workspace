// Subscription sign-in from the workspace UI. The worker runs each harness's
// own login in the login container, relays only its prompt (the page to open
// and a device code) and the code the owner pastes back, and installs the
// resulting login. Credential files never leave the worker.
import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import type { HarnessLoginState, Provider } from "../shared/types.ts";
import {
  installLogin,
  loginContainerArgs,
  stopSubscriptionContainer,
  type WorkerConfig,
} from "./execution.ts";
import { DomainError, redact } from "./domain.ts";

const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g;
// Only the providers' own pages are relayed to the owner.
const hosts: Record<Provider, string[]> = {
  codex: ["openai.com", "chatgpt.com"],
  claude: ["claude.com", "claude.ai", "anthropic.com"],
};
const trusted = (harness: Provider, address: string) => {
  try {
    const url = new URL(address);
    return (
      url.protocol === "https:" &&
      hosts[harness].some(
        (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
      )
    );
  } catch {
    return false;
  }
};
/** What the owner needs from a harness's sign-in output, once it is all there. */
export function loginPrompt(
  harness: Provider,
  output: string,
): Pick<HarnessLoginState, "url" | "userCode" | "needsCode"> | undefined {
  const text = output.replace(ansi, "");
  for (const [address] of text.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    // A prompt the application would refuse is never kept or relayed.
    if (address.length > 2000 || !trusted(harness, address)) continue;
    if (harness === "claude") return { url: address, needsCode: true };
    const code = /\b[A-Z0-9]{4,40}-[A-Z0-9]{4,40}\b/.exec(
      text.slice(text.indexOf(address) + address.length),
    )?.[0];
    return code ? { url: address, userCode: code } : undefined;
  }
}
// Claude prints its failure on the line of its own prompt.
const lastLine = (output: string) =>
  output
    .replace(ansi, "")
    .split("\n")
    .map((line) => line.replace(/^Paste code here if prompted >/i, "").trim())
    .filter(Boolean)
    .at(-1);

export const loginCodeSchemaPattern = /^[\x21-\x7e]{1,2000}$/;
const loginLifetime = 15 * 60_000;

export function harnessLogins(
  config: WorkerConfig & { scope: string },
  report: (state: HarnessLoginState) => void,
  {
    spawn = spawnProcess as (
      command: string,
      args: string[],
      options: object,
    ) => ChildProcess,
    stop = stopSubscriptionContainer,
    install = installLogin,
    signedIn = (_harness: Provider) => {},
    lifetime = loginLifetime,
  } = {},
) {
  const root = resolve(config.root, "logins");
  const active = new Map<
    Provider,
    {
      child: ChildProcess;
      name: string;
      home: string;
      state: HarnessLoginState;
      timer: NodeJS.Timeout;
    }
  >();
  // Each subscription's latest state, finished ones included, which the
  // worker's reports carry. Versions grow with each change, and past a
  // restart, since they start from the clock.
  const latest = new Map<Provider, HarnessLoginState>();
  // Each subscription's newest attempt: an older one's cleanup, finishing
  // after a new start, must not replace what the new one shows.
  const attempts = new Map<Provider, { state: HarnessLoginState }>();
  let version = Date.now();
  const update = (
    entry: { state: HarnessLoginState },
    patch: Partial<HarnessLoginState>,
  ) => {
    if (attempts.get(entry.state.harness) !== entry) return;
    version = Math.max(version + 1, Date.now());
    entry.state = {
      ...entry.state,
      ...patch,
      at: new Date().toISOString(),
      version,
    };
    latest.set(entry.state.harness, entry.state);
    report(entry.state);
  };
  async function end(harness: Provider) {
    const entry = active.get(harness);
    if (!entry) return;
    active.delete(harness);
    clearTimeout(entry.timer);
    await stop(entry.name).catch(() => entry.child.kill("SIGKILL"));
    rmSync(entry.home, { recursive: true, force: true });
    return entry;
  }
  function start(harness: Provider) {
    if (
      harness === "codex"
        ? !config.codexAuthFile
        : !config.claudeCredentialsFile
    )
      throw new DomainError(
        `Set ${harness === "codex" ? "CODEX_AUTH_FILE" : "CLAUDE_CREDENTIALS_FILE"} for the worker to sign in to ${harness === "codex" ? "Codex" : "Claude"}`,
        409,
      );
    const previous = active.get(harness);
    if (previous) void end(harness);
    const id = randomBytes(6).toString("hex");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    // Homes of sign-ins a stopped worker left behind hold nothing of value.
    for (const name of readdirSync(root))
      if (name.startsWith(`${harness}-`) && !previous?.home.endsWith(name))
        rmSync(resolve(root, name), { recursive: true, force: true });
    const home = resolve(root, `${harness}-${id}`);
    mkdirSync(resolve(home, `.${harness}`), { recursive: true, mode: 0o700 });
    const name = `workbench-login-${config.scope}-${harness}-${id}`;
    const child = spawn(
      "docker",
      loginContainerArgs(config.image, home, harness, false, [
        "--name",
        name,
        "--label",
        `workbench.worker=${config.scope}`,
        "--label",
        "workbench.role=login",
      ]),
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const entry = {
      child,
      name,
      home,
      state: {
        harness,
        status: "starting",
        at: new Date().toISOString(),
      } as HarnessLoginState,
      timer: setTimeout(() => {
        if (active.get(harness) !== entry) return;
        void end(harness).then(() =>
          update(entry, {
            status: "failed",
            url: undefined,
            userCode: undefined,
            needsCode: undefined,
            message: "Sign-in timed out. Start it again.",
          }),
        );
      }, lifetime),
    };
    entry.timer.unref?.();
    active.set(harness, entry);
    attempts.set(harness, entry);
    let output = "";
    const read = (chunk: Buffer) => {
      output = (output + chunk).slice(-20_000);
      if (entry.state.status !== "starting") return;
      const prompt = loginPrompt(harness, output);
      if (prompt) update(entry, { status: "awaiting_user", ...prompt });
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.stdin?.on("error", () => {});
    const finish = (failure?: string) => {
      if (active.get(harness) !== entry) return;
      active.delete(harness);
      clearTimeout(entry.timer);
      const done = {
        url: undefined,
        userCode: undefined,
        needsCode: undefined,
      };
      try {
        if (failure) throw new Error(failure);
        install(config, harness, home);
        update(entry, { ...done, status: "succeeded", message: "Signed in." });
        signedIn(harness);
      } catch (error) {
        update(entry, {
          ...done,
          status: "failed",
          message: redact((error as Error).message).slice(0, 300),
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    };
    child.once("error", (error) =>
      finish(`Could not start sign-in: ${error.message}`),
    );
    child.once("close", (code) =>
      finish(
        code === 0
          ? undefined
          : `${entry.state.status === "verifying" ? "The code was not accepted. Start again and paste the whole code. " : ""}${lastLine(output) || `Sign-in stopped (exit code ${code}).`}`,
      ),
    );
    update(entry, {});
    return entry.state;
  }
  function input(harness: Provider, code: string) {
    const entry = active.get(harness);
    if (
      !entry ||
      entry.state.status !== "awaiting_user" ||
      !entry.state.needsCode
    )
      throw new DomainError("No sign-in is waiting for a code", 409);
    entry.child.stdin?.write(`${code}\n`);
    update(entry, { status: "verifying" });
    return entry.state;
  }
  async function cancel(harness: Provider) {
    const entry = await end(harness);
    if (entry)
      update(entry, {
        status: "cancelled",
        url: undefined,
        userCode: undefined,
        needsCode: undefined,
        message: undefined,
      });
  }
  return {
    start,
    input,
    cancel,
    states: () => [...active.values()].map((entry) => entry.state),
    latest: () => [...latest.values()],
    /** The newest version issued so far; a report sampled now covers it. */
    version: () => version,
    async stop() {
      await Promise.allSettled(
        [...active.keys()].map((harness) => end(harness)),
      );
    },
  };
}
