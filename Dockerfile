# Base image with Node.js 22
FROM node:22-bullseye-slim

# Install system dependencies: python3, ffmpeg, curl (for yt-dlp)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    git \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install latest yt-dlp binary
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp

# Set working directory
WORKDIR /app

# Copy package manifests
COPY package*.json ./
COPY tsconfig*.json ./
COPY packages/core/package*.json ./packages/core/
COPY packages/core/tsconfig*.json ./packages/core/
COPY apps/telegram/package*.json ./apps/telegram/
COPY apps/telegram/tsconfig*.json ./apps/telegram/
COPY apps/whatsapp/package*.json ./apps/whatsapp/
COPY apps/whatsapp/tsconfig*.json ./apps/whatsapp/

# Install dependencies
RUN npm install

# Copy source code
COPY packages/core/src ./packages/core/src
COPY apps/telegram/src ./apps/telegram/src
COPY apps/whatsapp/src ./apps/whatsapp/src
COPY api ./api

# Build all TypeScript packages
RUN npm run build

# Create persistent storage directories
RUN mkdir -p auth/baileys_auth downloads temp

# Expose server port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD curl -f http://localhost:3000/api/health || exit 1

# Start both Telegram and WhatsApp bots concurrently with 0 downtime
CMD ["npm", "run", "start:all"]
