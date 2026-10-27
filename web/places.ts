/**
 * Back and forward through the owner's recent moves, on the browser's own
 * history: each session opened and each panel, result or file shown in it is
 * an entry. The address never changes; an entry's state is the place.
 */
export type Place = {
  /** Unset on the overview. */
  session?: string;
  panel?: string;
  artifactKey?: string;
  artifactVersionId?: string;
  file?: string;
  /** Which of the two a phone shows. */
  mobile?: "conversation" | "panel";
};
const fields = [
  "session",
  "panel",
  "artifactKey",
  "artifactVersionId",
  "file",
  "mobile",
] as const;
const same = (a: Place, b: Place) => fields.every((f) => a[f] === b[f]);
/** The place of the current history entry, unless the app has not set one. */
export const currentPlace = (): Place | undefined => history.state?.place;
/** Replaces the current entry's place without adding a step. */
export function replacePlace(place: Place) {
  history.replaceState({ ...history.state, place }, "");
}
// Moves within a session moments apart, such as arrowing across the panel
// tabs, are one step.
let lastMove = { session: undefined as string | undefined, at: 0 };
/**
 * Records that the owner is at a place. A session alone completes nothing
 * when that session is already the entry's; the first full place of a
 * session just opened completes its entry instead of adding one.
 */
export function visit(place: Place) {
  const current = currentPlace();
  if (current && same(current, place)) return;
  if (!current) return replacePlace(place);
  if (current.session !== place.session) {
    lastMove = { session: undefined, at: 0 };
    return history.pushState({ place }, "");
  }
  if (place.panel === undefined) return;
  if (current.panel === undefined) return replacePlace(place);
  const now = Date.now(),
    recent = lastMove.session === place.session && now - lastMove.at < 1000;
  lastMove = { session: place.session, at: now };
  if (recent) replacePlace(place);
  else history.pushState({ place }, "");
}
/** Calls back with the place the owner went back or forward to. */
export function onPlace(listener: (place: Place) => void) {
  const pop = (event: PopStateEvent) => {
    const place = event.state?.place as Place | undefined;
    lastMove = { session: undefined, at: 0 };
    if (place) listener(place);
  };
  window.addEventListener("popstate", pop);
  return () => window.removeEventListener("popstate", pop);
}
