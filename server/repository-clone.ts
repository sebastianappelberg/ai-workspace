// Runs in a trusted, isolated system container before any repository code is executed.
// Credentials are removed before the checkout is populated. The model never gets them.
// Git runs shell credential helpers through its installed shell, so no temporary
// executable is needed on /tmp (which remains noexec). The secret stays in env.
const credentialHelper = `!f() { if [ "$1" = get ]; then printf "username=x-access-token\\npassword=%s\\n" "$DELIVERY_TOKEN"; fi; }; f`;
// Host-side git takes the helper directly, since the host may have no sh on PATH
// (Git for Windows exposes only git.exe but runs helpers through its bundled shell).
export const gitCredentialArgs = [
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
export const gitCredentialSetup = `
git_with_credentials() {
  git -c credential.helper= -c 'credential.helper=${credentialHelper}' "$@"
}
export GIT_TERMINAL_PROMPT=0
`;
export const gitCredentialCleanup = `unset DELIVERY_TOKEN\nunset -f git_with_credentials`;
export const repositoryCloneScript = `
${gitCredentialSetup}
git_with_credentials -c http.followRedirects=false clone --bare "$CLONE_REMOTE" /tmp/source.git
${gitCredentialCleanup}
unset CLONE_REMOTE
git -c core.hooksPath=/dev/null clone --no-local /tmp/source.git /repo
git -C /repo -c core.hooksPath=/dev/null remote set-url origin "$SOURCE_REMOTE"
git -C /repo symbolic-ref refs/remotes/origin/HEAD > /dev/null
`;

export function repositoryCloneEnvironment(remote: string, token?: string) {
  return [
    "-e",
    `CLONE_REMOTE=${remote.replace("https://github.com/", "https://x-access-token@github.com/")}`,
    "-e",
    `SOURCE_REMOTE=${remote}`,
    "-e",
    `DELIVERY_TOKEN=${token || ""}`,
  ];
}

export function repositoryCloneError(error: unknown, token?: string) {
  let detail = error instanceof Error ? error.message : String(error);
  if (token) detail = detail.split(token).join("[redacted]");
  detail = detail
    .replace(/https:\/\/[^\s/@]+@/g, "https://[redacted]@")
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/g,
      "[redacted]",
    )
    .slice(-2500);
  let explanation =
    "Repository preparation failed before the agent started. Check the diagnostic below, then retry setup.";
  if (
    /cannot exec.*askpass|askpass.*(?:permission denied|not found)/i.test(
      detail,
    )
  )
    explanation =
      "The workspace credential helper could not run. This is an execution setup error, not a GitHub account permission error.";
  else if (
    /docker daemon|Cannot connect|image.*not found|pull access denied/i.test(
      detail,
    )
  )
    explanation =
      "The execution container could not start. Check Docker and the agent image, then retry setup.";
  else if (
    /authentication failed|repository not found|could not read (?:Username|Password)|access denied|403|401/i.test(
      detail,
    )
  )
    explanation = token
      ? "GitHub denied repository access. Check the connected account's repository and organization permissions, then retry setup."
      : "GitHub access is required for this repository. Connect GitHub in the workspace, then retry setup.";
  else if (
    /not a symbolic ref|remote HEAD refers to nonexistent ref/i.test(detail)
  )
    explanation =
      "The repository needs an initial commit and a default branch. Add them on GitHub, then retry setup.";
  return `${explanation}\n\n${detail}`;
}
