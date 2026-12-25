FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    python3 \
    python3-pip \
  && pip3 install --no-cache-dir --break-system-packages "yt-dlp[default]>=2026.12.12" gallery-dl \
  && rm -rf /var/lib/apt/lists/* \
  && yt-dlp --version \
  && gallery-dl --version \
  && ffmpeg -version \
  && ffprobe -version

WORKDIR /app

COPY package.json package-lock.json tsconfig.server.json ./
RUN npm ci --include=dev

COPY server ./server
COPY shared ./shared
COPY worker ./worker

RUN npx tsc -p worker/tsconfig.json && npm prune --omit=dev && mkdir -p /data/state /tmp/relay-media

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    DATA_DIR=/data/state \
    TEMP_DIR=/tmp/relay-media \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    GALLERY_DL_PATH=/usr/local/bin/gallery-dl \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD sh -c 'curl -fsS "http://127.0.0.1:${PORT:-3001}/api/health" || exit 1'

CMD ["node", "dist-worker/worker/index.js"]
