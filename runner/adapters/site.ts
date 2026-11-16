// Site checks: a plain request to a public address, which needs no credential.
import { redact } from "../../contract/redact.ts";
import { guardedFetch } from "../egress.ts";
import type { Adapter } from "./adapter.ts";

const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);

export const site: Adapter = {
  id: "site",
  auth: "none",
  builtIn: ["probe"],
  run: {
    async probe(work, { egress }) {
      const started = performance.now();
      try {
        const response = await guardedFetch({ ...egress, redirects: 3 })(
          work.url,
        );
        const latencyMs = performance.now() - started;
        const challenged = response.headers.get("cf-mitigated") === "challenge";
        let ok = response.status >= 200 && response.status < 400 && !challenged;
        let message = challenged
          ? "The site answered with a bot challenge, not its content"
          : undefined;
        if (
          ok &&
          work.expectText &&
          !(await response.text()).includes(work.expectText)
        ) {
          ok = false;
          message = "The expected text wasn't in the response";
        }
        return {
          ok,
          status: response.status,
          latencyMs,
          ...(response.tlsExpiresAt && { tlsExpiresAt: response.tlsExpiresAt }),
          ...(message && { message }),
        };
      } catch (error) {
        return { ok: false, message: clip(error) };
      }
    },
  },
};
