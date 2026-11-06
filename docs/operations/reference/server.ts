// A reference implementation of the operations contract, in plain Node with no
// dependencies. Adapt the shape, don't copy the placeholder checks.
// Run: OPS_PUBLIC_KEYS=<key>[,<key>] PORT=8080 node server.ts
import { createPublicKey, verify } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.PORT || 8080);
const base = process.env.OPS_BASE_URL || `http://127.0.0.1:${port}/ops`;
const path = new URL(base).pathname;
const keys = (process.env.OPS_PUBLIC_KEYS || "")
  .split(",")
  .filter(Boolean)
  .map((x) =>
    createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x },
      format: "jwk",
    }),
  );
const startedAt = new Date().toISOString();

type Refusal = { code: "unauthorized" | "clock_skew"; message: string };
function refusal(header: string | undefined): Refusal | undefined {
  const unauthorized: Refusal = {
    code: "unauthorized",
    message: "A valid signed token is required.",
  };
  const parts = /^Bearer (.+)$/.exec(header || "")?.[1].split(".");
  if (parts?.length !== 3) return unauthorized;
  try {
    const head = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    // Only this algorithm, whatever the token asks for.
    if (head.alg !== "EdDSA") return unauthorized;
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2], "base64url");
    if (!keys.some((key) => verify(null, signed, key, signature)))
      return unauthorized;
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (claims.aud !== base) return unauthorized;
    const now = Date.now() / 1000;
    if (!(claims.exp > now) || !(claims.iat <= now + 60))
      return {
        code: "clock_skew",
        message: "The token's time window doesn't include this server's clock.",
      };
  } catch {
    return unauthorized;
  }
}

createServer((req, res) => {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url || "/", base);
  const refused = refusal(req.headers.authorization);
  if (refused)
    return json(401, {
      error: refused,
      ...(refused.code === "clock_skew" && {
        serverTime: new Date().toISOString(),
      }),
    });
  if (req.method !== "GET")
    return json(405, {
      error: { code: "method", message: "These endpoints only read." },
    });
  if (url.pathname === path)
    return json(200, {
      format: "workbench-ops/1",
      app: "reference",
      build: "dev",
      capabilities: ["health"],
    });
  if (url.pathname === `${path}/health`) {
    const time = new Date().toISOString();
    return json(200, {
      status: "pass",
      version: "dev",
      startedAt,
      checks: {
        // Replace with what would tell you this app is in trouble.
        memory: [
          {
            status: "pass",
            observedValue: Math.round(process.memoryUsage().rss / 1e6),
            observedUnit: "MB",
            time,
          },
        ],
      },
    });
  }
  json(404, { error: { code: "not_found", message: "Unknown path." } });
}).listen(port, process.env.HOST || "127.0.0.1", () =>
  console.log(`listening on ${base}`),
);
