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
    `Make ${input.projectName} operable from the workbench by implementing the operations contract, so its production health can be monitored without anyone handling a credential.`,
    `Two files are attached. Find their paths in the artifacts of /context/context.json: "workbench-ops-contract.md" is the contract with reference code, and "check.mjs" is the conformance checker. Copy check.mjs somewhere like /tmp/check.mjs before running it, because attachments have no file extension.`,
    `Do this:`,
    `1. Read the contract, then implement discovery and health in this app's own language and framework. Choose health checks that matter for this app, such as its database, background jobs and the free space of its data directory.`,
    `2. Trust this production public key (kid ${input.keyId}): ${input.publicKey}. It is not a secret and can be committed or kept in configuration. Accept a short list of keys, so it can be rotated later.`,
    `3. Test against the app in this session's environment. Run \`node /tmp/check.mjs keygen /tmp/dev-key.json\` to get a throwaway development key, trust its public key only in development, then run \`node /tmp/check.mjs <dev base URL> --key /tmp/dev-key.json\` until it reports no problems. Never commit the development private key.`,
    `4. Add the checker to the project's own tests where that's practical.`,
    input.baseUrl
      ? `5. The production base URL on record is ${input.baseUrl}. If your implementation serves the contract somewhere else, record the right one with the session tool operation \`operations_url\` and \`url\`.`
      : `5. Work out the production base URL from the repository, and record it with the session tool operation \`operations_url\` and \`url\`. If you can't tell, ask the owner.`,
    `6. Find out how a merge reaches production for this project, and tell the owner in your reply, including any manual step.`,
    `Only health is in scope now; don't implement logs or queues. The owner requests delivery when ready. Once the change is live, the workbench notices and connects by itself.`,
  ].join("\n\n");
}
