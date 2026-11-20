import type { OperationsView } from "./Operations.tsx";

/**
 * Back and forward through the owner's recent moves, on the browser's own
 * history: each session opened and each panel, result or file shown in it is
 * an entry. The address never changes; an entry's state is the place.
 *
 * The app installed on an iPhone keeps a single entry instead: there iOS
 * gives the screen's left edge to going back as soon as there is an entry to
 * go back to, and the owner wants that swipe to open the drawer.
 */
export type Place = {
  /** Unset on the overview and on a project's page. */
  session?: string;
  /** A page of its own, such as the approvals inbox. */
  page?: "approvals";
  /** A project's page; its tab is the panel. */
  project?: string;
  panel?: string;
  operationsView?: OperationsView;
  batchId?: string;
  artifactKey?: string;
  artifactVersionId?: string;
  file?: string;
  /** Which of the two a phone shows. */
  mobile?: "conversation" | "panel";
};
const fields = [
  "session",
  "page",
  "project",
  "panel",
  "operationsView",
  "batchId",
  "artifactKey",
  "artifactVersionId",
  "file",
  "mobile",
] as const;
/** The app opened from an iPhone or iPad home screen, which has no Back
 *  button; Android's installed app keeps history for its Back. */
export const iosApp =
  typeof navigator !== "undefined" &&
  (navigator as { standalone?: boolean }).standalone === true;
const same = (a: Place, b: Place) => fields.every((f) => a[f] === b[f]);
/** The place of the current history entry, unless the app has not set one. */
export const currentPlace = (): Place | undefined => history.state?.place;
/** Replaces the current entry's place without adding a step. */
export function replacePlace(place: Place) {
  history.replaceState({ ...history.state, place }, "");
}
// Moves within a session or a project's page moments apart, such as arrowing
// across the panel tabs, are one step.
let lastMove = { place: undefined as string | undefined, at: 0 };
const placeKey = (place: Place) =>
  place.session
    ? `session:${place.session}`
    : place.page
      ? `page:${place.page}`
      : `project:${place.project}`;
/**
 * Records that the owner is at a place. A session alone completes nothing
 * when that session is already the entry's; the first full place of a
 * session just opened completes its entry instead of adding one. A project's
 * page is a place of its own, like a session.
 */
export function visit(place: Place) {
  const current = currentPlace();
  if (current && same(current, place)) return;
  if (!current || iosApp) return replacePlace(place);
  if (
    current.session !== place.session ||
    current.project !== place.project ||
    current.page !== place.page
  ) {
    lastMove = { place: undefined, at: 0 };
    return history.pushState({ place }, "");
  }
  if (place.panel === undefined) return;
  if (current.panel === undefined) return replacePlace(place);
  const now = Date.now(),
    recent = lastMove.place === placeKey(place) && now - lastMove.at < 1000;
  lastMove = { place: placeKey(place), at: now };
  if (recent) replacePlace(place);
  else history.pushState({ place }, "");
}
/** Calls back with the place the owner went back or forward to. */
export function onPlace(listener: (place: Place) => void) {
  const pop = (event: PopStateEvent) => {
    const place = event.state?.place as Place | undefined;
    lastMove = { place: undefined, at: 0 };
    if (place) listener(place);
  };
  window.addEventListener("popstate", pop);
  return () => window.removeEventListener("popstate", pop);
}
