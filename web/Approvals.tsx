import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowRight, KeyRound, Stamp, Trash2 } from "lucide-react";
import type { ApprovalView } from "../contract/approvals.ts";
import type { Project } from "../shared/types.ts";
import { api, Icon } from "./ui.tsx";
import { ago } from "./OperationsBatch.tsx";

/**
 * The approvals inbox: everything waiting for the owner, whoever proposed it,
 * and what was decided lately. Each row opens the view that applies it:
 * a Workspace proposal's card (Apply), or a batch's passkey prompt.
 */
type Tab = "open" | "decided";
const tabs: { id: Tab; name: string }[] = [
  { id: "open", name: "Waiting" },
  { id: "decided", name: "Decided" },
];
const statusWords: Record<ApprovalView["status"], string> = {
  pending: "Waiting for you",
  applying: "Applying",
  applied: "Applied",
  partial: "Partly applied",
  failed: "Failed",
  unknown: "Outcome unknown",
  discarded: "Discarded",
  expired: "Can't be applied any more",
};
const shownItems = 3;
/** How many rows a tab shows at first, and how many more each "Show more" adds. */
const pageSize = 50;
/** The most the API returns per request. */
const requestMax = 100;
interface Loaded {
  items: ApprovalView[];
  /** Whether there are more than the tab shows. */
  more: boolean;
}
/**
 * A tab's newest `count` approvals, asked for one more than shown, so the
 * tab knows whether to offer more.
 */
async function load(tab: Tab, count: number): Promise<Loaded> {
  const items: ApprovalView[] = [];
  while (items.length < count + 1) {
    const limit = Math.min(requestMax, count + 1 - items.length);
    const page = await api<ApprovalView[]>(
      `/approvals?status=${tab}&limit=${limit}&offset=${items.length}`,
    );
    items.push(...page);
    if (page.length < limit) break;
  }
  return { items: items.slice(0, count), more: items.length > count };
}

