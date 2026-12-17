# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/sebastianappelberg/ai-workspace/security/advisories/new). Do not open public issues for security problems.

## Supported Versions

Only the latest tagged release (0.x) is supported with security updates. Earlier releases and untagged commits are not patched separately.

## Scope

### In scope

- Exposure of credentials held by the workbench, including the GitHub connection or delivery token, Cloudflare API token, model-subscription logins (Claude, Codex, and Antigravity), owner session cookies, and passkeys.
- Escapes from session or authority boundaries, including session containers, preview hostnames and cookie isolation, agent capability tokens, read-only turn enforcement, and sub-session limits.
- Privilege or boundary issues in the Docker access owned by the worker and the host installation and update scripts.

### Out of scope

- Vulnerabilities in third-party CLIs, tools, or services themselves (Claude Code, Codex, Antigravity, Docker, Caddy, GitHub, or Cloudflare).
