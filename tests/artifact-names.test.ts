// Artifact titles and stream keys built from a project's test command stay
// within the artifact schema, so long commands never fail a turn.
import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import {
  artifactName,
  artifactStream,
  rejectedEvidence,
} from "../server/artifact-names.ts";
import { appCalls } from "../server/protocol.ts";
import { DomainError } from "../contract/errors.ts";
import { turn } from "./turn-fixture.ts";
import { defaultDefinition } from "../shared/types.ts";

const multiLine = [
  "# Build and test the disk tools; keep this in sync with CI.",
  "",
  "set -e",
  ...Array.from(
    { length: 12 },
    (_, i) => `npm run -s check:${i} -- --reporter=dot --bail`,
  ),
].join("\n");
const huge = `npm test -- ${"--grep=something-long ".repeat(80)}`.trim();

test("a name that fits is kept exactly, so existing artifacts are not renamed", () => {
  assert.equal(artifactName("npm run verify"), "npm run verify");
  assert.equal(artifactName("x".repeat(200)), "x".repeat(200));
  const short = "# lint\nnpm run lint\nnpm test";
  assert.equal(artifactName(short), short);
  // Setup is kept too while the command fits.
  assert.equal(artifactName("set -e; go test ./..."), "set -e; go test ./...");
});

const pad = (lines: string[]) =>
  [
    ...lines,
    ...Array.from({ length: 10 }, () => "echo " + "z".repeat(20)),
  ].join("\n");

test("a long script is named by its first command after shell setup", () => {
  assert.equal(
    artifactName(
      pad([
        "# CI parity",
        "set -euo pipefail",
        "shopt -s globstar",
        "cd server",
        "export GOFLAGS=-mod=mod",
        "CGO_ENABLED=0",
        "NAME=\"disk tools\" OTHER='x y'",
        "source ./env.sh",
        ". ./more.sh",
        "go test ./...",
      ]),
    ),
    "go test ./... …",
  );
  // A variable set for one command is part of that command.
  assert.equal(
    artifactName(pad(["set -e", "CGO_ENABLED=0 go test ./..."])),
    "CGO_ENABLED=0 go test ./... …",
  );
  // Words that only begin like setup are commands.
  assert.equal(
    artifactName(pad(["settings-check --all"])),
    "settings-check --all …",
  );
});

test("assignments whose values join quoted and unquoted parts, and trailing comments, are setup", () => {
  assert.equal(
    artifactName(
      pad([
        'PATH="/opt/tool/bin":$PATH',
        "CI=true # run like CI",
        "GOFLAGS='-mod=mod'\"$EXTRA\" X=1",
        "go test ./... # all packages",
      ]),
    ),
    "go test ./... …",
  );
  // An assignment scoped to its command stays part of the title.
  assert.equal(
    artifactName(pad(["CI=true # comment", "CI=true npm test"])),
    "CI=true npm test …",
  );
  // A `#` inside a word or quotes is not a comment.
  assert.equal(
    artifactName(pad(["A=b#c", 'echo "#not" x#y # gone'])),
    'echo "#not" x#y …',
  );
});

test("a command-scoped assignment with a long value is classified promptly", () => {
  // The match is synchronous, so a child process bounds how long it may take.
  const script = [
    "# Browser journeys",
    "PLAYWRIGHT_BROWSERS_PATH=/var/cache/workbench/ms-playwright npm run test:browser",
    ...Array.from({ length: 10 }, () => "echo " + "z".repeat(20)),
  ].join("\n");
  const r = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `const { artifactName } = await import(${JSON.stringify(
        new URL("../server/artifact-names.ts", import.meta.url).href,
      )}); process.stdout.write(artifactName(${JSON.stringify(script)}));`,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(r.signal, null, "the title helper did not finish in time");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    r.stdout,
    "PLAYWRIGHT_BROWSERS_PATH=/var/cache/workbench/ms-playwright npm run test:browser …",
  );
});

test("a prefixed name bounds the whole title, and keeps it when it fits", () => {
  const prefix = "Environment validation: ";
  const indented = "     " + "t".repeat(176);
  const name = artifactName(indented, { prefix });
  assert.ok(name.trim().length <= 200, `${name.length}`);
  assert.equal(name, `${prefix}${"t".repeat(176)}`);
  assert.equal(artifactName("npm test", { prefix }), `${prefix}npm test`);
  assert.equal(
    artifactName(pad(["set -e", "go test ./..."]), { prefix }),
    `${prefix}go test ./... …`,
  );
});

