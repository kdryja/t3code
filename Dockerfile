# T3 Code self-hosted server + web UI container image.
# Built from the self-contained Linux CLI archive produced by `scripts/build-cli-archive.ts`
# and placed under `docker-dist/` before running `docker build`.
#
# Runtime binaries live under /opt/t3code (immutable), while T3CODE_HOME (/home/t3/.t3)
# stores persistent state on a mounted volume.
FROM debian:trixie-slim

# Everyday tools for coding agents + tini for clean signal handling / child reaping.
# libatomic1 is required by embedded Node/V8 runtimes (including Antigravity MCP helpers).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash ca-certificates curl fd-find file git jq less libatomic1 \
        openssh-client procps python3 ripgrep tini tmux unzip zip \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/*

# Runtime libraries and fonts required by T3 Code's built-in chrome-headless-shell preview browser.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
        libcairo2 libcups2t64 libdbus-1-3 libdrm2 libexpat1 libgbm1 \
        libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
        libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
        fonts-dejavu-core fonts-liberation fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# Node.js is required by provider sign-in flows and MCP/JS tools.
COPY --from=node:24.11.0-trixie-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24.11.0-trixie-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && node --version && npm --version

# Non-root user (uid/gid 1000).
RUN useradd --uid 1000 --user-group --create-home --shell /bin/bash t3 \
    && mkdir -p /home/t3/.t3 /home/t3/.gemini /home/t3/.local/bin \
    && chown -R t3:t3 /home/t3

# Install the pre-built self-contained Linux archive into /opt/t3code and wire /usr/local/bin/t3.
ARG TARGETARCH=amd64
ARG T3CODE_VERSION=dev
COPY docker-dist/ /tmp/t3code-dist/
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) ARCH="x64" ;; \
      arm64) ARCH="arm64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    ARCHIVE="$(ls /tmp/t3code-dist/t3-*-linux-${ARCH}.tar.gz | head -n 1)"; \
    test -n "${ARCHIVE}" && test -f "${ARCHIVE}"; \
    INSTALL_DIR="/opt/t3code/runtime/versions/${T3CODE_VERSION}"; \
    mkdir -p "${INSTALL_DIR}"; \
    tar -xzf "${ARCHIVE}" --strip-components=1 -C "${INSTALL_DIR}"; \
    printf '%s\n' "${T3CODE_VERSION}" > "${INSTALL_DIR}/.install-complete"; \
    printf '/usr/local/bin/t3\n' > /opt/t3code/runtime/launchers; \
    printf '#!/bin/sh\nexec '\''%s/t3'\'' "$@"\n' "${INSTALL_DIR}" > /usr/local/bin/t3; \
    chmod +x /usr/local/bin/t3 "${INSTALL_DIR}/t3"; \
    chmod -R a+rX /opt/t3code; \
    rm -rf /tmp/t3code-dist; \
    t3 --version

USER t3
ENV HOME=/home/t3 \
    PATH="/home/t3/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    T3CODE_HOME=/home/t3/.t3 \
    T3CODE_NO_BROWSER=1

EXPOSE 3773
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["t3", "serve", "--host", "0.0.0.0", "--port", "3773", "--lan", "--base-dir", "/home/t3/.t3"]
