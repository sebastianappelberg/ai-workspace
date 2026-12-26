// The Antigravity CLI (agy): a Google AI Pro subscription signed in with
// Google OAuth, stream-json events on stdout, and conversations under
// ~/.gemini/antigravity-cli. It is a prebuilt binary, not an npm package; the
// image installs the release Google's update manifest names, checked against
// the manifest's sha512.
import type { Effort, HarnessModel } from "../../shared/types.ts";
import { efforts } from "../../shared/models.ts";
import {
  asRecord,
  count,
  firstLine,
  isVersion,
  pretty,
  probeRun,
  toolSummary,
  type ActivityEntry,
  type Auth,
  type HarnessAdapter,
  type Release,
  type StreamEvent,
  type Tokens,
} from "./common.ts";

const manifests =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
/** Google's platform name for an architecture Node reports. */
export const agyPlatform = (arch: string = process.arch) => {
  if (arch === "x64") return "linux_amd64";
  if (arch === "arm64") return "linux_arm64";
  throw new Error(`No Antigravity CLI build for ${arch}`);
};

/** The release Google's update manifest names, as Dockerfile arguments. */
export async function agyRelease(
  fetcher: typeof fetch,
  arch?: string,
): Promise<Release> {
  const url = `${manifests}/${agyPlatform(arch)}.json`;
  const response = await fetcher(url, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok)
    throw new Error(`Antigravity update manifest returned ${response.status}`);
  const manifest = (await response.json()) as Record<string, unknown>;
  const { version, url: download, sha512 } = manifest ?? {};
  if (!isVersion(version))
    throw new Error("Unexpected version in the Antigravity update manifest");
  // Only Google's own download host, and a checksum the image build verifies.
  const parsed = URL.parse(String(download));
  const host = parsed?.protocol === "https:" ? parsed.hostname : "";
  if (host !== "storage.googleapis.com" && host !== "dl.google.com")
    throw new Error("Unexpected download in the Antigravity update manifest");
  if (typeof sha512 !== "string" || !/^[a-f0-9]{128}$/.test(sha512))
    throw new Error("Unexpected checksum in the Antigravity update manifest");
  return {
    version,
    args: { AGY_URL: String(download), AGY_SHA512: sha512 },
  };
}

const effortSuffix = new RegExp(`-(${efforts.join("|")})$`);
const effortName = /\s*\((low|medium|high|xhigh|max)\)\s*$/i;
/**
 * `agy models` prints `id<TAB>name` lines, one per model and effort, such as
 * `gemini-4-hydrogen-high<TAB>Gemini 4 Hydrogen (High)`. A run takes the base
 * id with `--effort`, so each base id is one model with its efforts. Models
 * listed without an effort suffix (such as orchestrators) reject `--effort`,
 * so they keep an empty effort list.
 */
export function parseAgyModels(output: string): HarnessModel[] {
  const models = new Map<string, HarnessModel>();
  for (const line of output.split("\n")) {
    const [id, name] = line.split("\t").map((part) => part?.trim());
    if (!id || !name || !/^[a-zA-Z0-9][\w.-]{0,199}$/.test(id)) continue;
    const effort = effortSuffix.exec(id)?.[1] as Effort | undefined;
    const base = effort ? id.slice(0, -effort.length - 1) : id;
    const model = models.get(base) ?? {
      id: base,
      name: name.replace(effortName, "").slice(0, 200) || base,
      efforts: [],
    };
    if (effort && !model.efforts.includes(effort)) model.efforts.push(effort);
    models.set(base, model);
  }
  if (!models.size)
    throw new Error("Antigravity reported no selectable models");
  return [...models.values()].map((model) => ({
    ...model,
    efforts: efforts.filter((e) => model.efforts.includes(e)),
  }));
}

/** Tokens one agy request reported. Its input excludes cache reads, and its
 * output includes thinking. */
export const agyTokens = (u: unknown): Tokens => {
  const usage = asRecord(u);
  return {
    input: count(usage?.input_tokens),
    cacheRead: count(usage?.cache_read_tokens),
    cacheWrite: 0,
    output: count(usage?.output_tokens),
    reasoning: count(usage?.thinking_tokens),
  };
};

const step = (e: StreamEvent) =>
  e?.event === "step_update" ? asRecord(e.step_update) : undefined;
const result = (e: StreamEvent) =>
  e?.event === "result" ? asRecord(e.result) : undefined;
const stepKey = (s: Record<string, unknown>) =>
  `${s.conversation_id}:${s.step_index}`;
