import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { ArrowUpRight, ChevronLeft, X } from "lucide-react";
import type { ApprovalPlace } from "../contract/approvals.ts";
import {
  harnessIds,
  harnessInfo,
  type HarnessId,
} from "../shared/harnesses.ts";
import type { Model, PushDevice } from "../shared/types.ts";
import { AccessSettings, type AccessEditing } from "./Access.tsx";
import { AppearanceSettings } from "./Appearance.tsx";
import { ConnectionSettings } from "./Connections.tsx";
import { ModelFields } from "./Models.tsx";
import { PasskeySettings } from "./Passkeys.tsx";
import { Modal } from "./Primitives.tsx";
import { SnippetSettings } from "./Snippets.tsx";
import type { ActionRunner, State } from "./app-types.ts";
import {
  forgetPushDevice,
  pushDevice,
  setPush,
  setTurnNotifications,
  usePush,
  useTurnNotifications,
} from "./notifications.ts";
import { narrowScreen } from "./platform.ts";
import { reducedMotion, swipeTracker } from "./swipe.ts";
import { api, Icon, Select } from "./ui.tsx";

/** Settings, grouped so each category shows only what belongs together. */
const settingsCategories = [
  { id: "accounts", name: "Accounts" },
  { id: "agents", name: "Agents" },
  { id: "automations", name: "Automations" },
  { id: "snippets", name: "Snippets" },
  { id: "notifications", name: "Notifications" },
  { id: "appearance", name: "Appearance" },
  { id: "system", name: "System" },
] as const;
type SettingsCategory = (typeof settingsCategories)[number]["id"];

/**
 * On a phone a swipe right anywhere in Settings goes back, following the
 * finger: a category page, header and all, slides off the list of categories
 * beneath, which comes in from a little to the left and brightens as it
 * does, and the list slides off the dimmed page. Runs before paint, so a
 * finished swipe's page stays where the finger left it until the next one
 * replaces it. Access, a page within Accounts, slides off under the header,
 * and Accounts takes its place.
 */
function useSettingsSwipe(
  form: RefObject<HTMLFormElement | null>,
  category: SettingsCategory | undefined,
  /** A page within the category is open. */
  nested: boolean,
  onBack: () => void,
) {
  // The page refreshing mid-swipe gives a new back, which mustn't restart it.
  const back = useRef(onBack);
  back.current = onBack;
  useLayoutEffect(() => {
    const node = form.current,
      dialog = node?.closest("dialog"),
      panel = node?.querySelector<HTMLElement>(".settings-panel");
    if (!node || !dialog || !panel) return;
    // What slides: a page within the category, the category over the list, or
    // Settings over the page.
    const overList = !!category && !nested;
    const page = nested
      ? (panel.querySelector<HTMLElement>(":scope > div:not([hidden])") ??
        panel)
      : category
        ? panel
        : dialog;
    // What a category uncovers: Settings' header and its list, shaded.
    const beneath = overList
      ? [
          dialog.querySelector<HTMLElement>(":scope > header"),
          node.querySelector<HTMLElement>(".settings-nav"),
        ].filter((el): el is HTMLElement => !!el)
      : [];
    const shade = overList
      ? node.querySelector<HTMLElement>(".settings-dim")
      : null;
    const moving = [page, ...beneath, ...(shade ? [shade] : [])];
    const width = () => page.getBoundingClientRect().width;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      node.classList.remove("swiping-back");
      for (const el of moving) {
        el.style.transform = "";
        el.style.opacity = "";
        el.style.transition = "";
      }
    };
    /** The page x from where it rests, which is part of the way back. */
    const slide = (x: number) => {
      page.style.transform = x ? `translateX(${x}px)` : "";
      if (!overList) return;
      const left = 1 - x / width();
      for (const el of beneath)
        el.style.transform = left
          ? `translateX(${-0.3 * left * width()}px)`
          : "";
      if (shade) shade.style.opacity = String(left);
    };
    const swipe = swipeTracker({
      side: () => (narrowScreen.matches ? 1 : undefined),
      width,
      follow: (dx) => {
        clearTimeout(timer);
        if (overList) node.classList.add("swiping-back");
        for (const el of moving) el.style.transition = "none";
        slide(Math.max(0, dx));
      },
      release: (done) => {
        const finish = () => (done ? back.current() : settle());
        if (reducedMotion()) return finish();
        for (const el of moving)
          el.style.transition = "transform 0.2s ease, opacity 0.2s ease";
        slide(done ? width() : 0);
        timer = setTimeout(finish, 200);
      },
    });
    dialog.addEventListener("touchstart", swipe.start, { passive: true });
    dialog.addEventListener("touchmove", swipe.move, { passive: false });
    dialog.addEventListener("touchend", swipe.end);
    dialog.addEventListener("touchcancel", swipe.cancel);
    return () => {
      settle();
      dialog.removeEventListener("touchstart", swipe.start);
      dialog.removeEventListener("touchmove", swipe.move);
      dialog.removeEventListener("touchend", swipe.end);
      dialog.removeEventListener("touchcancel", swipe.cancel);
    };
  }, [form, category, nested]);
}

