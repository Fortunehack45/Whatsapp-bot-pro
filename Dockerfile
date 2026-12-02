# Base image with Node.js 22 (Debian 12 Bookworm LTS)
FROM node:22-bookworm-slim

# Install system dependencies: python3, ffmpeg, curl (for yt-dlp & healthchecks)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    ffmpeg \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install latest yt-dlp binary
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp

# Set working directory
WORKDIR /app

# Copy workspace manifests & TypeScript configs first for optimal layer caching
COPY package*.json .npmrc ./
COPY tsconfig*.json ./
COPY packages/core/package*.json ./packages/core/
COPY packages/core/tsconfig*.json ./packages/core/
COPY apps/telegram/package*.json ./apps/telegram/
COPY apps/telegram/tsconfig*.json ./apps/telegram/
COPY apps/whatsapp/package*.json ./apps/whatsapp/
COPY apps/whatsapp/tsconfig*.json ./apps/whatsapp/

# Install all workspace dependencies (including devDependencies needed for tsc build)
RUN npm ci

# Copy application source code (including server.ts and api/)
COPY server.ts ./
COPY api ./api
COPY public ./public
COPY packages/core/src ./packages/core/src
COPY apps/telegram/src ./apps/telegram/src
COPY apps/whatsapp/src ./apps/whatsapp/src

# Build all TypeScript workspaces + server/API entrypoints into dist/
RUN npm run build && npm prune --omit=dev

# Create persistent storage directories
RUN mkdir -p /app/auth/baileys_auth /app/downloads /app/temp

# Production runtime environment defaults (hosts like Render/Railway/Fly override PORT)
ENV NODE_ENV=production
ENV DOCKER_CONTAINER=true
ENV PORT=3000
ENV DATA_DIR=/app/auth

# Expose default server port
EXPOSE 3000

# Dynamic PORT-aware health check (works on Render, Railway, Fly.io, Koyeb, Docker)
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD sh -c 'curl -fsS http://127.0.0.1:${PORT:-3000}/api/health >/dev/null || exit 1'

# Run compiled Node.js server directly (clean SIGTERM handling, low RAM footprint)
CMD ["node", "dist/server.js"]
