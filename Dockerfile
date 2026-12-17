FROM node:24-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.337
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
  && useradd --create-home engineer \
  && mkdir -p /run/factory \
  && chown engineer /run/factory
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

# Browser for end-to-end tests. Its system libraries need root, so install them at build time.
ARG PLAYWRIGHT_VERSION=1.65.2
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN npx -y playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium \
  && chown -R engineer /opt/playwright

USER engineer
# This image knows nothing about any project. A project's gates install its own dependencies, and
# its settings arrive at run time in a read-only volume mounted at /etc/factory (FACTORY_CONFIG).
ENV FACTORY_DIR=/run/factory \
    FACTORY_WORK=/home/engineer/work \
    UV_PROJECT_ENVIRONMENT=/home/engineer/venv
RUN mkdir -p /home/engineer/work

# Factory code is owned by root, so agents cannot rewrite their own hooks.
USER root
COPY package.json /opt/factory/package.json
COPY lib /opt/factory/lib
COPY agent /opt/factory/agent
COPY test/fake-claude.ts /opt/factory/test/fake-claude.ts
RUN chmod +x /opt/factory/agent/bus.ts /opt/factory/agent/git-hooks/commit-msg \
    /opt/factory/test/fake-claude.ts \
  && ln -s /opt/factory/agent/bus.ts /usr/local/bin/bus
USER engineer
WORKDIR /home/engineer
CMD ["node", "/opt/factory/agent/runner.ts"]
