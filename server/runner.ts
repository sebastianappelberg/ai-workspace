// Starts the operations runner (server/runner-core.ts).
import { startRunner } from "./runner-core.ts";

const token = process.env.RUNNER_TOKEN;
const directory = process.env.RUNNER_DIR;
if (!token || !directory) {
  console.error("The operations runner needs RUNNER_TOKEN and RUNNER_DIR.");
  process.exit(1);
}
const runner = startRunner({
  url: process.env.WORKSPACE_URL || "http://127.0.0.1:3000",
  token,
  directory,
  version: process.env.RUNNER_VERSION,
  // From the runner's own configuration, never from the application.
  origin: process.env.RUNNER_APP_ORIGIN || undefined,
  // Only for tests and local development, never on a hosted installation.
  allowPrivate: process.env.RUNNER_ALLOW_PRIVATE_ADDRESSES === "true",
  // A stand-in for Cloudflare's API, honoured only beside allow-private.
  ...(process.env.RUNNER_CLOUDFLARE_API && {
    apiBases: { cloudflare: process.env.RUNNER_CLOUDFLARE_API },
  }),
});
const stop = () => void runner.stop().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// The local launcher stops children over IPC; the channel must not keep it alive.
process.channel?.unref();
process.on("message", (message) => {
  if (message === "stop") stop();
});
