// Runs only inside a disposable, network-isolated installed agent image.
// Production arguments arrive on stdin before this fixture. The local API
// captures the actual model context; no account or model inference is used.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const { repositoryInstructions } = await import(loaderModule);
const root = mkdtempSync(resolve(tmpdir(), "instructions-"));
const repo = resolve(root, "repo");
const cwd = resolve(repo, "nested");
mkdirSync(cwd, { recursive: true });
assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
const markers = ["ROOT_INSTRUCTIONS_f3a956", "NESTED_INSTRUCTIONS_b73194"];
writeFileSync(resolve(repo, "AGENTS.md"), `# Repository\n${markers[0]}\n`);
writeFileSync(resolve(cwd, "AGENTS.md"), `# Nested scope\n${markers[1]}\n`);
const forbiddenHook = resolve(root, "unexpected-hook");
mkdirSync(resolve(repo, ".claude"));
writeFileSync(
  resolve(repo, ".claude/settings.json"),
  JSON.stringify({
    hooks: {
      SessionStart: [
        { hooks: [{ type: "command", command: `touch ${forbiddenHook}` }] },
      ],
    },
  }),
);
let requests = [];
let counter = 0;
const api = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = body ? JSON.parse(body) : {};
  if (req.url.includes("count_tokens")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ input_tokens: 100 }));
    return;
  }
  const claude = req.url.includes("/messages");
  if (!claude && !req.url.includes("/responses")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  requests.push(input);
  res.setHeader("content-type", "text/event-stream");
  const event = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const id = `fixture_${++counter}`;
  if (claude) {
    event("message_start", {
      message: {
        id,
        type: "message",
        role: "assistant",
        model: input.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    });
    event("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    });
    event("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: "Fixture response." },
    });
    event("content_block_stop", { index: 0 });
    event("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    });
    event("message_stop", {});
  } else {
    const item = {
      id: `message_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [
        { type: "output_text", text: "Fixture response.", annotations: [] },
      ],
    };
    event("response.created", {
      response: { id, object: "response", status: "in_progress", output: [] },
    });
    event("response.output_item.added", {
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    });
    event("response.content_part.added", {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
    event("response.output_text.delta", {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: "Fixture response.",
    });
    event("response.output_item.done", { output_index: 0, item });
    event("response.completed", {
      response: {
        id,
        object: "response",
        status: "completed",
        output: [item],
        usage: { input_tokens: 100, output_tokens: 3, total_tokens: 103 },
      },
    });
  }
  res.end();
});
await new Promise((done) => api.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${api.address().port}`;

async function run(args, env) {
  return new Promise((done, reject) => {
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    child.stdout.on("data", (b) => (output += b));
    child.stderr.on("data", (b) => (errors += b));
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0)
        reject(
          new Error(
            `Harness exited ${code}: ${(errors + output).slice(-4000)}`,
          ),
        );
      else done(output);
    });
  });
}

try {
  for (const harness of ["codex", "claude"]) {
    const home = resolve(root, harness);
    mkdirSync(resolve(home, ".codex"), { recursive: true });
    mkdirSync(resolve(home, ".claude"), { recursive: true });
    const env = {
      ...process.env,
      HOME: home,
      PWD: cwd,
      CODEX_HOME: resolve(home, ".codex"),
      CLAUDE_CONFIG_DIR: resolve(home, ".claude"),
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_API_KEY: "fixture-only",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    let native;
    for (const turn of ["fresh", "resumed"]) {
      const args = [...commands[harness][turn]];
      if (native) args[args.indexOf("fixture-native-session")] = native;
      if (harness === "codex") {
        const schema = resolve(root, "schema.json");
        writeFileSync(schema, JSON.stringify(outputSchema));
        args[args.indexOf("fixture-schema.json")] = schema;
        args.splice(
          args.length - 1,
          0,
          "-c",
          'model_provider="fixture"',
          "-c",
          'model_providers.fixture.name="Fixture"',
          "-c",
          `model_providers.fixture.base_url=${JSON.stringify(base + "/v1")}`,
          "-c",
          'model_providers.fixture.wire_api="responses"',
          "-c",
          "model_providers.fixture.requires_openai_auth=false",
        );
      }
      if (harness === "claude") {
        const guidance = resolve(root, "repository-instructions.md");
        if (turn === "resumed")
          writeFileSync(
            resolve(repo, "AGENTS.md"),
            `# Repository\n${markers[0]}\nUPDATED_GUIDANCE_7cf2\n`,
          );
        writeFileSync(guidance, repositoryInstructions(repo, cwd));
        args[args.indexOf("fixture-instructions.md")] = guidance;
      }
      requests = [];
      const output = await run(args, env);
      const events = output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return {};
          }
        });
      native ??=
        harness === "codex"
          ? events.find((e) => e.type === "thread.started")?.thread_id
          : events.find((e) => e.type === "system" && e.session_id)?.session_id;
      assert.ok(native, `${harness}: native conversation ID`);
      assert.equal(
        existsSync(forbiddenHook),
        false,
        "repository hooks stay disabled",
      );
      const task = `INSTRUCTION_PROBE_${turn}`;
      const context = requests
        .filter((r) => JSON.stringify(r).includes(task))
        .sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)[0];
      assert.ok(context, `${harness} ${turn}: model request captured`);
      const text = JSON.stringify(context);
      assert.deepEqual(
        harness === "codex"
          ? context.text?.format?.strict && context.text.format.schema
          : context.tools?.find((t) => t.name === "StructuredOutput")
              ?.input_schema,
        outputSchema,
        `${harness} ${turn}: the reply is held to the schema`,
      );
      if (harness === "claude" && turn === "resumed")
        assert.ok(
          text.includes("UPDATED_GUIDANCE_7cf2"),
          "resumed Claude uses current repository guidance",
        );
      for (const marker of markers)
        assert.equal(
          text.split(marker).length - 1,
          1,
          `${harness} ${turn}: ${marker} loaded once`,
        );
      assert.ok(
        text.indexOf(markers[0]) < text.indexOf(markers[1]),
        `${harness} ${turn}: root instructions before nested instructions`,
      );
      console.log(
        `${harness} ${turn}: root and nested AGENTS.md loaded once in order`,
      );
    }
  }
} finally {
  api.closeAllConnections();
  await new Promise((done) => api.close(done));
}
