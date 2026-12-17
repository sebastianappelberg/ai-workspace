// Starts the operations runner (runner/core.ts).
import { startRunner } from "./core.ts";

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
  // Stand-ins for services' APIs, honoured only beside allow-private:
  // RUNNER_API_<ID>, an integration id in capitals, dashes as underscores.
  apiBases: Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) => {
      const id = /^RUNNER_API_([A-Z0-9_]+)$/.exec(name)?.[1];
      return id && value ? [[id.toLowerCase().replace(/_/g, "-"), value]] : [];
    }),
  ),
});
const stop = () => void runner.stop().then(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
// The local launcher stops children over IPC; the channel must not keep it alive.
process.channel?.unref();
process.on("message", (message) => {
  if (message === "stop") stop();
});
// It never outlives the launcher that started it.
process.on("disconnect", stop);
if (process.send && !process.connected) stop();
// The local launcher waits for this before an update counts as installed.
if (process.connected)
  process.send!({ type: "service-started" }, undefined, {}, () => {});
