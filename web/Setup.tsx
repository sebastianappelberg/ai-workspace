import { useEffect, useState } from "react";
import { AppWindow, ArrowUpRight, KeyRound, LogIn } from "lucide-react";
import { readJson, statusMessage } from "./ui.tsx";

export type SetupState = {
  setup: true;
  claimed: boolean;
  appName: string;
  app?: { slug?: string; url?: string };
};
const errors: Record<string, string> = {
  expired:
    "The setup session expired or the request came back twice. Enter the setup code again.",
  "github-app":
    "GitHub did not return the new app's credentials. Create the app again.",
};
async function request<T = unknown>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const r = await fetch(`/api/setup${path}`, init).catch(() => {
    throw new Error(statusMessage(0));
  });
  const value = await readJson(r).catch((error) => {
    if (r.ok) throw error;
  });
  if (!r.ok) {
    const errBody =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as { error?: unknown })
        : undefined;
    throw new Error(
      (typeof errBody?.error === "string" && errBody.error) ||
        statusMessage(r.status),
    );
  }
  // Every setup answer carries details; without them the page can't go on.
  if (value === undefined)
    throw new Error("The workbench sent an unreadable answer. Try again.");
  return value as T;
}
const post = <T = unknown,>(path: string, body: unknown) =>
  request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
/**
 * First run of a hosted installation: the setup code proves this browser set
 * up the host, GitHub creates the owner's private sign-in app from a
 * manifest, and signing in with it makes that GitHub account the owner.
 */
export default function Setup({ initial }: { initial: SetupState }) {
  const [state, setState] = useState(initial),
    [code, setCode] = useState(""),
    [organization, setOrganization] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(
      () =>
        errors[new URLSearchParams(location.search).get("error") || ""] || "",
    );
  const reload = async () => setState(await request<SetupState>(""));
  async function claim(value: string) {
    setBusy(true);
    setError("");
    try {
      await post("/claim", { code: value });
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  // The installer's link carries the code in the fragment, which never
  // reaches a server or its logs, also when pasted into an open setup page.
  useEffect(() => {
    const take = () => {
      const linked = new URLSearchParams(location.hash.slice(1)).get("code");
      history.replaceState(null, "", "/setup");
      if (linked) void claim(linked);
    };
    take();
    addEventListener("hashchange", take);
    return () => removeEventListener("hashchange", take);
  }, []);
  async function createApp() {
    setBusy(true);
    setError("");
    try {
      const { action, manifest } = await post<{
        action: string;
        manifest: string;
      }>("/github-app", { organization });
      // GitHub accepts the manifest only as a form posted from the browser.
      const form = document.createElement("form");
      form.method = "post";
      form.action = action;
      const field = document.createElement("input");
      field.type = "hidden";
      field.name = "manifest";
      field.value = manifest;
      form.append(field);
      document.body.append(form);
      form.submit();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  const step = !state.claimed ? 1 : !state.app ? 2 : 3;
  return (
    <main className="setup">
      <section className="setup-card" aria-labelledby="setup-title">
        <h1 id="setup-title">Set up your workspace</h1>
        <ol className="setup-steps" aria-label="Setup steps">
          {["Setup code", "GitHub sign-in app", "Sign in"].map((label, i) => (
            <li
              key={label}
              className={
                i + 1 === step ? "current" : i + 1 < step ? "done" : ""
              }
              aria-current={i + 1 === step ? "step" : undefined}
            >
              {label}
            </li>
          ))}
        </ol>
        {step === 1 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void claim(code);
            }}
          >
            <p>
              Enter the setup code the installer showed. It is also in the{" "}
              <code>setup-code</code> file in the workspace's data directory on
              the server.
            </p>
            <label>
              Setup code
              <input
                className="setup-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                autoFocus
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
              />
            </label>
            <button className="primary" disabled={busy || !code.trim()}>
              <KeyRound className="ui-icon" aria-hidden />
              {busy ? "Checking…" : "Continue"}
            </button>
          </form>
        )}
        {step === 2 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void createApp();
            }}
          >
            <p>
              GitHub creates a private app named{" "}
              <strong>{state.appName}</strong> that only signs you in. It gets
              no access to repositories; you connect those later in Settings.
              Confirm it on GitHub and you come straight back here.
            </p>
            <details>
              <summary>Create it in an organization instead</summary>
              <label>
                Organization
                <input
                  value={organization}
                  onChange={(e) => setOrganization(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Leave empty for your personal account"
                />
              </label>
            </details>
            <button className="primary" disabled={busy}>
              <AppWindow className="ui-icon" aria-hidden />
              {busy ? "Opening GitHub…" : "Create the app on GitHub"}
            </button>
          </form>
        )}
        {step === 3 && (
          <div>
            <p>
              The sign-in app{" "}
              {state.app?.url ? (
                <a href={state.app.url} target="_blank" rel="noreferrer">
                  {state.app.slug}{" "}
                  <ArrowUpRight className="ui-icon" aria-hidden />
                </a>
              ) : (
                "exists"
              )}
              . The GitHub account you sign in with now becomes this workspace's
              only owner.
            </p>
            <div className="setup-actions">
              <a className="button primary" href="/auth/github">
                <LogIn className="ui-icon" aria-hidden />
                Sign in with GitHub
              </a>
              <button
                type="button"
                disabled={busy}
                onClick={() => void createApp()}
              >
                Create a new app instead
              </button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
      </section>
    </main>
  );
}
