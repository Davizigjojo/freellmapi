# Build FreeLLMAPI from this repository's source so Render deploys the code in main.
# The old root Dockerfile only pulled a pinned upstream image and silently ignored
# updates to freellmapi/server/src, including the Hugging Face backup fixes.
# syntax=docker/dockerfile:1.7

ARG NODE_IMAGE=node:20-bookworm-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app

# better-sqlite3 may need a source build on slim/ARM64 images.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY freellmapi/package.json freellmapi/package-lock.json ./
COPY freellmapi/shared/package.json ./shared/
COPY freellmapi/server/package.json ./server/
COPY freellmapi/client/package.json ./client/
COPY freellmapi/cli/package.json ./cli/
RUN npm ci

FROM deps AS build
WORKDIR /app
COPY freellmapi/ .
RUN npm run build
RUN npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3001 \
    HOST=0.0.0.0 \
    TRUST_PROXY=1 \
    FREEAPI_DB_DIR_HARDENING=1 \
    FREEAPI_DB_BACKUP_INTERVAL_MS=300000 \
    FREELLMAPI_INSTALL_METHOD=docker

# Preserve the existing OpenCode bridge runtime while building the API itself
# from source. These packages are runtime utilities, not application secrets.
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates procps sqlite3 \
  && npm install -g opencode-ai \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/server/node_modules ./server/node_modules
COPY --from=build --chown=node:node /app/shared ./shared
COPY --from=build --chown=node:node /app/server/package.json ./server/package.json
COPY --from=build --chown=node:node /app/desktop/package.json ./desktop/package.json
COPY --from=build --chown=node:node /app/server/dist ./server/dist
COPY --from=build --chown=node:node /app/client/dist ./client/dist

RUN mkdir -p /app/server/data /app/client/dist/api /app/opencode-bridge \
  && chown -R node:node /app/server/data

# Keep the API redirect and bridge that the previous image wrapper provided.
COPY ops/api-redirect/index.html /app/client/dist/api/index.html
COPY opencode-bridge/bridge.js /app/opencode-bridge/bridge.js
COPY opencode-bridge/start-all.sh /app/opencode-bridge/start-all.sh
COPY freellmapi/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /app/opencode-bridge/start-all.sh /usr/local/bin/docker-entrypoint.sh

ARG FREELLMAPI_COMMIT_SHA
ENV FREELLMAPI_COMMIT_SHA=${FREELLMAPI_COMMIT_SHA}

USER root
ENTRYPOINT ["/app/opencode-bridge/start-all.sh"]
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/ping').then((res) => { if (!res.ok) process.exit(1); }).catch(() => process.exit(1));"

CMD ["node", "server/dist/index.js"]