const toolName = (s: Record<string, unknown>) =>
  String(asRecord(s.tool_info)?.name ?? s.tool_name ?? "tool");

/** A run's activity, given what each reply step has said so far. */
function activityOf(
  e: StreamEvent,
  replies: Map<string, string>,
): ActivityEntry[] {
  if (e?.event === "init") {
    const init = asRecord(e.init);
    return [
      {
        kind: "event",
        title: `Started ${init?.model ?? "agy"}`,
        detail: pretty({
          conversation_id: e.conversation_id,
          model: init?.model,
          permission_mode: init?.permission_mode,
        }),
      },
    ];
  }
  const r = result(e);
  if (r)
    return [
      {
        kind: r.status === "SUCCESS" ? "event" : "error",
        title:
          r.status === "SUCCESS"
            ? `Finished${r.num_turns ? ` after ${r.num_turns} turns` : ""}`
            : `Finished: ${firstLine(String(r.error || r.status || "failed"))}`,
        detail: pretty(r),
      },
    ];
  const s = step(e);
  if (!s)
    return [
      { kind: "event", title: String(e?.event ?? "event"), detail: pretty(e) },
    ];
  if (s.step_type === "agent_response") {
    const key = stepKey(s);
    const delta = typeof s.text_delta === "string" ? s.text_delta : "";
    const text = (replies.get(key) ?? "") + delta;
    if (s.state !== "DONE") {
      replies.set(key, text);
      return [];
    }
    replies.delete(key);
    return text.trim()
      ? [{ kind: "message", title: firstLine(text), detail: text.trim() }]
      : [];
  }
  if (s.step_type === "tool") {
    const info = asRecord(s.tool_info) ?? {};
    if (s.state !== "DONE")
      return [
        {
          kind: "tool",
          title: toolSummary(toolName(s), info.parameters),
          detail: pretty(info.parameters ?? {}),
        },
      ];
    const output = info.error ?? info.output;
    return [
      {
        kind: info.error ? "error" : "output",
        title: firstLine(String(output ?? `${toolName(s)} finished`)),
        ...(output !== undefined && { detail: pretty(output) }),
      },
    ];
  }
  if (s.step_type === "error_message")
    // A failed model request, usually Google's capacity (503). agy streams no
    // text for it and retries by itself; a run that still fails ends with a
    // result carrying the error, so this is not itself shown as a failure.
    return [
      {
        kind: "event",
        title: "A model request failed; Antigravity retries it",
      },
    ];
  if (s.step_type === "user_input") return [];
  return [
    {
      kind: "event",
      title: String(s.step_type ?? "step"),
      detail: pretty(s),
    },
  ];
}

/** A failure the provider reported: 429 or RESOURCE_EXHAUSTED is a usage
 * limit; capacity errors (503) are failed runs the workbench retries. */
const limitPattern = /RESOURCE_EXHAUSTED|\(code 429\)|quota/i;

/** Signed out, or a login that could not be refreshed: agy fails at once with
 * one result event, no conversation and zero usage, and says so on stderr. */
function agyAuthFailure(log: string, stderr: string): boolean {
  if (!/authentication required/i.test(stderr)) return false;
  let failed = false;
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    const event = asRecord(parsed);
    const r = event && result(event);
    if (!r) return false;
    const usage = asRecord(r.usage) ?? {};
    if (
      r.status !== "ERROR" ||
      r.conversation_id ||
      r.num_turns ||
      Object.values(usage).some((v) => v !== 0) ||
      !/authentication/i.test(String(r.error ?? ""))
    )
      return false;
    failed = true;
  }
  return failed;
}

/**
 * Drives agy's sign-in in the login container. agy has no login command: a
 * bare `agy` shows a menu, then a Google page and a prompt for the code it
 * gives. This picks Google OAuth, relays the page on a line of its own once
 * complete, passes the owner's code to agy, and exits once agy has saved a
 * login. agy draws the address in pieces, so it is read only once the screen
 * has been still for a second, and only a whole request is relayed, once. In
 * a terminal (`npm run local:login`) agy's screen is shown as is. An image
 * without agy gets a plain explanation instead of the child's traceback.
 */
