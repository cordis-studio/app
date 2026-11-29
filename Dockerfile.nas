ARG CORDISS_RUNTIME_BASE=node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
ARG CORDISS_NODE_BASE=node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
ARG CORDISS_MIHOMO_BASE=metacubex/mihomo:v1.19.15@sha256:da91cd45f1c96fe964982d7bcf3e7252d122022c65694365f3cd36c76e2d2ebd
FROM ${CORDISS_MIHOMO_BASE} AS mihomo

FROM ${CORDISS_NODE_BASE} AS build
WORKDIR /app
COPY . .
# SFTP's reviewed dependency seal requires the pure-JavaScript ssh2 tree.
RUN npm ci --offline --cache /app/.cordiss-npm-cache --include=optional --ignore-scripts --no-audit --no-fund \
    && node -e "require('lightningcss'); require('@tailwindcss/oxide'); import('rolldown')" \
    && npm run build -w @cordiss/example-plugin \
    && npm run build:catalog \
    && node node_modules/vite/bin/vite.js build web --outDir ../dist --emptyOutDir \
    && node scripts/merge-release-assets.mjs \
    && node scripts/build-service-worker.js \
    && npm prune --offline --cache /app/.cordiss-npm-cache --omit=dev --ignore-scripts --no-audit --no-fund \
    && rm -rf .cordiss-static-cache .cordiss-npm-cache

FROM ${CORDISS_RUNTIME_BASE}
RUN if ! command -v cc >/dev/null || ! command -v openssl >/dev/null || ! command -v setpriv >/dev/null; then \
      apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev ca-certificates util-linux openssl \
      && rm -rf /var/lib/apt/lists/*; \
    fi
WORKDIR /app
COPY --from=build --chown=0:0 /app /app
COPY --from=mihomo /mihomo /usr/local/bin/mihomo
ARG CORDISS_GIT_COMMIT
LABEL io.cordiss.git-revision="$CORDISS_GIT_COMMIT"
ARG CORDISS_GATEWAY_CERT_SHA
ARG CORDISS_GATEWAY_PORT=18444
ARG CORDISS_RELEASE_MANAGED=""
RUN node scripts/write-release-managed-plugins.mjs "$CORDISS_RELEASE_MANAGED" \
    && chmod -R go-w /app \
    && mkdir -p /data && chown node:node /data && chmod 700 /data \
    && node --input-type=module -e "import {verifySftpDependencySeal} from './src/sftp-dependency-seal.js'; await verifySftpDependencySeal()" \
    && node scripts/seal-google-only-release.mjs /app /app/scripts/nas-storage-preflight.mjs "$CORDISS_GATEWAY_PORT" "$CORDISS_GATEWAY_CERT_SHA"
ENV NODE_ENV=production CORDISS_DATA_DIR=/data CORDISS_BIND_HOST=0.0.0.0 \
    CORDISS_PROXY_MANAGED_ENGINE=/usr/local/bin/mihomo
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/v1/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "/app/scripts/start-google-only-egress.mjs"]
