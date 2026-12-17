// The web server configurations that docs/deployment.md gives, as they are
// there, in front of the real application; and certificates on demand, with
// the workbench's own Caddyfile too, from Pebble, Let's Encrypt's test server.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { command } from "../../server/execution.ts";

const agent = process.env.AGENT_IMAGE || "workspace-agent:local";
const repo = resolve(import.meta.dirname, "../..");
const app = "ai.example.com",
  previews = "preview.ai.example.com";
const docs = readFileSync(resolve(repo, "docs/deployment.md"), "utf8");
/** The one example of this language under "Behind your own web server". */
function example(language: string) {
  const [section] = docs
    .split("\n### Behind your own web server\n")[1]
    .split("\n### ");
  const found = [
    ...section.matchAll(new RegExp(`^\`\`\`${language}\n(.*?)^\`\`\``, "gms")),
  ];
  assert.equal(found.length, 1, language);
  return found[0][1];
}
const caddy = `caddy:${
  /^CADDY_VERSION=v(.*)$/m.exec(
    readFileSync(resolve(repo, "deploy/versions.env"), "utf8"),
  )![1]
}`;

async function docker(...args: string[]) {
  const result = await command("docker", args, { timeout: 300_000 });
  return { ...result, output: result.stdout + result.stderr };
}
async function must(...args: string[]) {
  const result = await docker(...args);
  assert.equal(result.code, 0, `docker ${args.join(" ")}\n${result.output}`);
  return result.stdout.trim();
}
async function until<T>(
  what: string,
  container: string,
  ready: () => Promise<T | undefined>,
) {
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(500)) {
    const value = await ready();
    if (value !== undefined) return value;
  }
  const { output } = await docker("logs", container);
  throw new Error(`Timed out: ${what}\n${output.slice(-3000)}`);
}

/** The application on a host of its own: whatever joins it shares its loopback, as programs on a server do. */
async function host(t: TestContext) {
  const files = mkdtempDisposableSync(resolve(tmpdir(), "workbench-proxies-"));
  const containers: string[] = [];
  t.after(async () => {
    await docker("rm", "--force", "--volumes", ...containers);
    files[Symbol.dispose]();
  });
  const start = async (...args: string[]) => {
    const id = await must("run", "--detach", ...args);
    containers.push(id);
    return id;
  };
  const env = {
    NODE_ENV: "production",
    APP_ORIGIN: `https://${app}`,
    PREVIEW_ORIGIN: `https://${previews}`,
    HOST: "127.0.0.1",
    PORT: "3000",
    TLS_ASK_PORT: "3002",
    DATA_DIR: "/tmp/data",
    WORKER_TOKEN: "fixture",
    GITHUB_CLIENT_ID: "fixture",
    GITHUB_CLIENT_SECRET: "fixture",
    GITHUB_ALLOWED_LOGIN: "octocat",
  };
  const id = await start(
    // Who may read the repository.
    "--user",
    `${process.getuid!()}:${process.getgid!()}`,
    "--mount",
    `type=bind,src=${repo},dst=/repo,readonly`,
    "--mount",
    `type=bind,src=${files.path},dst=/files,readonly`,
    "--workdir",
    "/repo",
    ...Object.entries(env).flatMap(([key, value]) => [
      "--env",
      `${key}=${value}`,
    ]),
    agent,
    "node",
    "--import",
    "tsx",
    "tests/containers/proxies-fixture.ts",
    "serve",
  );
  const seeded: { cookie: string; preview: string; others: string[] } =
    await until("the application", id, async () => {
      const { stdout } = await docker("logs", id);
      const line = stdout.split("\n").find((x) => x.startsWith('{"cookie"'));
      return line && JSON.parse(line);
    });
  const inside = (...args: string[]) =>
    docker("exec", "--env", "SSL_CERT_FILE=/files/ca.pem", id, ...args);
  const { instance } = JSON.parse(
    await until("its answer", id, async () => {
      const answer = await inside(
        "curl",
        "-fsS",
        "http://127.0.0.1:3000/api/front-door",
      );
      return answer.code ? undefined : answer.stdout;
    }),
  );
  return {
    ...seeded,
    id,
    files: files.path,
    inside,
    write: (name: string, text: string) =>
      writeFileSync(resolve(files.path, name), text),
    join: (...args: string[]) => start("--network", `container:${id}`, ...args),
    /** What the installer runs to judge the proxy. */
    check: () =>
      inside(
        "python3",
        "deploy/check-proxy.py",
        "--app",
        app,
        "--preview",
        previews,
        "--instance",
        instance,
        "--connect",
        "127.0.0.1",
      ),
    async visit(name = seeded.preview) {
      const visited = await inside(
        "node",
        "--import",
        "tsx",
        "tests/containers/proxies-fixture.ts",
        "visit",
        name,
        seeded.cookie,
      );
      assert.equal(visited.code, 0, visited.output);
      return JSON.parse(visited.stdout);
    },
  };
}
type Host = Awaited<ReturnType<typeof host>>;

