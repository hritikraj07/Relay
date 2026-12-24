import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import dotenv from "dotenv";

dotenv.config();

const projectRoot = process.cwd();
const runtimeBaseDir = process.env.VERCEL ? os.tmpdir() : projectRoot;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeWorkerUrl(raw: string | undefined): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, "").replace(/\/api$/i, "");
}

export const config = {
  port: parsePositiveInt(process.env.PORT, 3001),
  host: (
    process.env.HOST ||
    (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1")
  ).trim(),
  nodeEnv: process.env.NODE_ENV || "development",
  workerUrl: normalizeWorkerUrl(process.env.WORKER_URL),
  workerAuthToken: (process.env.WORKER_AUTH_TOKEN || "").trim(),
  ytdlpPath: (process.env.YTDLP_PATH || "").trim(),
  galleryDlPath: (process.env.GALLERY_DL_PATH || "").trim(),
  ffmpegPath: (process.env.FFMPEG_PATH || "").trim(),
  ffprobePath: (process.env.FFPROBE_PATH || "").trim(),
  tempDir: path.resolve(runtimeBaseDir, process.env.TEMP_DIR || ".tmp-media"),
  dataDir: path.resolve(runtimeBaseDir, process.env.DATA_DIR || ".data"),
  cleanupTtlMinutes: parsePositiveInt(process.env.TEMP_CLEANUP_TTL_MINUTES, 60),
  maxFileSizeBytes: parsePositiveInt(process.env.MAX_FILE_SIZE_MB, 2048) * 1024 * 1024,
  maxDurationSeconds: parsePositiveInt(process.env.MAX_DURATION_SECONDS, 10800),
  maxConcurrentDownloads: parsePositiveInt(process.env.MAX_CONCURRENT_DOWNLOADS, 3),
  metadataTimeoutMs: parsePositiveInt(process.env.METADATA_TIMEOUT_MS, 25000),
  processTimeoutMs: parsePositiveInt(process.env.PROCESS_TIMEOUT_MS, 600000),
  youtubeApiKey: (process.env.YOUTUBE_API_KEY || "").trim(),
  vimeoAccessToken: (process.env.VIMEO_ACCESS_TOKEN || "").trim(),
  soundcloudClientId: (process.env.SOUNDCLOUD_CLIENT_ID || "").trim(),
  redditClientId: (process.env.REDDIT_CLIENT_ID || "").trim(),
  redditClientSecret: (process.env.REDDIT_CLIENT_SECRET || "").trim(),
  instagramAppId: (process.env.INSTAGRAM_APP_ID || "").trim(),
  instagramAppSecret: (process.env.INSTAGRAM_APP_SECRET || "").trim(),
  instagramRedirectUri: (
    process.env.INSTAGRAM_REDIRECT_URI ||
    `http://localhost:5173/api/auth/instagram/callback`
  ).trim(),
  facebookAppId: (process.env.FACEBOOK_APP_ID || "").trim(),
  facebookAppSecret: (process.env.FACEBOOK_APP_SECRET || "").trim(),
  metaAppAccessToken: (process.env.META_APP_ACCESS_TOKEN || "").trim(),
  authEncryptionKey: (process.env.AUTH_ENCRYPTION_KEY || "").trim(),
};

export function ensureRuntimeDirs(): void {
  fs.mkdirSync(config.tempDir, { recursive: true });
  fs.mkdirSync(config.dataDir, { recursive: true });
}

export function setCleanupTtlMinutes(minutes: number): void {
  if (Number.isFinite(minutes) && minutes >= 5 && minutes <= 1440) {
    config.cleanupTtlMinutes = Math.round(minutes);
  }
}
