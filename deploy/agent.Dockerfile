FROM node:24-bookworm-slim
# The worker rebuilds this image with the newest releases; see server/harnesses.ts.
ARG CODEX_VERSION=latest
ARG CLAUDE_VERSION=latest
# A digest of this file, so the worker rebuilds when the image definition changes.
ARG AGENT_REVISION=unknown
LABEL workspace.codex-version=${CODEX_VERSION} workspace.claude-version=${CLAUDE_VERSION} workspace.agent-revision=${AGENT_REVISION}
# Agents run unprivileged and cannot add system packages. Browser tests need
# headless Chromium's libraries; agents download the browser build matching
# each repository's Playwright version into their home directory. Language
# toolchains are not part of the image: a project's setup installs them into
# its shared toolchains cache, whose bin directory the worker puts on PATH.
# Every session engine holds a copy of this image, so caches are removed in
# the layer that creates them.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client python3 curl \
    && npx -y playwright@latest install-deps chromium \
    && npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/* \
    && mkdir -p /workspace /home/node/.codex /home/node/.claude \
    && chown -R node:node /workspace /home/node
USER node
ENV HOME=/home/node
WORKDIR /workspace
