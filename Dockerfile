# Guardko Brain Gateway image.
# Build:  docker build -t guardko-brain:0.2.0 .
# Run:    docker compose up -d   (see docker-compose.yml)
# Secrets come from the environment / env_file only — never baked in
# (.dockerignore excludes .env*). State + audit live in /app/data,
# which must be a volume so they survive container replacement.

# ---- build stage: install workspace deps, compile TypeScript ----
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY services/brain-gateway/package.json services/brain-gateway/package.json
RUN npm ci --ignore-scripts

COPY tsconfig.base.json tsconfig.json ./
COPY packages/contracts packages/contracts
COPY services/brain-gateway services/brain-gateway
RUN npm run build && npm prune --omit=dev --ignore-scripts

# ---- runtime stage: compiled output only, non-root ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    BRAIN_HOST=0.0.0.0 \
    BRAIN_GATEWAY_PORT=8787 \
    BRAIN_STATE_PATH=/app/data/brain-state.json \
    KELLA_AUDIT_LOG_PATH=/app/data/kella-audit.jsonl
WORKDIR /app

RUN addgroup -S guardko && adduser -S -G guardko guardko \
 && mkdir -p /app/data && chown guardko:guardko /app/data

# Workspace layout is preserved so node_modules/@guardko/contracts
# (a symlink into packages/contracts) and the mobile PWA path
# (../../../apps/mobile-pwa relative to dist) resolve as in the repo.
COPY --from=build --chown=guardko:guardko /app/node_modules ./node_modules
COPY --from=build --chown=guardko:guardko /app/package.json ./package.json
COPY --from=build --chown=guardko:guardko /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build --chown=guardko:guardko /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build --chown=guardko:guardko /app/services/brain-gateway/package.json ./services/brain-gateway/package.json
COPY --from=build --chown=guardko:guardko /app/services/brain-gateway/dist ./services/brain-gateway/dist
COPY --chown=guardko:guardko apps/mobile-pwa ./apps/mobile-pwa

USER guardko
VOLUME ["/app/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${BRAIN_GATEWAY_PORT}/health" || exit 1

CMD ["node", "services/brain-gateway/dist/server.js"]
