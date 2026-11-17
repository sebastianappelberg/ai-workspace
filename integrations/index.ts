// The integrations' descriptions, one line each: what the application and the
// UI read about every service, without its code. Adding an integration adds
// its folder and one line here and in adapters.ts, and nothing else.
import type {
  Capability,
  IntegrationDescription,
} from "../contract/integration.ts";
import { description as cloudflare } from "./cloudflare/description.ts";
import { description as opsApp } from "./ops-app/description.ts";
import { description as site } from "./site/description.ts";

export const descriptions: readonly IntegrationDescription[] = [
  cloudflare,
  opsApp,
  site,
];
const byId = new Map(descriptions.map((d) => [d.id, d]));
/** An integration's description, or nothing for one this build doesn't know. */
export const describe = (id: string) => byId.get(id);
/** Its name as the owner knows it, or its id. */
export const integrationName = (id: string) => byId.get(id)?.name ?? id;
/** The one integration with a capability: what the core asks for by role. */
export function integrationFor(capability: Capability): IntegrationDescription {
  const found = descriptions.filter((d) =>
    d.capabilities?.includes(capability),
  );
  if (found.length !== 1)
    throw new Error(
      `Exactly one integration should be ${capability}, not ${found.length}`,
    );
  return found[0];
}
/** Integrations the owner connects by pasting a token. */
export const tokenIntegrations = descriptions.filter(
  (d) => d.auth.type === "token",
);
export const signsInWithToken = (id: string) =>
  byId.get(id)?.auth.type === "token";
/** A resource type's name, from whichever integration describes it. */
export function resourceTypeName(type: string): string {
  for (const d of descriptions)
    for (const r of d.resources) if (r.type === type) return r.name;
  return type;
}
/** An area's name, from its integration's description. */
export function areaName(integration: string, area: string): string {
  return byId.get(integration)?.areas?.find((a) => a.id === area)?.name ?? area;
}

const app = integrationFor("operable");
const check = integrationFor("url_check");
/** The integration of a project's own app, and its resources' type. */
export const appIntegration = app.id;
export const appType = app.resources[0].type;
/** The integration of plain address checks, and its resources' type. */
export const checkIntegration = check.id;
export const checkType = check.resources[0].type;
