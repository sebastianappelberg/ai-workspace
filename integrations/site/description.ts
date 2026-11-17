// Site checks: a plain request to a public address, which needs no
// credential, to see that it answers and when its certificate expires.
import type { IntegrationDescription } from "../../contract/integration.ts";

export const description: IntegrationDescription = {
  id: "site",
  name: "Site checks",
  summary: "Check that an address answers, and when its certificate expires.",
  auth: { type: "none" },
  profiles: { platform: ["probe"] },
  resources: [{ type: "site", name: "Site" }],
  hosts: ["{address}"],
  builtIn: ["probe"],
  capabilities: ["url_check"],
};