/** Everything a visitor of a session's preview needs. */
async function previewWorks(h: Host) {
  const visit = await h.visit();
  const told = JSON.stringify(visit, null, 1);
  assert.deepEqual(
    [visit.page.status, visit.page.body],
    [200, `${h.preview} 0`],
    told,
  );
  assert.match(visit.page.headers["x-content-type-options"], /^nosniff/);
  assert.match(visit.page.headers["referrer-policy"], /^no-referrer/);
  assert.equal(visit.stranger.status, 403, told);
  assert.equal(visit.events.body, "data: first\n\n", told);
  assert.equal(visit.upload.body, `${h.preview} 5000000`, told);
  assert.equal(visit.socket, "echo hello", told);
}
/** Nothing that comes through the proxy, or to the server's address, is an answer to "which hostnames?". */
async function askStaysInside(h: Host) {
  const through = (path: string) =>
    h.inside(
      "curl",
      "-sS",
      "--connect-to",
      "::127.0.0.1:",
      "-w",
      " %{http_code}",
      `https://${app}${path}`,
    );
  const asked = await through(`/tls/ask?domain=${app}`);
  assert.equal(asked.code, 0, asked.output);
  assert.equal(
    asked.stdout,
    (await through(`/tls/ask?domain=other.example.com`)).stdout,
  );
  const address = await must(
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    h.id,
  );
  const from = (url: string) =>
    docker("run", "--rm", agent, "curl", "-skS", "--max-time", "5", url);
  assert.equal((await from(`http://${address}:3002/tls/ask`)).code, 7);
  assert.notEqual((await from(`https://${address}:443/`)).code, 7);
}
const all = `OK          https://${app}
OK          WebSocket to ${app}
OK          https://check.${previews}
OK          WebSocket to check.${previews}
`;

/** Pebble, which checks challenges on this host's own ports. */
async function pebble(h: Host) {
  await h.join(
    "ghcr.io/letsencrypt/pebble-challtestsrv:latest",
    ...["http01", "https01", "tlsalpn01", "doh"].map((x) => `-${x}=`),
    "-defaultIPv6=",
  );
  h.write(
    "pebble.json",
    JSON.stringify({
      pebble: {
        listenAddress: "0.0.0.0:14000",
        managementListenAddress: "0.0.0.0:15000",
        certificate: "/test/certs/localhost/cert.pem",
        privateKey: "/test/certs/localhost/key.pem",
        httpPort: 80,
        tlsPort: 443,
      },
    }),
  );
  const id = await h.join(
    "--env",
    "PEBBLE_VA_NOSLEEP=1",
    "--env",
    "PEBBLE_WFE_NONCEREJECT=0",
    "--volumes-from",
    `${h.id}:ro`,
    "ghcr.io/letsencrypt/pebble:latest",
    "-config",
    "/files/pebble.json",
    "-dnsserver",
    "127.0.0.1:8053",
  );
  // What signs its own address, and what signs the certificates it issues.
  await must(
    "cp",
    `${id}:/test/certs/pebble.minica.pem`,
    resolve(h.files, "pebble-ca.pem"),
  );
  h.write(
    "ca.pem",
    await until("Pebble", id, async () => {
      const root = await h.inside(
        "curl",
        "-fsSk",
        "https://localhost:15000/roots/0",
      );
      return root.code ? undefined : root.stdout;
    }),
  );
  return {
    id,
    issued: async () =>
      (await docker("logs", id)).output.match(/Issued certificate/g)?.length ??
      0,
  };
}

test("the documented nginx configuration brings the application, previews, event streams, uploads and WebSockets through", async (t) => {
  const h = await host(t);
  const made = await h.inside(
    "sh",
    "-c",
    `openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=test \
      -addext 'subjectAltName=DNS:${app},DNS:*.${previews}' -keyout /tmp/key.pem -out /tmp/cert.pem 2>/dev/null && cat /tmp/cert.pem /tmp/key.pem`,
  );
  assert.equal(made.code, 0, made.output);
  const [cert, key] = made.stdout.split(/(?=-----BEGIN PRIVATE KEY)/);
  h.write("ca.pem", cert);
  h.write("privkey.pem", key);
  h.write("nginx.conf", example("nginx"));
  const live = `/etc/letsencrypt/live/${app}`;
  const proxy = await h.join(
    "--volumes-from",
    `${h.id}:ro`,
    "nginx:1.29",
    "sh",
    "-c",
    `mkdir -p ${live} && cp /files/ca.pem ${live}/fullchain.pem && cp /files/privkey.pem ${live}/ && cp /files/nginx.conf /etc/nginx/conf.d/ai-workspace.conf && nginx -t && exec nginx -g 'daemon off;'`,
  );
  await until("nginx", proxy, async () =>
    (await h.check()).code === 3 ? undefined : true,
  );
  const checked = await h.check();
  assert.deepEqual(
    [checked.code, checked.stdout],
    [0, all],
    checked.output + (await docker("logs", proxy)).output,
  );
  await previewWorks(h);
  await askStaysInside(h);

  // What the check is for: the same without a line that matters.
  for (const [line, instead, words] of [
    [
      /proxy_set_header Host .*/,
      "",
      /received the Host header '127.0.0.1:3000'/,
    ],
    [/proxy_set_header Upgrade .*/, "", /does not pass on the upgrade/],
    [":3000", ":1", /the workbench behind it does not answer/],
  ] as const) {
    h.write("nginx.conf", example("nginx").replace(line, instead));
    await must(
      "exec",
      proxy,
      "cp",
      "/files/nginx.conf",
      "/etc/nginx/conf.d/ai-workspace.conf",
    );
    await must("restart", proxy);
    const failed = await until("nginx again", proxy, async () => {
      const result = await h.check();
      return result.code === 3 ? undefined : result;
    });
    assert.equal(failed.code, 1, failed.output);
    assert.match(failed.stdout, words);
  }
});

