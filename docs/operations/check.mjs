#!/usr/bin/env node
// Conformance checker for the operations contract. No dependencies: it runs
// wherever Node does, whatever language the app is written in. The workbench
// runs this same code against production.
import {
  createHash,
  createPrivateKey,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as signBytes,
} from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const contractFormat = "workbench-ops/1";
export const healthStatuses = ["pass", "warn", "fail"];
export const checkName = /^[\w.:-]{1,64}$/;
const tokenLifetime = 60;
const b64 = (value) => Buffer.from(value).toString("base64url");

/** A public key's id: stable, short and not secret. */
export const keyId = (publicKey) =>
  createHash("sha256").update(publicKey).digest("base64url").slice(0, 16);
export function generateKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { x: jwk.x, d: jwk.d, kid: keyId(jwk.x) };
}
const privateKeyObject = ({ x, d }) =>
  createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", x, d },
    format: "jwk",
  });
/** Signs one token. `claims` and `header` override the defaults, for tests. */
export function signToken(
  key,
  audience,
  { claims = {}, header = {}, at } = {},
) {
  const issued = Math.floor((at ?? Date.now()) / 1000);
  const body = `${b64(
    JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: key.kid, ...header }),
  )}.${b64(
    JSON.stringify({
      iss: "workbench",
      aud: audience,
      iat: issued,
      exp: issued + tokenLifetime,
      jti: randomUUID(),
      ...claims,
    }),
  )}`;
  return `${body}.${signBytes(null, Buffer.from(body), privateKeyObject(key)).toString("base64url")}`;
}
const tamper = (token) => {
  const [header, payload, signature] = token.split(".");
  const bytes = Buffer.from(signature, "base64url");
  bytes[0] ^= 1;
  return `${header}.${payload}.${bytes.toString("base64url")}`;
};
/** Tokens a conforming app must refuse, and why. */
function badTokens(key, audience) {
  const other = generateKey();
  const stale = Date.now() - 600_000;
  const unsigned = `${b64(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64(
    JSON.stringify({
      iss: "workbench",
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + tokenLifetime,
    }),
  )}.`;
  const hmacBody = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT", kid: key.kid }))}.${b64(
    JSON.stringify({
      iss: "workbench",
      aud: audience,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + tokenLifetime,
    }),
  )}`;
  return [
    { what: "no token at all", token: undefined },
    { what: "an unsigned token (alg none)", token: unsigned },
    {
      what: "an HS256 token signed with the public key",
      token: `${hmacBody}.${createHmac("sha256", key.x).update(hmacBody).digest("base64url")}`,
    },
    {
      what: "a token signed by a different key",
      token: signToken({ ...other, kid: key.kid }, audience),
    },
    {
      what: "a token with a damaged signature",
      token: tamper(signToken(key, audience)),
    },
    {
      what: "a token for a different audience",
      token: signToken(key, `${audience}/other`),
    },
    {
      what: "an expired token",
      token: signToken(key, audience, { at: stale }),
      code: "clock_skew",
    },
    {
      what: "a token issued in the future",
      token: signToken(key, audience, { at: Date.now() + 600_000 }),
      code: "clock_skew",
    },
  ];
}
const readJson = async (response) => {
  try {
    return JSON.parse(await response.text());
  } catch {
    return undefined;
  }
};
/** Why a health document breaks the contract, or an empty list. */
export function healthProblems(body) {
  const problems = [];
  if (!body || typeof body !== "object" || Array.isArray(body))
    return ["GET /health must answer a JSON object."];
  if (!healthStatuses.includes(body.status))
    problems.push('Health "status" must be "pass", "warn" or "fail".');
  if (body.checks === undefined) return problems;
  if (
    typeof body.checks !== "object" ||
    Array.isArray(body.checks) ||
    !body.checks
  )
    return [...problems, 'Health "checks" must be an object of named lists.'];
  const names = Object.keys(body.checks);
  if (names.length > 50) problems.push("Health reports more than 50 checks.");
  for (const name of names) {
    if (!checkName.test(name))
      problems.push(
        `Health check name "${name.slice(0, 80)}" has characters the contract doesn't allow.`,
      );
    const list = body.checks[name];
    if (!Array.isArray(list) || !list.length) {
      problems.push(
        `Health check "${name.slice(0, 80)}" must be a non-empty list.`,
      );
      continue;
    }
    if (!healthStatuses.includes(list[0]?.status))
      problems.push(
        `Health check "${name.slice(0, 80)}" needs a "status" of "pass", "warn" or "fail".`,
      );
  }
  return problems;
}
/** What a health document says, in the shape the workbench records. */
export function healthChecks(body) {
  return Object.entries(body.checks ?? {})
    .slice(0, 50)
    .filter(([name, list]) => checkName.test(name) && Array.isArray(list))
    .map(([id, list]) => {
      const item = list[0] ?? {};
      return {
        id,
        status: item.status,
        ...(["number", "string"].includes(typeof item.observedValue) && {
          value:
            typeof item.observedValue === "string"
              ? item.observedValue.slice(0, 200)
              : item.observedValue,
        }),
        ...(typeof item.observedUnit === "string" && {
          unit: item.observedUnit.slice(0, 40),
        }),
        ...(typeof item.output === "string" && {
          output: item.output.slice(0, 2000),
        }),
      };
    })
    .filter((check) => healthStatuses.includes(check.status));
}
/**
 * Runs every check against a base URL. `fetcher` is how requests leave, so the
 * workbench can send them through its egress guard. Returns the contract as
 * far as it could be read, and each problem in a sentence.
 */
