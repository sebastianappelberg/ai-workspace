FROM node:24-bookworm-slim
# The worker rebuilds this image with the newest releases; see server/harnesses.ts.
ARG CODEX_VERSION=latest
ARG CLAUDE_VERSION=latest
# The Antigravity CLI is a prebuilt binary, not an npm package. The worker passes
# the release Google's update manifest names, with its download and sha512;
# without them the image has no agy, and the worker adds it on its next update.
ARG AGY_VERSION=none
ARG AGY_URL=
ARG AGY_SHA512=
# A digest of this file, so the worker rebuilds when the image definition changes.
ARG AGENT_REVISION=unknown
LABEL workspace.codex-version=${CODEX_VERSION} workspace.claude-version=${CLAUDE_VERSION} workspace.antigravity-version=${AGY_VERSION} workspace.agent-revision=${AGENT_REVISION}
# Agents run unprivileged and cannot add system packages, so everyday tools are
# here: rg, ps, pgrep, pkill, free, jq and `python`. xvfb-run, from Playwright's
# dependencies, needs xauth, which it only recommends. Browser tests need
# headless Chromium's libraries; agents download the browser build matching
# each repository's Playwright version into their home directory. Language
# toolchains are not part of the image: a project's setup installs them into
# its shared toolchains cache, whose bin directory the worker puts on PATH.
# Every session engine holds a copy of this image, so caches are removed in
# the layer that creates them.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client python3 curl ripgrep procps jq xauth \
    && ln -sf python3 /usr/bin/python \
    && npx -y playwright@latest install-deps chromium \
    && npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && if [ -n "$AGY_URL" ]; then \
        curl -fsSL -o /tmp/agy.tar.gz "$AGY_URL" \
        && echo "$AGY_SHA512  /tmp/agy.tar.gz" | sha512sum -c - \
        && mkdir /tmp/agy && tar -xzf /tmp/agy.tar.gz -C /tmp/agy \
        && install -m 0555 /tmp/agy/antigravity /usr/local/bin/agy; \
    fi \
    && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/* \
    && mkdir -p /workspace /home/node/.codex /home/node/.claude \
    && chown -R node:node /workspace /home/node
USER node
ENV HOME=/home/node
# agy otherwise replaces itself in the background; only "true" turns that off.
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
WORKDIR /workspace
