# Multi-stage production Dockerfile for Jisr 24/7 Cloud Server (Server + Mobile PWA)
FROM node:22-slim AS builder

WORKDIR /app

# Copy workspace manifests first for optimal layer caching
COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY server/package.json ./server/
COPY mobile/package.json ./mobile/
COPY desktop/package.json ./desktop/

# Install dependencies without Electron desktop binary download
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci --ignore-scripts

# Copy source code for shared, server, and mobile
COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY server ./server
COPY mobile ./mobile

# Build server bundle + mobile PWA bundle
RUN npm run build -w server && npm run build -w mobile

FROM node:22-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3456
ENV DATA_DIR=/data
ENV DATABASE_PATH=/data/jisr.sqlite
ENV LAN_HTTPS_PORT=0

# Copy production manifests & install only runtime server dependencies
COPY package.json package-lock.json* ./
COPY packages/shared/package.json ./packages/shared/
COPY server/package.json ./server/
COPY mobile/package.json ./mobile/
COPY desktop/package.json ./desktop/

ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci --omit=dev --ignore-scripts --workspace=server --workspace=packages/shared

# Copy built artifacts & SQL migrations
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/server/migrations ./server/migrations
COPY --from=builder /app/mobile/dist ./mobile/dist

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3456) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/dist/index.mjs"]
