// The operations kit an agent receives to make an app operable: the contract
// and its checker, read from the release so they are never stale copies.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const root = fileURLToPath(new URL("../docs/operations/", import.meta.url));
const read = (name: string) => readFileSync(resolve(root, name), "utf8");
const block = (name: string, language: string) =>
  `\n\n## File: ${name}\n\n\`\`\`${language}\n${read(name).trimEnd()}\n\`\`\`\n`;
/** The contract with its schemas and reference code, then the checker to run. */
export function operationsKit() {
  const contract = [
    read("contract.md").trimEnd(),
    "\n\n# Attached for reference",
    block("schemas/discovery.json", "json"),
    block("schemas/health.json", "json"),
    block("schemas/logs.json", "json"),
    block("schemas/queues.json", "json"),
    block("schemas/queue-page.json", "json"),
    block("reference/server.ts", "ts"),
    block("reference/server.go", "go"),
  ].join("");
  return [
    {
      name: "workbench-ops-contract.md",
      mime: "text/markdown",
      content: Buffer.from(contract).toString("base64"),
    },
    {
      name: "check.mjs",
      mime: "text/plain",
      content: Buffer.from(read("check.mjs")).toString("base64"),
    },
  ];
}
export function makeOperablePrompt(input: {
  projectName: string;
  publicKey: string;
  keyId: string;
  baseUrl?: string;
}) {
  return [
    `Make ${input.projectName} operable from the workbench by implementing the operations contract, so its production health and logs can be followed without anyone handling a credential.`,
    `Two files are attached. Find their paths in the artifacts of /context/context.json: "workbench-ops-contract.md" is the contract with reference code, and "check.mjs" is the conformance checker. Copy check.mjs somewhere like /tmp/check.mjs before running it, because attachments have no file extension.`,
    `Do this:`,
    `1. Read the contract, then implement discovery, health and logs in this app's own language and framework. Choose health checks that matter for this app, such as its database, background jobs and the free space of its data directory. Send the app's existing logging to the log store as well as stdout, rather than adding log calls, and scrub secrets and personal data before a line is stored.`,
    `2. Trust this production public key (kid ${input.keyId}): ${input.publicKey}. It is not a secret and can be committed or kept in configuration. Accept a short list of keys, so it can be rotated later.`,
    `3. Test against the app in this session's environment. Run \`node /tmp/check.mjs keygen /tmp/dev-key.json\` to get a throwaway development key, trust its public key only in development, then run \`node /tmp/check.mjs <dev base URL> --key /tmp/dev-key.json\` until it reports no problems. Never commit the development private key.`,
    `4. Add the checker to the project's own tests where that's practical.`,
    input.baseUrl
      ? `5. The production base URL on record is ${input.baseUrl}. If your implementation serves the contract somewhere else, record the right one with the session tool operation \`operations_url\` and \`url\`.`
      : `5. Work out the production base URL from the repository, and record it with the session tool operation \`operations_url\` and \`url\`. If you can't tell, ask the owner.`,
    `6. Find out how a merge reaches production for this project, and tell the owner in your reply, including any manual step.`,
    `Only health and logs are in scope now; don't implement queues unless the owner asks. The owner requests delivery when ready. Once the change is live, the workbench notices and connects by itself.`,
  ].join("\n\n");
}
/** The same contract, for an app already connected that doesn't serve logs yet. */
export function addLogsPrompt(input: {
  projectName: string;
  baseUrl?: string;
}) {
  return [
    `Add production logs to ${input.projectName}, which already implements the workbench operations contract${input.baseUrl ? ` at ${input.baseUrl}` : ""}, so its logs can be read and searched from the workbench.`,
    `Two files are attached. Find their paths in the artifacts of /context/context.json: "workbench-ops-contract.md" is the contract with reference code, and "check.mjs" is the conformance checker. Copy check.mjs somewhere like /tmp/check.mjs before running it, because attachments have no file extension.`,
    `Do this:`,
    `1. Read the Logs section of the contract, then implement \`GET {base}/logs\` behind the signature check the app already has, and add "logs" to the capabilities in discovery. Send the app's existing logging to the log store as well as stdout, rather than adding log calls, and scrub secrets and personal data before a line is stored.`,
    `2. Test against the app in this session's environment. Run \`node /tmp/check.mjs keygen /tmp/dev-key.json\` to get a throwaway development key, trust its public key only in development, then run \`node /tmp/check.mjs <dev base URL> --key /tmp/dev-key.json\` until it reports no problems. Never commit the development private key.`,
    `3. Keep the production public key the app already trusts, and don't change the other endpoints.`,
    `4. Tell the owner how this reaches production, including any manual step.`,
    `The owner requests delivery when ready. Once it's live, the workbench notices within the hour and starts collecting by itself; Test connection in Connections makes it notice at once.`,
  ].join("\n\n");
}
/**
 * The same contract, for an app already connected that should offer decisions
 * for the owner to make from the workbench, such as duplicates to merge.
 */
export function addQueuesPrompt(input: {
  projectName: string;
  baseUrl?: string;
}) {
  return [
    `Add queues to ${input.projectName}, which already implements the workbench operations contract${input.baseUrl ? ` at ${input.baseUrl}` : ""}, so the owner can review open items and apply decisions on them from the workbench.`,
    `Two files are attached. Find their paths in the artifacts of /context/context.json: "workbench-ops-contract.md" is the contract with reference code, and "check.mjs" is the conformance checker. Copy check.mjs somewhere like /tmp/check.mjs before running it, because attachments have no file extension.`,
    `Do this:`,
    `1. Read the Queues section of the contract. Work out from the code which decisions the app already asks its admins to make, and ask the owner if it isn't clear which belong in a queue. Each item must carry what a decision needs, in "fields" and "sections", and offer only the actions the app is willing to have run. Mark an action reversible only if the app can really undo it.`,
    `2. Implement \`GET {base}/queues\`, \`GET {base}/queues/{id}\` and \`POST {base}/queues/{id}/items/{item}/actions/{action}\` behind the signature check the app already has, and add "queues" to the capabilities in discovery. A write needs the token's \`htm\`, \`htu\` and \`idk\` claims checked, and must keep each Idempotency-Key's answer, so the same key never acts twice. Record the reason with the decision, with "workbench" as who made it.`,
    `3. Don't offer actions that rework everything at once, such as a full rescore or recheck, and don't change the app's existing endpoints.`,
    `4. Test against the app in this session's environment. Run \`node /tmp/check.mjs keygen /tmp/dev-key.json\` to get a throwaway development key, trust its public key only in development, then run \`node /tmp/check.mjs <dev base URL> --key /tmp/dev-key.json --writes\` until it reports no problems. \`--writes\` sends a real action to the first open item, so only ever use it against development data. Never commit the development private key.`,
    `5. Keep the production public key the app already trusts.`,
    `6. Tell the owner how this reaches production, including any manual step.`,
    `The owner requests delivery when ready. Once it's live, the workbench notices within the hour, or at once with Test connection in Connections, and the queues appear in the project's Operations tab. Nothing is applied without the owner.`,
  ].join("\n\n");
}