export const agyLogin = String.raw`import fcntl, json, os, pty, re, select, shutil, signal, struct, sys, termios, time, tty, urllib.parse
token = os.path.expanduser("~/.gemini/antigravity-cli/antigravity-oauth-token")
relay = not os.isatty(1)
if not shutil.which("agy"):
  # An agent image from before Antigravity support.
  print("This agent image has no Antigravity CLI yet. Sign in again once the agent image has updated.", flush=True)
  sys.exit(1)
pid, fd = pty.fork()
if pid == 0:
  # A wide screen keeps the sign-in address on one line.
  fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 1000, 0, 0))
  os.environ.setdefault("TERM", "xterm-256color")
  os.execvp("agy", ["agy"])
saved = termios.tcgetattr(0) if os.isatty(0) else None
if saved: tty.setraw(0)
escape = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMc]")
def say(text):
  if relay:
    sys.stdout.write(text + "\n"); sys.stdout.flush()
def signed_in():
  try:
    with open(token) as f: t = json.load(f).get("token") or {}
    return bool(t.get("access_token") and t.get("refresh_token"))
  except (OSError, ValueError, AttributeError):
    return False
def end(code, why=""):
  if saved: termios.tcsetattr(0, termios.TCSADRAIN, saved)
  if why: say(why)
  try: os.kill(pid, signal.SIGTERM)
  except OSError: pass
  sys.exit(code)
def last(screen):
  lines = [l.strip() for l in screen.split("\n") if l.strip()]
  return lines[-1][:300] if lines else ""
def whole(url):
  query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
  return all(query.get(k) for k in ("client_id", "redirect_uri", "scope", "state", "code_challenge"))
screen, chose, shown, entered, inputs, drawn = "", False, None, None, [0], time.time()
while True:
  if signed_in():
    time.sleep(1)
    end(0, "Signed in.")
  if entered and time.time() - entered > 90:
    end(1, "Antigravity did not accept the code. " + last(screen))
  ready = select.select([fd] + inputs, [], [], 0.5)[0]
  if fd in ready:
    try: data = os.read(fd, 65536)
    except OSError: data = b""
    if not data:
      os.waitpid(pid, 0)
      if signed_in(): end(0, "Signed in.")
      end(1, last(screen) or "Antigravity stopped before signing in.")
    if not relay: os.write(1, data)
    screen = (screen + escape.sub("", data.decode("utf8", "replace")).replace("\r", "\n"))[-20000:]
    drawn = time.time()
    if not chose and ("Google OAuth" in screen or "Continue with Google" in screen):
      time.sleep(0.5); os.write(fd, b"\r"); chose = True
  if chose and not shown and time.time() - drawn >= 1:
    found = [u for u in re.findall(r"https://accounts\.google\.com/[^\s\"'<>]+", screen) if whole(u)]
    if found:
      # A copy drawn in part is a prefix of the whole one.
      shown = max(found, key=len)
      say("Open this page to sign in: " + shown)
      say("Paste the authorization code it shows.")
  if 0 in ready:
    data = os.read(0, 4096)
    if not data: inputs = []
    else:
      os.write(fd, data.replace(b"\n", b"\r")); entered = time.time()
`;

