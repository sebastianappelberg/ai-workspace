// Site checks: a plain request to a public address, which needs no credential.
import { redact } from "../../contract/redact.ts";
import type { Adapter } from "../../contract/integration.ts";

const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);

export const adapter: Adapter = {
  id: "site",
  run: {
    async probe(work, { api }) {
      const started = performance.now();
      try {
        const response = await api.fetch(work.url, {}, { redirects: 3 });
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
