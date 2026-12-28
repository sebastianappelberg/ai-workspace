import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Monitor, MoreHorizontal, RotateCw } from "lucide-react";
import {
  previewOpen,
  type Environment,
  type Session,
  type SessionView,
} from "../shared/types.ts";
import { PopoverMenu, closeMenu } from "./Primitives.tsx";
import { operationLine, operationOpen } from "./Status.tsx";
import { uuid, type ActionRunner, type Panel } from "./app-types.ts";
import { Icon, Select, api } from "./ui.tsx";

/** Whether this browser tab is the one shown, not one in the background. */
function usePageVisible() {
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  return visible;
}

/**
 * The owner's request to start this session's preview, by Start preview or by
 * waking the environment from the panel. It lives beside the panels, so it
 * outlasts looking at another one, and ends once the start begins.
 */
export function usePreviewStart(path: string, e: Environment) {
  // `wakes` are the wakes to await: waking by anything else starts nothing.
  const [request, setRequest] = useState<{ wakes?: string[] }>();
  const [answer, setAnswer] = useState<{ waiting?: boolean; error?: string }>(
    {},
  );
  const awake =
    !!request &&
    (!request.wakes ||
      (!!e.operation &&
        request.wakes.includes(e.operation.id) &&
        !operationOpen(e)));
  const asking =
    awake && e.status === "ready" && e.preview?.status === "stopped";
  useEffect(() => {
    if (awake) setRequest(asking ? {} : undefined);
  }, [awake, asking]);
  useEffect(() => {
    if (!asking) return;
    let current = true;
    setAnswer({});
    const ask = () =>
      api<{ waiting: boolean }>(`${path}/preview/use`, "POST", {
        start: true,
      }).then(
        (v) => current && setAnswer(v),
        (error) => current && setAnswer({ error: (error as Error).message }),
      );
    void ask();
    // A start waiting for tests is asked for again until it begins.
    const timer = setInterval(ask, 3000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [path, asking]);
  return {
    ...answer,
    asking,
    start: () => setRequest({}),
    /** Prepares the environment, then starts its preview. */
    wake: () => {
      // Remembered before asking, because the answer may be lost. A refused
      // wake never runs, so its id matches nothing; an earlier one still may.
      const id = uuid();
      setRequest((r) => ({ wakes: [...(r?.wakes ?? []), id] }));
      return api(`${path}/environment/prepare?operation=${id}`, "POST");
    },
  };
}

export function PreviewPanel({
  path,
  session: s,
  environment: e,
  port,
  onPortChange,
  shown,
  start,
  noPreview,
  select,
  setup,
  action,
}: {
  path: string;
  session: Session;
  environment: SessionView["environment"];
  port?: number;
  onPortChange: (port: number) => void;
  shown: boolean;
  start: ReturnType<typeof usePreviewStart>;
  noPreview: boolean;
  select: (panel: Panel) => void;
  setup: () => void;
  action: ActionRunner;
}) {
  const [preview, setPreview] = useState("");
  const [shared, setShared] = useState("");
  // The latest request for a preview address: an older answer, arriving
  // after the owner left the preview or asked again, is ignored.
  const previewAsked = useRef(0);
  // Why Reload last failed; the page it meant to replace stays meanwhile.
  const [previewError, setPreviewError] = useState("");
  const status = e.preview?.status;
  // In view, a preview is kept from stopping; one that stopped stays so.
  const watched =
    usePageVisible() &&
    shown &&
    e.status === "ready" &&
    status !== "none" &&
    status !== "stopped";
  useEffect(() => {
    if (!watched) return;
    const use = () =>
      void api(`${path}/preview/use`, "POST", {}).catch(() => undefined);
    use();
    const timer = setInterval(use, 30_000);
    return () => clearInterval(timer);
  }, [path, watched, status]);
  /**
   * Asks for a preview address. Reloading keeps the page already shown,
   * with its in-page state, until a replacement address arrives, and says
   * why it could not; opening it shows the placeholder instead.
   */
  const askPreview = ({ reload = false } = {}) => {
    const asked = ++previewAsked.current;
    return api<{ url: string }>(`${path}/preview`, "POST", {
      port,
    }).then(
      (v) => {
        if (asked !== previewAsked.current) return;
        setPreviewError("");
        setPreview(v.url);
      },
      (error) => {
        if (asked !== previewAsked.current) return;
        if (reload)
          setPreviewError(
            `Could not reload the preview: ${(error as Error).message}`,
          );
        else setPreview("");
      },
    );
  };
  // Each preview address is good for one visit, so showing the panel again
  // asks for a new one.
  useEffect(() => {
    setShared("");
    setPreviewError("");
    if (shown && e.status === "ready" && previewOpen(e) && port)
      void askPreview();
    else {
      previewAsked.current++;
      setPreview("");
    }
    return () => {
      previewAsked.current++;
    };
  }, [
    shown,
    e.status,
    e.preview?.status,
    e.generation,
    e.previewRevision,
    port,
  ]);
  const opening = status === "starting" || start.asking;
  const stopped = e.status === "ready" && status === "stopped" && !opening;
  return (
    <div className="preview-panel">
      <div className={`panel-toolbar ${stopped ? "wraps" : ""}`}>
        <span>
          <span
            className={`status-dot ${e.status === "ready" ? "idle" : "paused"}`}
          />
          {e.status === "ready"
            ? opening
              ? "Preview starting"
              : stopped
                ? "Preview stopped"
                : status === "failed"
                  ? "Preview unavailable"
                  : "Environment running"
            : e.status}
        </span>
        {e.status === "ready" ? (
          <>
            {stopped && <button onClick={start.start}>Start preview</button>}
            {(!stopped || e.definition.ports.length > 1) && (
              <Select
                aria-label="Preview port"
                value={port}
                onChange={(ev) => onPortChange(Number(ev.target.value))}
              >
                {e.definition.ports.map((p) => (
                  <option key={p} value={p}>
                    Port {p}
                  </option>
                ))}
              </Select>
            )}
            {!stopped && (
              <button
                aria-label="Reload preview"
                disabled={!previewOpen(e)}
                title="Reload preview page"
                onClick={() => void askPreview({ reload: true })}
              >
                <Icon icon={RotateCw} />
              </button>
            )}
            {status !== "failed" &&
              (e.services.find((x) => x.port === port)?.url || preview) && (
                <a
                  className="open-tab"
                  // Entered through the workbench, which knows the
                  // owner, so no sign-in link is involved.
                  href={`/api${path}/preview/open?port=${port}`}
                  target="_blank"
                  rel="noreferrer"
                  title="Open the running application in its own tab, as when it runs locally"
                >
                  Open in tab <Icon icon={ArrowUpRight} />
                </a>
              )}
            <PopoverMenu
              className="preview-actions"
              popover="preview-actions-popover"
              label="Preview actions"
              summary={<Icon icon={MoreHorizontal} />}
            >
              {e.definition.refresh && (
                <>
                  <button
                    disabled={
                      !!s.activeExecutionId ||
                      operationOpen(e) ||
                      (s.writer !== null && s.writer !== "owner")
                    }
                    onClick={(event) => {
                      closeMenu(event);
                      void action(() =>
                        api(path + "/environment/refresh", "POST"),
                      );
                    }}
                  >
                    Rebuild preview
                  </button>
                  <p>
                    Build and restart the preview server. Changes rebuild
                    automatically.
                  </p>
                </>
              )}
              <button
                disabled={status === "failed"}
                onClick={() =>
                  void action(async () => {
                    const v = await api<{ url: string }>(
                      path + "/preview/share",
                      "POST",
                      { port },
                    );
                    setShared(v.url);
                    await navigator.clipboard
                      ?.writeText(v.url)
                      .catch(() => undefined);
                  })
                }
              >
                Copy share link
              </button>
              {shared ? (
                <input
                  aria-label="Share link"
                  readOnly
                  value={shared}
                  onFocus={(event) => event.target.select()}
                />
              ) : null}
              <p>
                Anyone with the link can view this preview for 7 days, without
                your identity.
              </p>
            </PopoverMenu>
          </>
        ) : (
          <button onClick={() => void action(start.wake)}>
            {e.status === "sleeping" && e.startup
              ? "Wake environment"
              : "Start environment"}
          </button>
        )}
      </div>
      {previewError && (
        <p role="alert" className="error-text preview-error">
          {previewError}
        </p>
      )}
      {shown && preview && previewOpen(e) ? (
        <iframe
          title="Live application preview"
          src={preview}
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
        />
      ) : noPreview ? (
        <div className="empty preview-empty">
          <div className="preview-symbol">
            <Icon icon={Monitor} className="illustration-icon" />
          </div>
          <h3>No preview for this project.</h3>
          <p>
            {e.error ||
              "It has no server to preview. Test results appear in Artifacts after each turn, and the terminal runs it directly."}
          </p>
          <div className="inline">
            <button onClick={() => select("artifacts")}>Show artifacts</button>
            <button onClick={() => select("terminal")}>Open terminal</button>
          </div>
        </div>
      ) : (
        <div className="empty preview-empty">
          <div className="preview-symbol">
            <Icon icon={Monitor} className="illustration-icon" />
          </div>
          <h3>
            {opening
              ? "Your preview is starting."
              : stopped
                ? "Your preview is stopped."
                : "Your application, right here."}
          </h3>
          <p>
            {e.preview?.error ||
              e.error ||
              (opening
                ? start.error ||
                  (start.waiting
                    ? "It starts once the tests or other work running in this session finish."
                    : "You can keep working while the application starts.")
                : stopped
                  ? "Start it when you want to see the application."
                  : "") ||
              "Keep a preview open while you discuss, experiment, and make changes."}
          </p>
          {e.status === "ready" && status === "failed" && (
            <button
              onClick={() =>
                void action(() =>
                  api(`${path}/preview/use`, "POST", { retry: true }),
                )
              }
            >
              Start again
            </button>
          )}
          {!e.definition.start && (
            <button onClick={setup}>Configure start command</button>
          )}
        </div>
      )}
      <footer className="preview-footer">
        {operationOpen(e) || e.operation?.status === "failed" ? (
          <span
            role="status"
            className={e.operation?.status === "failed" ? "error-text" : ""}
            title={e.operation?.error}
          >
            {operationLine(e.operation!)}
          </span>
        ) : (
          <span>
            {e.definition.services.length
              ? `${e.definition.services.length} backing services`
              : "Session environment"}
          </span>
        )}
        <button
          disabled={!!s.writer || !!s.activeExecutionId}
          onClick={() =>
            void action(() => api(path + "/environment/sleep", "POST"))
          }
        >
          Sleep
        </button>
      </footer>
    </div>
  );
}
