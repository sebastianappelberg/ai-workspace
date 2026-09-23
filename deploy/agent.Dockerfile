FROM golang:1.25.14-bookworm AS go-toolchain
FROM node:24-bookworm-slim
ARG CODEX_VERSION=0.155.0
ARG CLAUDE_VERSION=2.1.278
COPY --from=go-toolchain /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:${PATH}
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client python3 curl \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && mkdir -p /workspace /home/node/.codex /home/node/.claude \
    && chown -R node:node /workspace /home/node
USER node
ENV HOME=/home/node
WORKDIR /workspace