export async function checkContract({ base, key, fetcher = fetch }) {
  const problems = [];
  const url = base.replace(/\/+$/, "");
  const request = (path, token) =>
    fetcher(`${url}${path}`, {
      headers: {
        Accept: "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
    });
  let discovery;
  try {
    discovery = await request("", signToken(key, base));
  } catch (error) {
    return {
      reachable: false,
      outcome: "unreachable",
      problems: [`The app could not be reached: ${error?.message ?? error}`],
    };
  }
  const body = await readJson(discovery);
  if (discovery.status === 401 || discovery.status === 403) {
    const code = body?.error?.code;
    return {
      reachable: true,
      outcome: code === "clock_skew" ? "clock_skew" : "unauthorized",
      problems: [
        code === "clock_skew"
          ? "The app refused a fresh token as outside its time window, so its clock looks wrong."
          : `The app refused a valid token (HTTP ${discovery.status}), so it doesn't trust this key.`,
      ],
    };
  }
  if (discovery.status !== 200)
    return {
      reachable: discovery.status !== 404,
      outcome: "unreachable",
      problems: [
        `GET ${url} answered HTTP ${discovery.status}, not the contract.`,
      ],
    };
  const contract = {};
  if (!body || typeof body !== "object") {
    problems.push(`GET ${url} must answer a JSON object.`);
  } else {
    if (body.format !== contractFormat)
      problems.push(
        `Discovery "format" must be "${contractFormat}", not ${JSON.stringify(body.format)?.slice(0, 80)}.`,
      );
    else contract.format = body.format;
    if (typeof body.app !== "string" || !body.app)
      problems.push('Discovery needs an "app" name.');
    else contract.app = body.app.slice(0, 200);
    if (typeof body.build === "string")
      contract.build = body.build.slice(0, 200);
    if (
      !Array.isArray(body.capabilities) ||
      !body.capabilities.includes("health")
    )
      problems.push(
        'Discovery "capabilities" must be a list including "health".',
      );
    else
      contract.capabilities = body.capabilities
        .filter((c) => typeof c === "string")
        .slice(0, 20)
        .map((c) => c.slice(0, 50));
  }
  // A token the app should refuse, on both endpoints it could leak from.
  for (const { what, token, code } of badTokens(key, base)) {
    for (const path of ["", "/health"]) {
      let response;
      try {
        response = await request(path, token);
      } catch (error) {
        // Not refused isn't the same as refused: this check didn't happen.
        problems.push(
          `GET ${url}${path} could not be checked with ${what}: ${error?.message ?? error}`,
        );
        continue;
      }
      const refused = await readJson(response);
      if (response.status !== 401) {
        problems.push(
          `GET ${url}${path} answered HTTP ${response.status} to ${what}. It must refuse it with 401.`,
        );
        continue;
      }
      if (typeof refused?.error?.code !== "string")
        problems.push(
          `The refusal of ${what} needs the error format {"error":{"code","message"}}.`,
        );
      else if (code && refused.error.code !== code)
        problems.push(
          `The refusal of ${what} should use the code "${code}", not "${String(refused.error.code).slice(0, 40)}".`,
        );
      else if (!code && refused.error.code === "clock_skew")
        problems.push(
          `The app answered clock_skew to ${what}. Only a valid signature may get that answer.`,
        );
      if (problems.length >= 50) break;
    }
  }
  let health;
  try {
    health = await request("/health", signToken(key, base));
  } catch (error) {
    problems.push(
      `GET ${url}/health could not be reached: ${error?.message ?? error}`,
    );
  }
  if (health) {
    if (health.status !== 200)
      problems.push(
        `GET ${url}/health answered HTTP ${health.status} to a valid token.`,
      );
    else problems.push(...healthProblems(await readJson(health)));
  }
  return {
    reachable: true,
    outcome: "ok",
    contract,
    problems: problems.slice(0, 50),
  };
}

const main = async (args) => {
  if (args[0] === "keygen" && args[1]) {
    const key = generateKey();
    writeFileSync(args[1], JSON.stringify(key), { mode: 0o600 });
    console.log(
      `Public key to trust in development: ${key.x}\nKey id: ${key.kid}`,
    );
    return 0;
  }
  const at = args.indexOf("--key");
  if (!args[0] || at < 0 || !args[at + 1]) {
    console.error(
      "Usage:\n  node check.mjs keygen dev-key.json\n  node check.mjs <base URL> --key dev-key.json",
    );
    return 2;
  }
  const key = JSON.parse(readFileSync(args[at + 1], "utf8"));
  createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: key.x },
    format: "jwk",
  });
  const result = await checkContract({ base: args[0], key });
  for (const problem of result.problems) console.log(`PROBLEM: ${problem}`);
  if (result.problems.length) return 1;
  console.log(`OK: ${result.contract.app} conforms to ${contractFormat}.`);
  return 0;
};
// Run directly, including from a copy with another name or no extension.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  process.exitCode = await main(process.argv.slice(2));