export function SettingsDialog({
  state,
  accessFocus,
  onClose,
  action,
}: {
  state: State;
  /** Opens on Accounts, at this access to sign. */
  accessFocus?: Extract<ApprovalPlace, { kind: "access" }>;
  onClose: () => void;
  action: ActionRunner;
}) {
  const fixUpdates = state.automations?.find(
    (a) => a.builtIn === "fix-failed-updates",
  );
  const [settings, setSettings] = useState(state.settings),
    [fixing, setFixing] = useState(fixUpdates?.enabled !== false),
    [githubPending, setGithubPending] = useState<
      "connect" | "cancel" | "disconnect"
    >(),
    [githubError, setGithubError] = useState(""),
    // A phone starts on the list of categories; a wider screen on the first.
    [category, setCategory] = useState<SettingsCategory | undefined>(() =>
      accessFocus || !narrowScreen.matches ? "accounts" : undefined,
    ),
    // The access being signed or changed: a page of its own within Accounts.
    [accessEditing, setAccessEditing] = useState<AccessEditing | undefined>(
      accessFocus && {
        connectionId: accessFocus.connectionId,
        ...(accessFocus.requestId && { requestId: accessFocus.requestId }),
        ...(accessFocus.grantId && {
          grantId: accessFocus.grantId,
          renew: true,
        }),
      },
    );
  const onAccess = category === "accounts" && !!accessEditing;
  const form = useRef<HTMLFormElement>(null);
  /** From access to Accounts, then to the list. */
  const back = () =>
    onAccess ? setAccessEditing(undefined) : setCategory(undefined);
  useSettingsSwipe(form, category, onAccess, category ? back : onClose);
  const tabsId = useId();
  const githubInProgress = [
    "connecting",
    "awaiting_authorization",
    "verifying",
  ].includes(state.github.status);
  const githubProgress =
    githubPending === "disconnect"
      ? "Disconnecting GitHub…"
      : githubPending === "cancel"
        ? "Cancelling connection…"
        : state.github.status === "connected"
          ? state.github.missingScopes?.includes("workflow")
            ? `Connected as ${state.github.login}. Reconnect GitHub (Disconnect, then Connect) to allow pushing changes to workflow files under .github/workflows/.`
            : `Connected as ${state.github.login}`
          : state.github.status === "verifying"
            ? "Verifying GitHub connection…"
            : state.github.status === "awaiting_authorization"
              ? "Waiting for authorization on GitHub…"
              : state.github.status === "connecting" || githubPending
                ? "Requesting authorization code…"
                : state.github.message ||
                  "Connect to clone private repositories and deliver requested pull requests.";
  return (
    <Modal
      title="Settings"
      onClose={onClose}
      // A phone's Back goes from access to Accounts, and from a category to
      // the list, before closing.
      onBack={() => {
        if (!narrowScreen.matches || !category) return false;
        back();
        return true;
      }}
      className="settings-dialog"
      focusField={false}
    >
      <form
        ref={form}
        className={`settings-form ${category ? "showing-category" : ""}`}
        onSubmit={(e) => {
          e.preventDefault();
          void action(async () => {
            await api("/settings", "PATCH", {
              providers: settings.providers,
              review: settings.review,
              automation: settings.automation,
              defaultProvider: settings.defaultProvider,
              balanceProviders: !!settings.balanceProviders,
              capacity: settings.capacity,
              automationsPaused: !!settings.automationsPaused,
            });
            // The switch edits the built-in automation that does it.
            if (fixUpdates && fixUpdates.enabled !== fixing)
              await api(`/automations/${fixUpdates.id}`, "PATCH", {
                enabled: fixing,
              });
            onClose();
          });
        }}
      >
        <nav
          className="settings-nav"
          role="tablist"
          aria-label="Settings categories"
          aria-orientation="vertical"
          onKeyDown={(event) => {
            const at = settingsCategories.findIndex((c) => c.id === category);
            const n = settingsCategories.length;
            const next =
              event.key === "ArrowDown"
                ? (at + 1) % n
                : event.key === "ArrowUp"
                  ? (at - 1 + n) % n
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? n - 1
                      : -1;
            if (next < 0) return;
            event.preventDefault();
            const id = settingsCategories[next].id;
            setCategory(id);
            document.getElementById(`${tabsId}-${id}`)?.focus();
          }}
        >
          {settingsCategories.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              id={`${tabsId}-${c.id}`}
              aria-selected={category === c.id}
              aria-controls={`${tabsId}-panel`}
              tabIndex={
                category === c.id || (!category && c === settingsCategories[0])
                  ? 0
                  : -1
              }
              onClick={() => setCategory(c.id)}
            >
              {c.name}
            </button>
          ))}
        </nav>
        <div className="settings-dim" aria-hidden="true" />
        <div
          className="settings-panel"
          role="tabpanel"
          id={`${tabsId}-panel`}
          aria-labelledby={category && `${tabsId}-${category}`}
        >
          {/* A phone shows one category at a time as a page of its own, whose
              header goes with it when it slides back to the list. */}
          <header className="settings-page-header">
            <button type="button" className="settings-back" onClick={back}>
              <Icon icon={ChevronLeft} /> {onAccess ? "Accounts" : "Settings"}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Close dialog"
              onClick={onClose}
            >
              <Icon icon={X} />
            </button>
          </header>
          {/* Every category stays mounted, so edits survive a look at another. */}
          <div hidden={category !== "accounts"}>
            <SubscriptionSettings state={state} action={action} />
            <section className="settings-section github-settings">
              <h3>GitHub</h3>
              <p
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className={
                  state.github.status === "error" && !githubPending
                    ? "error-text"
                    : undefined
                }
              >
                {githubProgress}
              </p>
              {state.github.status === "awaiting_authorization" && (
                <div className="github-authorization">
                  <label>
                    Authorization code
                    <input
                      className="github-code"
                      aria-label="GitHub authorization code"
                      value={state.github.userCode || ""}
                      readOnly
                      spellCheck={false}
                      autoComplete="off"
                      onFocus={(e) => e.currentTarget.select()}
                      onClick={(e) => e.currentTarget.select()}
                    />
                  </label>
                  <a
                    href="https://github.com/login/device"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Authorize on GitHub <Icon icon={ArrowUpRight} />
                  </a>
                </div>
              )}
              <button
                type="button"
                disabled={!!githubPending}
                onClick={() => {
                  setGithubPending(
                    state.github.status === "connected"
                      ? "disconnect"
                      : githubInProgress
                        ? "cancel"
                        : "connect",
                  );
                  setGithubError("");
                  void action(async () => {
                    try {
                      await api(
                        "/github/connect",
                        state.github.status === "connected" || githubInProgress
                          ? "DELETE"
                          : "POST",
                      );
                    } catch (error) {
                      setGithubError((error as Error).message);
                      throw error;
                    }
                  }).finally(() => setGithubPending(undefined));
                }}
              >
                {githubPending
                  ? "Please wait…"
                  : state.github.status === "connected"
                    ? "Disconnect GitHub"
                    : githubInProgress
                      ? "Cancel connection"
                      : "Connect GitHub"}
              </button>
              {githubError && (
                <p role="alert" className="error-text">
                  {githubError}
                </p>
              )}
            </section>
            <ConnectionSettings projects={state.projects} />
            <AccessSettings
              projects={state.projects}
              editing={accessEditing}
              setEditing={setAccessEditing}
            />
            <PasskeySettings />
          </div>
          <div hidden={category !== "agents"}>
            <div className="settings-section">
              <h3>Models</h3>
              <p className="hint">
                Choose from the models available to your subscriptions.
              </p>
              <label>
                New sessions start with
                <Select
                  value={
                    settings.balanceProviders
                      ? "balanced"
                      : settings.defaultProvider
                  }
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      balanceProviders: e.target.value === "balanced",
                      ...(e.target.value !== "balanced" && {
                        defaultProvider: e.target.value as Model["harness"],
                      }),
                    })
                  }
                >
                  <option value="balanced">Automatic (balance usage)</option>
                  {harnessIds.map((id) => (
                    <option key={id} value={id}>
                      {harnessInfo[id].name} default
                    </option>
                  ))}
                </Select>
              </label>
              {settings.balanceProviders && (
                <p className="hint">
                  Each new session starts with the default model of the provider
                  with the most quota left, spread over the turns already
                  running or waiting. Independent reviews are balanced the same
                  way.
                </p>
              )}
              {harnessIds.map((provider) => (
                <section key={provider} className="settings-group">
                  <h4>{harnessInfo[provider].name} default</h4>
                  <ModelFields
                    fixedProvider
                    catalogs={state.harnesses}
                    value={settings.providers[provider]}
                    onChange={(m) =>
                      setSettings({
                        ...settings,
                        providers: { ...settings.providers, [provider]: m },
                      })
                    }
                  />
                </section>
              ))}
              <section className="settings-group">
                <h4>Independent review</h4>
                <p className="hint">
                  {settings.balanceProviders
                    ? "A session's first review picks the provider, and later reviews keep it, unless you choose a review model for the session. This provider uses this model, any other its default."
                    : "New sessions start with this review model. Existing sessions keep their selection."}
                </p>
                <ModelFields
                  catalogs={state.harnesses}
                  value={settings.review}
                  onChange={(m) => setSettings({ ...settings, review: m })}
                />
              </section>
              <label className="capacity">
                Concurrent agent turns
                <input
                  type="number"
                  min={1}
                  max={16}
                  value={settings.capacity}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      capacity: Number(e.target.value),
                    })
                  }
                />
              </label>
            </div>
          </div>
          <div hidden={category !== "automations"}>
            <div className="settings-section">
              <h3>Automations</h3>
              <p className="hint">
                Automations start work by themselves; each project lists its own
                under Operations. The Workspace's, under its Operations, run on
                a schedule and maintain your projects.
              </p>
              <section
                className="settings-group"
                aria-label="Default automation model"
              >
                <h4>Default automation model</h4>
                <p className="hint">
                  Automations without an override use this model. Existing
                  sessions keep their selection.
                </p>
                <ModelFields
                  catalogs={state.harnesses}
                  defaults={settings.providers}
                  value={settings.automation}
                  onChange={(automation) =>
                    setSettings({ ...settings, automation })
                  }
                />
              </section>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={fixing}
                  onChange={(e) => setFixing(e.target.checked)}
                />
                Start a session to fix a failed workbench update
              </label>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={!!settings.automationsPaused}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      automationsPaused: e.target.checked,
                    })
                  }
                />
                Pause automations (runs in progress continue)
              </label>
            </div>
          </div>
          <div hidden={category !== "snippets"}>
            <SnippetSettings />
          </div>
          <div hidden={category !== "notifications"}>
            <NotificationSettings />
          </div>
          <div hidden={category !== "appearance"}>
            <AppearanceSettings />
          </div>
          <div hidden={category !== "system"}>
            <SystemSettings state={state} />
          </div>
          {/* Only these fields wait for Save; everything else saves at once. */}
          {(category === "agents" || category === "automations") && (
            <div className="dialog-actions">
              <button type="button" onClick={onClose}>
                Cancel
              </button>
              <button className="primary">Save settings</button>
            </div>
          )}
        </div>
      </form>
    </Modal>
  );
}