export const agy: HarnessAdapter = {
  id: "antigravity",
  image: {
    source: "Google's Antigravity CLI update manifest",
    latest: (fetcher) => agyRelease(fetcher),
    label: "workspace.antigravity-version",
    buildArg: "AGY_VERSION",
  },
  command: ["/usr/local/bin/agy"],
  args: (run, prompt) => [
    "--output-format",
    "stream-json",
    "--model",
    run.model,
    ...(run.effort ? ["--effort", run.effort] : []),
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    ...(run.sessionId ? ["--conversation", run.sessionId] : []),
    "-p",
    prompt,
  ],
  async verify(probe, argv) {
    // agy prints its help on stderr.
    const help = await probe("sh", "-c", "agy --help 2>&1");
    for (const flag of argv({ ...probeRun, sessionId: "probe-session" }, "")
      .filter((arg) => /^--?[a-z]/.test(arg))
      .filter((flag) => !help.includes(` ${flag} `)))
      throw new Error(`The Antigravity CLI no longer provides ${flag}`);
  },
  homeDir: ".gemini",
  // HOME is the agent home, where agy keeps everything.
  env: {},
  credentials: {
    file: ".gemini/antigravity-cli/antigravity-oauth-token",
    configKey: "agyCredentialsFile",
    setting: "AGY_CREDENTIALS_FILE",
    missing: "AGY_CREDENTIALS_FILE must point to a subscription login",
    // A Google account's own sign-in, never a Cloud project or an API key.
    valid: (auth: Auth) => {
      const token = asRecord(auth?.token);
      return (
        auth?.auth_method === "consumer" &&
        typeof token?.access_token === "string" &&
        !!token.access_token &&
        typeof token.refresh_token === "string" &&
        !!token.refresh_token
      );
    },
    invalid:
      "Only Antigravity sign-in with a Google account is supported; no Cloud project or API key",
    forHome: (auth: Auth) => ({
      token: auth.token,
      auth_method: auth.auth_method,
      id_token_email: auth.id_token_email,
    }),
    // Google access tokens last an hour from their refresh.
    refreshedAt: (auth: Auth) => {
      const expiry = asRecord(auth?.token)?.expiry;
      return (
        (typeof expiry === "string" ? Date.parse(expiry) || 0 : 0) - 60 * 60_000
      );
    },
    expiresAt: (auth: Auth) => {
      const expiry = asRecord(auth?.token)?.expiry;
      return typeof expiry === "string" ? Date.parse(expiry) || 0 : 0;
    },
    sameAccount: (a: Auth, b: Auth) => a?.id_token_email === b?.id_token_email,
    horizon: 5 * 60_000,
    plausible: (refreshed: Auth) => {
      const token = asRecord(refreshed?.token);
      return (
        refreshed?.auth_method === "consumer" &&
        typeof token?.refresh_token === "string" &&
        !!token.refresh_token
      );
    },
  },
  login: {
    command: ["python3", "-c", agyLogin],
    hosts: ["accounts.google.com"],
    // Only a complete address, on its own line, is relayed.
    prompt: (text, url) =>
      /^\r?\n/.test(text.slice(text.indexOf(url) + url.length))
        ? { url, needsCode: true }
        : undefined,
  },
  // agy reads AGENTS.md by itself.
  instructionsFile: false,
  outputSchema: false,
  stream: {
    reply: "append",
    nativeId: (e) =>
      e?.conversation_id ??
      step(e)?.conversation_id ??
      result(e)?.conversation_id,
    progress(e) {
      const s = step(e);
      if (
        s?.step_type === "agent_response" &&
        typeof s.text_delta === "string" &&
        s.text_delta
      )
        // Each reply step ends its text with a line break; a blank line
        // separates it from the next.
        return {
          reply: s.state === "DONE" ? `${s.text_delta}\n` : s.text_delta,
        };
      if (s?.step_type === "tool" && s.state !== "DONE")
        return {
          progress: toolSummary(
            toolName(s),
            asRecord(s.tool_info)?.parameters,
          ).slice(0, 200),
        };
      return {};
    },
    activity: (e) => activityOf(e, new Map()),
    activityReader() {
      const replies = new Map<string, string>();
      return (e) => activityOf(e, replies);
    },
    usage(e, meter) {
      // The result's usage covers the whole conversation; each finished reply
      // step is one request of this run.
      const s = step(e);
      if (s?.step_type === "agent_response" && s.state === "DONE" && s.usage)
        meter.requests.set(stepKey(s), agyTokens(s.usage));
    },
    parser() {
      let output = "",
        nativeId: string | undefined,
        actualModel: string | undefined,
        completed = false,
        failed = false,
        error = "",
        limitError = false;
      const replies: string[] = [];
      let partial = "";
      return {
        event(e) {
          const id = agy.stream.nativeId(e);
          if (typeof id === "string" && id) nativeId = id;
          if (e?.event === "init") {
            const init = asRecord(e.init);
            if (typeof init?.model === "string") actualModel = init.model;
          }
          const s = step(e);
          if (s?.step_type === "agent_response") {
            partial += typeof s.text_delta === "string" ? s.text_delta : "";
            if (s.state === "DONE") {
              if (partial.trim()) replies.push(partial.trim());
              partial = "";
            }
          }
          const r = result(e);
          if (r) {
            completed = true;
            if (r.status === "SUCCESS") output = String(r.response ?? "");
            else {
              failed = true;
              error =
                String(r.error || "") ||
                `Antigravity finished with status ${r.status ?? "unknown"}`;
              limitError = limitPattern.test(error);
            }
          }
        },
        finish() {
          if (!failed)
            output ||= [...replies, partial.trim()]
              .filter(Boolean)
              .join("\n\n");
          if (!completed) {
            failed = true;
            error ||= "Provider stopped before completing its response";
          }
          return { output, nativeId, actualModel, failed, error, limitError };
        },
      };
    },
    authFailure: agyAuthFailure,
  },
  conversation: {
    // Each conversation's steps, as JSON lines.
    root: [".gemini", "antigravity-cli", "brain"],
    matches: (file, id) =>
      file === `${id}/.system_generated/logs/transcript.jsonl`,
  },
  async catalog(inImage) {
    return parseAgyModels(await inImage(["agy", "models"]));
  },
};
