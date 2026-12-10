import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Monitor, MoreHorizontal, RotateCw } from "lucide-react";
import type { Session, SessionView } from "../shared/types.ts";
import { PopoverMenu, closeMenu } from "./Primitives.tsx";
import { operationLine, operationOpen } from "./Status.tsx";
import type { ActionRunner, Panel } from "./app-types.ts";
import { Icon, Select, api } from "./ui.tsx";

export function PreviewPanel({
  path,
  session: s,
  environment: e,
  port,
  onPortChange,
  shown,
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
    if (
      shown &&
      e.status === "ready" &&
      (!e.preview || e.preview.status === "ready") &&
      port
    )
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
  return (
    <div className="preview-panel">
      <div className="panel-toolbar">
        <span>
          <span
            className={`status-dot ${e.status === "ready" ? "idle" : "paused"}`}
          />
          {e.status === "ready"
            ? e.preview?.status === "starting"
              ? "Preview starting"
              : e.preview?.status === "failed"
                ? "Preview unavailable"
                : "Environment running"
            : e.status}
        </span>
        {e.status === "ready" ? (
          <>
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
            <button
              aria-label="Reload preview"
              disabled={!!e.preview && e.preview.status !== "ready"}
              title="Reload preview page"
              onClick={() => void askPreview({ reload: true })}
            >
              <Icon icon={RotateCw} />
            </button>
            {(!e.preview || e.preview.status === "ready") &&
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
                disabled={!!e.preview && e.preview.status !== "ready"}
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
          <button
            onClick={() =>
              void action(() => api(path + "/environment/prepare", "POST"))
            }
          >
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
      {shown && preview && (!e.preview || e.preview.status === "ready") ? (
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
            {e.preview?.status === "starting"
              ? "Your preview is starting."
              : "Your application, right here."}
          </h3>
          <p>
            {e.preview?.error ||
              e.error ||
              (e.preview?.status === "starting"
                ? "You can keep working while the application starts."
                : "") ||
              "Keep a preview open while you discuss, experiment, and make changes."}
          </p>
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