export function Approvals({
  cursor,
  projects,
  open,
  action,
  nav,
}: {
  /** The latest change the workspace knows of, so the lists reload. */
  cursor: number;
  projects: Project[];
  /** Opens where an approval is applied. */
  open: (approval: ApprovalView) => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
  nav: ReactNode;
}) {
  const tabsId = useId();
  const [tab, setTab] = useState<Tab>("open");
  const [lists, setLists] = useState<Partial<Record<Tab, Loaded>>>({});
  const [failed, setFailed] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  // How many rows each tab shows, so a refresh keeps the ones shown more.
  const shown = useRef<Record<Tab, number>>({
    open: pageSize,
    decided: pageSize,
  });
  const request = useRef(0);
  const refresh = (which: Tab, count: number) => {
    const id = ++request.current;
    return load(which, count).then(
      (loaded) => {
        if (id !== request.current) return;
        shown.current[which] = count;
        setLists((known) => ({ ...known, [which]: loaded }));
        setFailed("");
      },
      (e) => id === request.current && setFailed((e as Error).message),
    );
  };
  useEffect(() => {
    void refresh(tab, shown.current[tab]);
    return () => {
      request.current++;
    };
  }, [tab, cursor]);
  const loaded = lists[tab];
  const list = loaded?.items;
  const projectName = (id?: string) =>
    id ? projects.find((p) => p.id === id)?.name : undefined;
  return (
    <div className="overview project-page approvals-page">
      <header className="project-page-header">
        <div className="overview-title">
          {nav}
          <div className="project-page-title">
            <h1>Approvals</h1>
            <p>What agents proposed, waiting for you to apply it.</p>
          </div>
        </div>
      </header>
      <div
        role="tablist"
        aria-label="Approvals"
        className="project-tabs"
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          // Two tabs: the arrows switch, Home and End go to either end.
          const chosen: Tab =
            event.key === "Home"
              ? "open"
              : event.key === "End"
                ? "decided"
                : tab === "open"
                  ? "decided"
                  : "open";
          setTab(chosen);
          document.getElementById(`${tabsId}-${chosen}`)?.focus();
        }}
      >
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            id={`${tabsId}-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`${tabsId}-panel`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
          >
            {t.name}
          </button>
        ))}
      </div>
      <section
        role="tabpanel"
        id={`${tabsId}-panel`}
        aria-labelledby={`${tabsId}-${tab}`}
        className="project-section"
      >
        {failed && (
          <p role="alert" className="hint warning">
            {failed}
          </p>
        )}
        {!list ? (
          !failed && <p className="hint">Loading…</p>
        ) : list.length === 0 ? (
          <div className="empty">
            <h3>
              {tab === "open"
                ? "Nothing waits for you"
                : "Nothing decided lately"}
            </h3>
            <p>
              {tab === "open"
                ? "When an agent proposes a change only you can make, or a write to an app, it waits here."
                : "Approvals you applied or discarded in the last 30 days show here."}
            </p>
          </div>
        ) : (
          <ul className="approval-list">
            {list.map((a) => (
              <li key={a.id} className={`approval-row ${a.status}`}>
                <div className="approval-main">
                  <strong>{a.title}</strong>
                  <small>
                    {[
                      projectName(a.projectId),
                      a.proposedBy
                        ? "Proposed by Workspace"
                        : "Proposed by you",
                      ago(
                        a.status === "pending" || a.status === "applying"
                          ? a.createdAt
                          : (a.decidedAt ?? a.createdAt),
                      ),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                  {a.items.length > 0 && (
                    <ul className="approval-items">
                      {a.items.slice(0, shownItems).map((item, i) => (
                        <li key={i}>
                          {item.label}
                          {item.destructive && (
                            <span className="approval-flag">destructive</span>
                          )}
                          {item.external && (
                            <span className="approval-flag">sends outside</span>
                          )}
                          {item.detail && <small>{item.detail}</small>}
                        </li>
                      ))}
                      {a.items.length > shownItems && (
                        <li className="hint">
                          and {a.items.length - shownItems} more
                        </li>
                      )}
                    </ul>
                  )}
                </div>
                <div className="approval-side">
                  <span className="approval-status">
                    {a.status === "pending" ? (
                      <>
                        <Icon icon={a.needs === "passkey" ? KeyRound : Stamp} />
                        {a.needs === "passkey"
                          ? "Needs your passkey"
                          : "Needs Apply"}
                      </>
                    ) : (
                      statusWords[a.status]
                    )}
                  </span>
                  <div className="approval-actions">
                    {a.status === "pending" && (
                      <button
                        aria-label={`Discard ${a.title}`}
                        title="Discard"
                        onClick={() =>
                          void action(async () => {
                            const next = await api<ApprovalView>(
                              `/approvals/${a.id}/discard`,
                              "POST",
                            );
                            setLists((known) => ({
                              ...known,
                              open: known.open && {
                                ...known.open,
                                items: known.open.items.filter(
                                  (x) => x.id !== a.id,
                                ),
                              },
                              decided: known.decided && {
                                ...known.decided,
                                items: [next, ...known.decided.items],
                              },
                            }));
                          })
                        }
                      >
                        <Icon icon={Trash2} />
                      </button>
                    )}
                    <button
                      className={a.status === "pending" ? "primary" : ""}
                      onClick={() => open(a)}
                    >
                      {a.status === "pending" ? "Review" : "Open"}{" "}
                      <Icon icon={ArrowRight} />
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {loaded?.more && (
          <button
            className="approvals-more"
            disabled={loadingMore}
            onClick={() => {
              setLoadingMore(true);
              void refresh(tab, shown.current[tab] + pageSize).finally(() =>
                setLoadingMore(false),
              );
            }}
          >
            {loadingMore ? "Loading…" : "Show more"}
          </button>
        )}
      </section>
    </div>
  );
}