test("a one-line script is named by its first segment after setup", () => {
  const oneLine = (rest: string) => `${rest}; ${"echo z; ".repeat(40)}`;
  assert.equal(
    artifactName(oneLine("set -e; cd app && go vet ./... && go test ./...")),
    "go vet ./... …",
  );
  assert.equal(
    artifactName(oneLine("set -e; for os in linux darwin; do echo $os; done")),
    "for os in linux darwin …",
  );
  // Separators inside quotes do not split a command.
  assert.equal(
    artifactName(oneLine(`set -e; sh -c "make lint; make test"`)),
    'sh -c "make lint; make test" …',
  );
});

test("a script of only setup and comments falls back to its first line", () => {
  const setup = [
    "# only setup",
    "set -e; cd a",
    ...Array.from({ length: 20 }, (_, i) => `export V${i}=${"v".repeat(10)}`),
  ].join("\n");
  assert.ok(setup.length > 200);
  assert.equal(artifactName(setup), "set -e; cd a …");
});

test("a long command is named by its first meaningful line", () => {
  assert.ok(multiLine.length > 200);
  assert.equal(
    artifactName(multiLine),
    "npm run -s check:0 -- --reporter=dot --bail …",
  );
  const one = "  npm   test   " + "a ".repeat(300);
  const name = artifactName(one);
  assert.ok(name.length <= 200 && name.length > 190);
  assert.ok(name.startsWith("npm test a a"));
  assert.ok(name.endsWith("…"));
  // Only comments: the first comment, rather than nothing.
  assert.equal(
    artifactName(`# ${"c".repeat(250)}\n# second`, { max: 50 }),
    `# ${"c".repeat(47)}…`,
  );
  assert.equal(
    artifactName("   ", { fallback: "Test command" }),
    "Test command",
  );
});

test("a stream key that fits is kept; a longer one is a stable hash", () => {
  assert.equal(artifactStream("test:", "npm test"), "test:npm test");
  const fits = "y".repeat(995);
  assert.equal(artifactStream("test:", fits), `test:${fits}`);
  const long = artifactStream("test:", huge);
  assert.ok(huge.length > 1000);
  assert.match(long, /^test:sha256:[0-9a-f]{64}$/);
  assert.equal(artifactStream("test:", huge), long);
  assert.notEqual(artifactStream("test:", huge + " "), long);
});

test("a refused evidence write names the artifact and keeps its status", () => {
  const error = rejectedEvidence(
    new DomainError("systemArtifact.name: Too big", 400),
    { kind: "test", name: "npm\n  test" },
  ) as DomainError;
  assert.ok(error instanceof DomainError);
  assert.equal(error.status, 400);
  assert.equal(
    error.message,
    'Recording the test artifact "npm test" failed: systemArtifact.name: Too big',
  );
  const other = new Error("x");
  assert.equal(rejectedEvidence(other), other);
});

for (const [label, command] of [
  ["over 200 characters with a leading comment", multiLine],
  ["over 1000 characters", huge],
] as const)
  test(
    `a turn whose test command is ${label} records valid test evidence and succeeds`,
    { skip: process.platform === "win32", timeout: 60_000 },
    async () => {
      const r = await turn(1, [], true, { test: command });
      assert.equal(
        r.completed.status,
        "succeeded",
        JSON.stringify(r.completed),
      );
      assert.equal(r.tests.length, 2);
      for (const a of r.tests) {
        // What the application's evidence call accepts.
        const parsed = appCalls.evidence.input.safeParse({
          leaseToken: "fixture-lease",
          systemArtifact: a,
        });
        assert.ok(parsed.success, parsed.error?.message);
        assert.equal(a.stream, artifactStream("test:", command));
        assert.equal(a.name, artifactName(command));
        assert.ok(a.name.trim().length <= 200);
      }
      // One stream across validations, so the evidence keeps one history.
      assert.equal(new Set(r.tests.map((a) => a.stream)).size, 1);
    },
  );

test(
  "the environment tool's validation evidence stays within the schema for an indented long test command",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const definition = {
      ...defaultDefinition(),
      setup: "",
      start: "",
      // Fits 176 characters once trimmed, but not with the title's prefix.
      test: "     " + "go test ./... ".repeat(13).slice(0, 176),
      testOnTurn: true,
      ports: [],
    };
    const r = await turn(Infinity, [{ operation: "environment", definition }]);
    const validation = r.tests.filter((a) =>
      a.name.startsWith("Environment validation: "),
    );
    assert.equal(validation.length, 1);
    const parsed = appCalls.evidence.input.safeParse({
      leaseToken: "fixture-lease",
      systemArtifact: validation[0],
    });
    assert.ok(parsed.success, parsed.error?.message);
  },
);