/**
 * Signs in to the subscriptions agents run on. The worker
 * runs each harness's own sign-in and keeps the login; this shows only the
 * page to open and the code to enter or paste back.
 */
function SubscriptionSettings({
  state,
  action,
}: {
  state: State;
  action: ActionRunner;
}) {
  return (
    <section className="settings-section subscription-settings">
      <h3>Subscriptions</h3>
      <p>
        Agents run on your {namesList(subscriptionOrder)} subscriptions. The
        login stays with the agent worker.
      </p>
      {subscriptionOrder.map((harness) => (
        <SubscriptionLogin
          key={harness}
          harness={harness}
          state={state}
          action={action}
        />
      ))}
    </section>
  );
}

function SubscriptionLogin({
  harness,
  state,
  action,
}: {
  harness: Model["harness"];
  state: State;
  action: ActionRunner;
}) {
  const [code, setCode] = useState(""),
    [pending, setPending] = useState(false);
  const login = state.logins?.find((l) => l.harness === harness);
  const name = harnessInfo[harness].name;
  const active =
    !!login &&
    ["starting", "awaiting_user", "verifying"].includes(login.status);
  const offline = state.worker.status === "offline";
  const signedIn =
    login?.status === "succeeded" || !!state.worker.subscriptions?.[harness];
  const status =
    login?.status === "starting"
      ? "Starting sign-in…"
      : login?.status === "awaiting_user"
        ? login.needsCode
          ? `Sign in on ${name}'s page, then paste the code it shows you.`
          : "Open the sign-in page and enter this one-time code."
        : login?.status === "verifying"
          ? "Checking the code…"
          : offline
            ? "The agent worker is offline."
            : login?.status === "failed"
              ? login.message || "Sign-in failed."
              : signedIn
                ? "Signed in."
                : "Not signed in.";
  const run = (fn: () => Promise<unknown>) => {
    setPending(true);
    void action(fn).finally(() => setPending(false));
  };
  const submit = () =>
    run(async () => {
      await api(`/subscriptions/${harness}/login/code`, "POST", {
        code: code.trim(),
      });
      setCode("");
    });
  return (
    <div className="subscription-login">
      <div className="subscription-row">
        <strong>{name}</strong>
        <span
          aria-live="polite"
          className={
            login?.status === "failed" && !offline
              ? "error-text"
              : signedIn && !active
                ? "signed-in"
                : ""
          }
        >
          {status}
        </span>
        <button
          type="button"
          disabled={pending || (offline && !active)}
          onClick={() =>
            run(() =>
              api(
                `/subscriptions/${harness}/login`,
                active ? "DELETE" : "POST",
              ),
            )
          }
        >
          {active
            ? "Cancel"
            : signedIn
              ? "Sign in again"
              : `Sign in to ${name}`}
        </button>
      </div>
      {login?.status === "awaiting_user" && login.url && (
        <div className="github-authorization">
          {login.userCode && (
            <label>
              One-time code
              <input
                className="github-code"
                aria-label={`${name} one-time code`}
                value={login.userCode}
                readOnly
                spellCheck={false}
                autoComplete="off"
                onFocus={(e) => e.currentTarget.select()}
                onClick={(e) => e.currentTarget.select()}
              />
            </label>
          )}
          <a href={login.url} target="_blank" rel="noreferrer">
            Open {name} sign-in <Icon icon={ArrowUpRight} />
          </a>
        </div>
      )}
      {login?.status === "awaiting_user" && login.needsCode && (
        <div className="subscription-code">
          <label>
            Code from the sign-in page
            <input
              aria-label={`${name} sign-in code`}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                // Enter here submits the code, not the settings form.
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (code.trim()) submit();
                }
              }}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button
            type="button"
            className="primary"
            disabled={pending || !code.trim()}
            onClick={submit}
          >
            Submit code
          </button>
        </div>
      )}
    </div>
  );
}

