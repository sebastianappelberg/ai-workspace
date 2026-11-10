import { redact } from "./domain-error.ts";
import type { command } from "./execution.ts";

// The delivery token reaches Git only through this helper. The model never gets it.
// Git runs shell credential helpers through its installed shell, so the helper
// never writes an executable and works on a noexec /tmp. The secret stays in env.
export const credentialHelper = `!f() { if [ "$1" = get ]; then printf "username=x-access-token\\npassword=%s\\n" "$DELIVERY_TOKEN"; fi; }; f`;
// Host-side git takes the helper directly, since the host may have no sh on PATH
// (Git for Windows exposes only git.exe but runs helpers through its bundled shell).
const gitCredentialArgs = [
  "-c",
  "credential.helper=",
  "-c",
  `credential.helper=${credentialHelper}`,
];
// Host-side git ignores system and global config and never prompts. The token is
// only read by the credential helper above.
export const hostGitEnvironment = (home: string, token?: string) => ({
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  ...(token === undefined ? {} : { DELIVERY_TOKEN: token }),
});
// Remote Git on the host with the delivery token: no hooks, no redirects, no
// prompts. Callers decide what a failure means; remoteGitError explains it.
export const remoteGit = (
  run: typeof command,
  home: string,
  token: string | undefined,
  args: string[],
) =>
  run(
    "git",
    [
      ...gitCredentialArgs,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "http.followRedirects=false",
      ...args,
    ],
    { env: hostGitEnvironment(home, token) },
  );
export const workflowScopeHint =
  "GitHub refused to push a change to a workflow file because the connected GitHub access lacks the workflow permission. Reconnect GitHub in Settings (Disconnect GitHub, then Connect GitHub) and retry.";
export const remoteGitError = (
  result: { stdout: string; stderr: string },
  token?: string,
) => {
  const text = redact(
    (result.stderr || result.stdout).split(token || "\0").join("[redacted]"),
  );
  // GitHub's wording for an OAuth token without the `workflow` scope.
  return /without [`'"]?workflow[`'"]? scope/.test(text)
    ? `${workflowScopeHint}\n\n${text}`
    : text;
};
