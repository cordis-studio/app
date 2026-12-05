FROM metacubex/mihomo:v1.19.15@sha256:da91cd45f1c96fe964982d7bcf3e7252d122022c65694365f3cd36c76e2d2ebd AS mihomo

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY . .
# npm may silently skip an optional platform binary after a transient network
# failure. Verify the build tools are loadable and retry a bounded number of times.
RUN for attempt in 1 2 3; do \
      if npm ci --include=optional --ignore-scripts --no-audit --no-fund && \
        node -e "require('lightningcss'); require('@tailwindcss/oxide'); import('rolldown')"; then break; fi; \
      if [ "$attempt" = 3 ]; then echo 'Unable to install platform build dependencies' >&2; exit 1; fi; \
    done && npm run build && npm prune --omit=dev --ignore-scripts \
    && node --input-type=module -e "import {verifySftpDependencySeal} from './src/sftp-dependency-seal.js'; await verifySftpDependencySeal()"

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev ca-certificates util-linux openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=node:node /app /app
COPY --from=mihomo /mihomo /usr/local/bin/mihomo
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
ENV NODE_ENV=production CORDISS_DATA_DIR=/data CORDISS_BIND_HOST=0.0.0.0 \
    CORDISS_PROXY_MANAGED_ENGINE=/usr/local/bin/mihomo
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/v1/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/main.js"]
