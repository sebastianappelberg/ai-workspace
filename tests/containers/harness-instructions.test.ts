import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { harnessArgs, command } from "../../server/execution.ts";
import { reviewOutputSchema } from "../../server/providers.ts";
import { projectTmpfs } from "../../server/runtime.ts";

test(
  "installed providers load shared and nested instructions and send the review schema on fresh and resumed turns",
  { timeout: 150_000 },
  async () => {
    const commands = Object.fromEntries(
      (["codex", "claude"] as const).map((harness) => [
        harness,
        Object.fromEntries(
          (["fresh", "resumed"] as const).map((turn) => [
            turn,
            harnessArgs(
              {
                harness,
                model: "fixture",
                effort: "low",
                ...(turn === "resumed"
                  ? { sessionId: "fixture-native-session" }
                  : {}),
                ...(harness === "claude"
                  ? { instructionsFile: "fixture-instructions.md" }
                  : {}),
                outputSchema: {
                  json: JSON.stringify(reviewOutputSchema),
                  file: "fixture-schema.json",
                },
              },
              `INSTRUCTION_PROBE_${turn}`,
            ),
          ]),
        ),
      ]),
    );
    const fixture = readFileSync(
      new URL("../fixtures/harness-instructions.mjs", import.meta.url),
      "utf8",
    );
    const loader = stripTypeScriptTypes(
      readFileSync(
        new URL("../../server/repository-instructions.ts", import.meta.url),
        "utf8",
      ),
    );
    const loaderModule = `data:text/javascript;base64,${Buffer.from(loader).toString("base64")}`;
    const result = await command(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--tmpfs",
        projectTmpfs,
        process.env.AGENT_IMAGE || "workspace-agent:local",
        "/usr/local/bin/node",
        "--input-type=module",
      ],
      {
        input: `const commands = ${JSON.stringify(commands)};\nconst outputSchema = ${JSON.stringify(reviewOutputSchema)};\nconst loaderModule = ${JSON.stringify(loaderModule)};\n${fixture}`,
        timeout: 140_000,
      },
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(result.timedOut, undefined);
  },
);
