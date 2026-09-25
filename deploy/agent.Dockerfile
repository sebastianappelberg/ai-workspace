FROM golang:1.25.14-bookworm AS go-toolchain
FROM node:24-bookworm-slim
# The worker rebuilds this image with the newest releases; see server/harnesses.ts.
ARG CODEX_VERSION=latest
ARG CLAUDE_VERSION=latest
# A digest of this file, so the worker rebuilds when the image definition changes.
ARG AGENT_REVISION=unknown
LABEL workspace.codex-version=${CODEX_VERSION} workspace.claude-version=${CLAUDE_VERSION} workspace.agent-revision=${AGENT_REVISION}
COPY --from=go-toolchain /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:${PATH}
# Agents run unprivileged and cannot add system packages. Browser tests need
# headless Chromium's libraries; agents download the browser build matching
# each repository's Playwright version into their home directory.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client python3 curl \
    && npx -y playwright@latest install-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm \
    && npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && mkdir -p /workspace /home/node/.codex /home/node/.claude \
    && chown -R node:node /workspace /home/node
USER node
ENV HOME=/home/node
WORKDIR /workspace