test("the documented Traefik configuration does, with certificates from a DNS challenge", async (t) => {
  const h = await host(t);
  await pebble(h);
  await h.join(
    "--volumes-from",
    `${h.id}:ro`,
    "--user",
    `${process.getuid!()}:${process.getgid!()}`,
    "--workdir",
    "/repo",
    agent,
    "node",
    "--import",
    "tsx",
    "tests/containers/proxies-fixture.ts",
    "dns",
  );
  h.write("workbench.yml", example("yaml"));
  const resolver = "--certificatesresolvers.letsencrypt.acme";
  const proxy = await h.join(
    "--volumes-from",
    `${h.id}:ro`,
    "--env",
    "HTTPREQ_ENDPOINT=http://127.0.0.1:8056",
    "--env",
    "LEGO_CA_CERTIFICATES=/files/pebble-ca.pem",
    "traefik:v3",
    "--entrypoints.websecure.address=:443",
    "--providers.file.filename=/files/workbench.yml",
    `${resolver}.storage=/tmp/acme.json`,
    `${resolver}.email=test@example.com`,
    `${resolver}.caserver=https://localhost:14000/dir`,
    `${resolver}.dnschallenge.provider=httpreq`,
    `${resolver}.dnschallenge.resolvers=127.0.0.1:8053`,
    `${resolver}.dnschallenge.propagation.disablechecks=true`,
  );
  const checked = await until("Traefik's certificates", proxy, async () => {
    const result = await h.check();
    return result.code ? undefined : result;
  });
  assert.equal(checked.stdout, all);
  await previewWorks(h);
  await askStaysInside(h);
});

for (const [what, file] of [
  ["the documented Caddyfile", example("caddyfile")],
  [
    "the workbench's own Caddyfile for --tls on-demand",
    readFileSync(resolve(repo, "deploy/Caddyfile.on-demand"), "utf8"),
  ],
])
  test(`${what} obtains a certificate for each preview that a session has, and for nothing else`, async (t) => {
    const h = await host(t);
    const { issued } = await pebble(h);
    // Only where certificates come from is the test's.
    assert.equal(file.match(/^\{$/gm)?.length, 1);
    h.write(
      "Caddyfile",
      file.replace(
        /^\{$/m,
        "{\nacme_ca https://localhost:14000/dir\nacme_ca_root /files/pebble-ca.pem",
      ),
    );
    const proxy = await h.join(
      "--volumes-from",
      `${h.id}:ro`,
      "--env",
      `APP_HOST=${app}`,
      "--env",
      `PREVIEW_HOST=${previews}`,
      caddy,
      "caddy",
      "run",
      "--config",
      "/files/Caddyfile",
    );
    try {
      // The name it tries is no session's, so it has no certificate, and says so.
      const checked = await until(
        "the application's certificate",
        proxy,
        async () => {
          const result = await h.check();
          return result.code === 4 ? result : undefined;
        },
      );
      assert.match(
        checked.stdout,
        new RegExp(
          `^OK .*https://${app}\nOK .*WebSocket to ${app}\nOK .*https://check.${previews}, over .*\nOK .*WebSocket to check.${previews}, over .*\nNOT TESTED  the certificate for names below ${previews}: `,
        ),
      );
      assert.equal(await issued(), 1);
      await previewWorks(h);
      assert.equal(await issued(), 2);
      for (const name of h.others) {
        const visit = await h.visit(name);
        assert.equal(visit.page.status, undefined, name);
        assert.match(visit.page.body, /SSL|TLS/i);
      }
      assert.equal(await issued(), 2);
      await previewWorks(h);
      await askStaysInside(h);
    } catch (error) {
      throw new Error((await docker("logs", proxy)).output.slice(-4000), {
        cause: error,
      });
    }
  });
