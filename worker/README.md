# Relay Worker

Standalone containerized media extraction and download worker for RelayHome.
Includes Node.js 22, Python 3, `yt-dlp`, `gallery-dl`, `ffmpeg`, and `ffprobe`.

## Render Deployment Settings

Create a **Web Service** on Render connected to this repository:

- **Environment / Language**: `Docker`
- **Root Directory**: *(leave blank)*
- **Dockerfile Path**: `worker/Dockerfile`
- **Docker Build Context Directory**: `.`
- **Health Check Path**: `/api/health`
- **Persistent Disk** (recommended):
  - **Mount Path**: `/data`
  - Required so `DATA_DIR=/data/state` persists `jobs.json` and completed/imported media across container restarts and redeployments. Temporary extraction files in `TEMP_DIR=/tmp/relay-media` are cleaned automatically.

## Environment Variables

### Worker (Render)

- `NODE_ENV=production`
- `HOST=0.0.0.0`
- `PORT=3001` *(Render injects `PORT` automatically; `worker/index.ts` binds to `process.env.PORT`)*
- `WORKER_AUTH_TOKEN=<generate-a-long-random-secret>` *(required for authenticating Vercel-to-worker requests via `x-worker-token`)*
- `DATA_DIR=/data/state`
- `TEMP_DIR=/tmp/relay-media`
- `MAX_CONCURRENT_DOWNLOADS=3`
- `MAX_FILE_SIZE_MB=2048`
- `PROCESS_TIMEOUT_MS=600000`
- Optional provider credentials: `YOUTUBE_API_KEY`, `VIMEO_ACCESS_TOKEN`, `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_REDIRECT_URI`, `META_APP_ACCESS_TOKEN`, `AUTH_ENCRYPTION_KEY`

### Frontend / API Proxy (Vercel Production)

Set these in **Vercel → Project Settings → Environment Variables** (ensure **Production** is checked):

- `WORKER_URL=https://<your-render-service>.onrender.com`
- `WORKER_AUTH_TOKEN=<same-secret-as-worker>`

`api/index.ts` injects `x-worker-token` server-side when proxying `/api/*` to `WORKER_URL`; secrets are never exposed to browser JavaScript.

## Health Check URLs

- Container / Render health check: `GET /api/health` → `{"ok":true,"status":"healthy"}`
- Binary & storage diagnostics (requires `x-worker-token` when `WORKER_AUTH_TOKEN` is set, or via Vercel `/api/system/health`): `GET /api/system/health`
