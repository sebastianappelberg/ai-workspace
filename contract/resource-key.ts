// A platform resource's id: the same however often it's discovered, and
// made from what names it on its service, so the runner can tell from a
// job's resource identity that it's the resource a grant or approval was
// signed for. For the application and the runner, never the browser.
import { createHash } from "node:crypto";

export const resourceKey = (
  connectionId: string,
  r: { type: string; externalAccountId: string; name: string },
) =>
  `res-${createHash("sha256")
    .update(JSON.stringify([connectionId, r.type, r.externalAccountId, r.name]))
    .digest("hex")
    .slice(0, 32)}`;
