// The integrations' descriptions, one line each: what the application and the
// UI read about every service, without its code. Adding an integration adds
// its folder and one line here and in adapters.ts, and nothing else.
import {
  integrationDescriptionSchema,
  type Capability,
  type IntegrationDescription,
} from "../contract/integration.ts";
import { description as cloudflare } from "./cloudflare/description.ts";
import { description as github } from "./github-repos/description.ts";
import { description as opsApp } from "./ops-app/description.ts";
import { description as site } from "./site/description.ts";

export const descriptions: readonly IntegrationDescription[] = [
  cloudflare,
  github,
  opsApp,
  site,
];
const byId = new Map(descriptions.map((d) => [d.id, d]));
/** Tests' stand-ins, by id: always empty outside tests. */
const standIns = new Map<string, IntegrationDescription>();
/**
 * TESTS ONLY: makes a stand-in integration's description known to the
 * lookups by id below, as a registered one is, until the returned undo.
 * It's never among `descriptions`, the token integrations or the ones
 * found by capability, and tests/integrations.test.ts fails if anything
 * outside tests/ calls it.
 */
export function registerDescription(d: IntegrationDescription): () => void {
  const parsed = integrationDescriptionSchema.parse(
    d,
  ) as IntegrationDescription;
  if (byId.has(d.id) || standIns.has(d.id))
    throw new Error(`${d.id} is already registered`);
  standIns.set(d.id, parsed);
  return () => {
    if (standIns.get(d.id) === parsed) standIns.delete(d.id);
  };
}
/** An integration's description, or nothing for one this build doesn't know. */
export const describe = (id: string) => byId.get(id) ?? standIns.get(id);
/** Its name as the owner knows it, or its id. */
export const integrationName = (id: string) => describe(id)?.name ?? id;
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
  describe(id)?.auth.type === "token";
/** Integrations that sign in with the credential of the projects' sources. */
export const sourceIntegrations = descriptions.filter(
  (d) => d.auth.type === "source",
);
/** A resource type's name, from whichever integration describes it. */
export function resourceTypeName(type: string): string {
  for (const d of [...descriptions, ...standIns.values()])
    for (const r of d.resources) if (r.type === type) return r.name;
  return type;
}
/** An area's name, from its integration's description. */
export function areaName(integration: string, area: string): string {
  return describe(integration)?.areas?.find((a) => a.id === area)?.name ?? area;
}

const app = integrationFor("operable");
const check = integrationFor("url_check");
/** The integration of a project's own app, and its resources' type. */
export const appIntegration = app.id;
export const appType = app.resources[0].type;
/** The integration of plain address checks, and its resources' type. */
export const checkIntegration = check.id;
export const checkType = check.resources[0].type;
