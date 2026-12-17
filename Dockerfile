# syntax=docker/dockerfile:1

# ---- build: compile TypeScript and native modules ----------------------------
FROM node:24-slim AS build
WORKDIR /app
# Toolchain for better-sqlite3 when no prebuilt binary matches.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime: production dependencies + dist, non-root -----------------------
FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node config ./config
# Runtime state and logs (runtime.data_dir / logging.dir); mount volumes here.
RUN mkdir -p data logs && chown node:node data logs
USER node
VOLUME ["/app/data", "/app/logs"]
# Secrets: mount a .env at /app/.env or pass BINANCE_* / TELEGRAM_* as environment.
# The container has no git, so the startup banner reports commit "unknown".
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--config", "config/bot.mainnet.yaml"]