/** Runs the installation's updater now rather than at its next scheduled check. */
function HostUpdateButton({ host }: { host: NonNullable<State["host"]> }) {
  const [pressing, setPressing] = useState(false),
    [error, setError] = useState("");
  return (
    <div className="host-update-action">
      <button
        disabled={pressing || host.paused || host.requested}
        onClick={async () => {
          setPressing(true);
          setError("");
          try {
            await api("/host/update", "POST");
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setPressing(false);
          }
        }}
      >
        {host.requested ? "Update requested" : "Update now"}
      </button>
      {host.paused ? (
        <span className="hint">Updates are paused on this installation.</span>
      ) : (
        <span className="hint">
          {host.local ? "Builds" : "Tests"}{" "}
          {host.follow === "releases" ? "the latest release" : "main"}, waits
          for running agent turns, then restarts.
        </span>
      )}
      {error && <span className="error-text">{error}</span>}
    </div>
  );
}

/** What the installation follows, and whether it installs updates by itself. */
function HostUpdateSettings({ host }: { host: NonNullable<State["host"]> }) {
  const [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  const save = async (patch: {
    follow?: "releases" | "main";
    automatic?: boolean;
  }) => {
    setSaving(true);
    setError("");
    try {
      await api("/host", "PATCH", patch);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="host-update-settings">
      <label>
        Follow{" "}
        <select
          value={host.follow}
          disabled={saving}
          onChange={(e) =>
            void save({ follow: e.target.value as "releases" | "main" })
          }
        >
          <option value="releases">Releases</option>
          <option value="main">main</option>
        </select>
      </label>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={host.automatic}
          disabled={saving}
          onChange={(e) => void save({ automatic: e.target.checked })}
        />
        Install updates automatically
      </label>
      <p className="hint">
        Applies from the next check,{" "}
        {host.local ? "every minute" : "every half hour"}, or Update now.
      </p>
      {error && <span className="error-text">{error}</span>}
    </div>
  );
}

/** Subscriptions in a stable order the owner can scan: by name. */
const subscriptionOrder: HarnessId[] = [...harnessIds].sort((a, b) =>
  harnessInfo[a].name.localeCompare(harnessInfo[b].name),
);

/** "A and B", or "A, B and C". */
const namesList = (ids: HarnessId[]) => {
  const names = ids.map((id) => harnessInfo[id].name);
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
    : names.join("");
};

/** What keeps this installation running and current, at a glance. */
function SystemSettings({ state }: { state: State }) {
  const versions = subscriptionOrder
    .map((h) => {
      const catalog = state.harnesses.find((c) => c.harness === h);
      return catalog && `${harnessInfo[h].product} ${catalog.version}`;
    })
    .filter(Boolean)
    .join(", ");
  const image = state.worker.agentImage;
  const when = (at: string) => new Date(at).toLocaleString();
  return (
    <section className="settings-section system-settings">
      <h3>System</h3>
      <dl>
        <dt>Agent worker</dt>
        <dd>
          {state.worker.status === "offline"
            ? "Offline"
            : state.worker.status === "ready"
              ? "Online"
              : state.worker.status[0].toUpperCase() +
                state.worker.status.slice(1)}
        </dd>
        <dt>Agent harnesses</dt>
        <dd>
          {versions || "Not reported yet"}
          {image?.error ? (
            <span className="error-text">
              {" "}
              Update check failed {when(image.checkedAt)}: {image.error}
            </span>
          ) : (
            image && (
              <span className="hint">
                {" "}
                Checked for updates {when(image.checkedAt)}.
              </span>
            )
          )}
        </dd>
        {(state.hostUpdate || state.host) && (
          <>
            <dt>Workbench</dt>
            <dd>
              {state.host?.revision && (
                <div>
                  Running{" "}
                  {state.host.version
                    ? `${state.host.version} (${state.host.revision.slice(0, 7)})`
                    : state.host.revision.slice(0, 7)}
                  .
                </div>
              )}
              {state.hostUpdate && (
                <div role="status">
                  {state.hostUpdate.message}{" "}
                  <span className="hint">{when(state.hostUpdate.at)}</span>
                </div>
              )}
              {state.host && (
                <>
                  <HostUpdateButton host={state.host} />
                  <HostUpdateSettings host={state.host} />
                </>
              )}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

/** Saved in this browser immediately, like Appearance. */
function NotificationSettings() {
  const status = useTurnNotifications();
  return (
    <section className="settings-section notification-settings">
      <h3>Notifications</h3>
      <p className="hint">
        Notifies you in this browser when work you asked for finishes or
        something needs you, while you are not looking at its session.
      </p>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={status === "on"}
          disabled={status === "unsupported" || status === "blocked"}
          onChange={(e) => void setTurnNotifications(e.target.checked)}
        />
        Notify when work finishes or needs you
      </label>
      {status === "blocked" && (
        <p className="hint warning">
          This browser blocks notifications for this site. Allow them in the
          browser's site settings, then turn this on.
        </p>
      )}
      {status === "unsupported" && (
        <p className="hint">
          This browser cannot show notifications here. They need HTTPS or
          localhost.
        </p>
      )}
      <PushSettings />
    </section>
  );
}

/** Push notifications for the same news, even with no workspace tab open. */
function PushSettings() {
  const status = usePush(),
    [push, setPushState] = useState<{
      publicKey: string;
      devices: PushDevice[];
    }>(),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [tested, setTested] = useState<Record<string, string>>({});
  const reload = () =>
    api<{ publicKey: string; devices: PushDevice[] }>("/push").then((next) => {
      const own = pushDevice();
      if (own && !next.devices.some((d) => d.id === own)) forgetPushDevice();
      setPushState(next);
    });
  useEffect(() => {
    void reload().catch((e: Error) => setError(e.message));
  }, [status]);
  const run = (fn: () => Promise<unknown>) => {
    setPending(true);
    setError("");
    void fn()
      .then(reload)
      .catch((e: Error) => setError(e.message))
      .finally(() => setPending(false));
  };
  const own = pushDevice();
  return (
    <div className="push-settings">
      <label className="checkbox">
        <input
          type="checkbox"
          checked={status === "on"}
          disabled={
            pending ||
            !push ||
            status === "unsupported" ||
            status === "install" ||
            status === "blocked"
          }
          onChange={(e) =>
            run(() => setPush(e.target.checked, push!.publicKey, api))
          }
        />
        Push to this device, even when the workspace is closed
      </label>
      {status === "on" && (
        <p className="hint">
          Push replaces the notifications above in this browser.
        </p>
      )}
      {status === "install" && (
        <p className="hint">
          On iPhone and iPad, push needs the installed app: tap Share, then Add
          to Home Screen, open Workbench from the Home Screen and turn this on
          there.
        </p>
      )}
      {status === "unsupported" && (
        <p className="hint">This browser cannot receive push notifications.</p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {!!push?.devices.length && (
        <ul className="push-devices" aria-label="Push devices">
          {push.devices.map((d) => (
            <li key={d.id} className="subscription-row">
              <strong>{d.label}</strong>
              <span className={d.lastError ? "error-text" : ""}>
                {d.id === own ? "This device · " : ""}
                {tested[d.id] ??
                  d.lastError ??
                  (d.lastSentAt
                    ? `Last sent ${new Date(d.lastSentAt).toLocaleString()}`
                    : `Added ${new Date(d.createdAt).toLocaleDateString()}`)}
              </span>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const result = await api<{
                      status: string;
                      error?: string;
                    }>(`/push/subscriptions/${d.id}/test`, "POST");
                    setTested((t) => ({
                      ...t,
                      [d.id]:
                        result.status === "sent"
                          ? "Test sent"
                          : (result.error ?? "Test failed"),
                    }));
                  })
                }
              >
                Send test
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  run(() =>
                    d.id === own
                      ? setPush(false, push.publicKey, api)
                      : api(`/push/subscriptions/${d.id}`, "DELETE"),
                  )
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
