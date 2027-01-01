import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type {
  AudioFormatOption,
  MediaMetadata,
  ProcessingState,
  ProviderCapability,
  ProviderId,
  VideoFormatOption,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { validateAndNormalizeExternalUrl } from "../security/ssrf.js";
import { parseDurationSeconds } from "../utils/duration.js";
import { AppError, isAppError } from "../utils/errors.js";
import { assertSafeExtension } from "../utils/filename.js";
import { logger, redactUrl } from "../utils/logger.js";
import { runSafeBinary } from "../utils/mediaTools.js";
import { validateDownloadedMediaFile } from "../utils/streamDownload.js";
import type { PrepareDownloadParams, PreparedDownloadResult } from "./types.js";

interface YtDlpRawFormat {
  format_id?: string;
  ext?: string;
  url?: string;
  video_ext?: string;
  audio_ext?: string;
  vcodec?: string;
  acodec?: string;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  vbr?: number | null;
  abr?: number | null;
  tbr?: number | null;
  duration?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  protocol?: string;
  format_note?: string;
  http_headers?: Record<string, string>;
}

export interface YtDlpInfoJson {
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  artist?: string;
  creator?: string;
  description?: string | null;
  duration?: number | null;
  duration_string?: string | null;
  thumbnail?: string | null;
  webpage_url?: string;
  url?: string;
  ext?: string;
  vcodec?: string;
  acodec?: string;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  protocol?: string;
  filesize?: number | null;
  filesize_approx?: number | null;
  tbr?: number | null;
  is_live?: boolean;
  drm?: boolean;
  requested_formats?: YtDlpRawFormat[];
  formats?: YtDlpRawFormat[];
}

interface EfgMetadata {
  duration_s?: number;
  bitrate?: number;
}

function parseEfgMetadata(rawUrl: string | undefined): EfgMetadata | null {
  if (!rawUrl) return null;
  try {
    const efg = new URL(rawUrl).searchParams.get("efg");
    if (!efg) return null;
    const decoded = Buffer.from(efg, "base64").toString("utf8");
    const parsed = JSON.parse(decoded) as EfgMetadata;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveYtDlpDurationSeconds(info: YtDlpInfoJson): number | null {
  const direct =
    parseDurationSeconds(info.duration) ?? parseDurationSeconds(info.duration_string);
  if (direct !== null) return direct;

  const candidates = [...(info.requested_formats || []), ...(info.formats || [])];
  for (const f of candidates) {
    const fromFmt = parseDurationSeconds(f.duration);
    if (fromFmt !== null) return fromFmt;
  }
  for (const f of candidates) {
    const efg = parseEfgMetadata(f.url);
    const fromEfg = parseDurationSeconds(efg?.duration_s);
    if (fromEfg !== null) return fromEfg;
  }
  return null;
}

function resolveFormatBitrateKbps(f: YtDlpRawFormat): number | null {
  if (typeof f.tbr === "number" && Number.isFinite(f.tbr) && f.tbr > 0) return f.tbr;
  const combined =
    (typeof f.vbr === "number" && Number.isFinite(f.vbr) && f.vbr > 0 ? f.vbr : 0) +
    (typeof f.abr === "number" && Number.isFinite(f.abr) && f.abr > 0 ? f.abr : 0);
  if (combined > 0) return combined;
  const efg = parseEfgMetadata(f.url);
  if (typeof efg?.bitrate === "number" && Number.isFinite(efg.bitrate) && efg.bitrate > 0) {
    return efg.bitrate / 1000;
  }
  return null;
}

function resolveFormatSize(
  f: YtDlpRawFormat,
  requestedById: Map<string, YtDlpRawFormat>,
  duration: number | null
): { bytes: number | null; estimated: boolean } {
  const reqMatch = f.format_id ? requestedById.get(f.format_id) : undefined;
  const exact = f.filesize ?? reqMatch?.filesize ?? null;
  if (typeof exact === "number" && Number.isFinite(exact) && exact > 0) {
    return { bytes: exact, estimated: false };
  }
  const approx = f.filesize_approx ?? reqMatch?.filesize_approx ?? null;
  if (typeof approx === "number" && Number.isFinite(approx) && approx > 0) {
    return { bytes: approx, estimated: true };
  }
  const bitrateKbps = resolveFormatBitrateKbps(f) ?? (reqMatch ? resolveFormatBitrateKbps(reqMatch) : null);
  if (bitrateKbps && duration && duration > 0) {
    const est = Math.round(((bitrateKbps * 1000) / 8) * duration);
    if (Number.isFinite(est) && est > 0) {
      return { bytes: est, estimated: true };
    }
  }
  return { bytes: null, estimated: false };
}

async function probeMissingDurationViaFfprobe(
  info: YtDlpInfoJson,
  signal?: AbortSignal
): Promise<number | null> {
  const candidates = [...(info.requested_formats || []), ...(info.formats || [])];
  const probeTarget = candidates.find(
    (f) => f.url && /^https?:\/\//i.test(f.url) && (f.protocol === "https" || f.protocol === "http" || !f.protocol)
  );
  if (!probeTarget?.url) return null;

  try {
    const safeUrl = await validateAndNormalizeExternalUrl(probeTarget.url);
    const args = ["-v", "quiet", "-print_format", "json", "-show_format"];
    const referer = probeTarget.http_headers?.Referer;
    if (referer && /^https?:\/\//i.test(referer) && !/[\r\n]/.test(referer)) {
      args.push("-headers", `Referer: ${referer}\r\n`);
    }
    args.push(safeUrl.toString());

    const probe = await runSafeBinary("ffprobe", args, { timeoutMs: 8000, signal });
    if (probe.exitCode === 0 && probe.stdout.trim()) {
      const data = JSON.parse(probe.stdout) as { format?: { duration?: string } };
      return parseDurationSeconds(data.format?.duration);
    }
  } catch {
    // Graceful fallback if remote CDN blocks byte-range ffprobe
  }
  return null;
}

const QUALITY_LABELS: Record<number, string> = {
  2160: "2160p 4K",
  1440: "1440p QHD",
  1080: "1080p Full HD",
  720: "720p HD",
  480: "480p",
  360: "360p",
  240: "240p",
  144: "144p",
};

function normalizeCodecName(raw: string | undefined | null): string | null {
  if (!raw || raw === "none") return null;
  const lower = raw.toLowerCase();
  if (lower.startsWith("avc1") || lower.includes("h264")) return "H.264";
  if (lower.startsWith("hev1") || lower.startsWith("hvc1") || lower.includes("hevc")) return "H.265";
  if (lower.startsWith("vp09") || lower.startsWith("vp9")) return "VP9";
  if (lower.startsWith("av01")) return "AV1";
  if (lower.startsWith("mp4a")) return "AAC";
  if (lower.includes("opus")) return "Opus";
  if (lower.includes("mp3")) return "MP3";
  if (lower.includes("vorbis")) return "Vorbis";
  if (lower.includes("flac")) return "FLAC";
  return raw.split(".")[0].toUpperCase();
}

function normalizeVideoContainer(ext: string | undefined): VideoFormatOption["container"] {
  if (ext === "mp4" || ext === "m4v") return "mp4";
  if (ext === "webm") return "webm";
  if (ext === "mov") return "mov";
  if (ext === "mkv") return "mkv";
  return "unknown";
}

function sanitizeYtDlpStderr(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLines = lines.filter((l) => /^ERROR:/i.test(l));
  const selected = (errorLines.length > 0 ? errorLines : lines.slice(-2)).join(" | ");
  const redacted = redactUrl(selected)
    .replace(/(?:cookies?|authorization|token|secret)=[^\s;]+/gi, "[REDACTED]")
    .replace(/https?:\/\/\S+/gi, "[URL]");
  return redacted.slice(0, 240);
}

function extractRetryAfterSeconds(stderr: string): number | undefined {
  const minMatch = stderr.match(/wait\s+(?:about\s+)?(\d+)\s+minute/i);
  if (minMatch) {
    const mins = Number.parseInt(minMatch[1], 10);
    if (Number.isFinite(mins) && mins > 0) return Math.min(300, mins * 60);
  }
  const secMatch = stderr.match(/(?:retry[- ]after|wait)\s+(\d+)\s+second/i);
  if (secMatch) {
    const secs = Number.parseInt(secMatch[1], 10);
    if (Number.isFinite(secs) && secs > 0) return Math.min(300, secs);
  }
  return undefined;
}

function mapYtDlpError(
  stderr: string,
  capability: ProviderCapability,
  exitCode?: number
): AppError {
  const lower = stderr.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const detail = sanitizeYtDlpStderr(stderr);
  const diagnosticDetail = detail
    ? `yt-dlp exit ${exitCode ?? "unknown"}: ${detail}`
    : `yt-dlp exited with code ${exitCode ?? "unknown"} without error output.`;
  const diagOpts = {
    stage: "ytdlp_inspect_error",
    diagnosticDetail,
  };

  if (lower.includes("drm")) {
    return new AppError(
      "UNSUPPORTED_MEDIA",
      "This media is protected by DRM and cannot be downloaded.",
      403,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("geo-restricted") ||
    lower.includes("not available in your country") ||
    lower.includes("available in your country") ||
    lower.includes("blocked it in your country") ||
    lower.includes("copyright")
  ) {
    return new AppError(
      "REGION_RESTRICTED",
      "This media is restricted in this region or blocked by the rights holder on the source platform.",
      403,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("private video") ||
    lower.includes("this video is private") ||
    lower.includes("members-only") ||
    lower.includes("this track is private")
  ) {
    return new AppError(
      "PRIVATE_CONTENT",
      "This media is marked private or restricted by its creator and cannot be accessed.",
      403,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("confirm you're not a bot") ||
    lower.includes("confirm you’re not a bot") ||
    lower.includes("not a bot")
  ) {
    const botMessage =
      capability.id === "youtube"
        ? "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link."
        : "The source platform temporarily challenged automated extraction from this server IP. Please wait and try again.";
    return new AppError("BOT_CHALLENGE", botMessage, 429, capability, diagOpts);
  }
  if (
    lower.includes("too many requests") ||
    lower.includes("http error 429") ||
    lower.includes("please wait a few minutes") ||
    lower.includes("rate limit exceeded")
  ) {
    const retryAfterSeconds = extractRetryAfterSeconds(lower);
    const rateMessage =
      capability.id === "youtube"
        ? "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link."
        : "The source platform temporarily rate-limited requests. Please wait before trying again.";
    return new AppError("RATE_LIMITED", rateMessage, 429, capability, {
      ...diagOpts,
      retryAfterSeconds,
    });
  }
  if (
    lower.includes("sign in") ||
    lower.includes("login") ||
    lower.includes("logged-in") ||
    lower.includes("cookies") ||
    lower.includes("age-restricted") ||
    lower.includes("confirm your age") ||
    lower.includes("account authentication is required")
  ) {
    return new AppError(
      "AUTH_REQUIRED",
      "The media requires authentication or age verification on the source platform.",
      401,
      capability,
      diagOpts
    );
  }
  if (lower.includes("http error 403") || lower.includes("403: forbidden")) {
    return new AppError(
      "ACCESS_RESTRICTED",
      "The source platform denied access to this media stream (HTTP 403).",
      403,
      capability,
      diagOpts
    );
  }
  if (lower.includes("unsupported url")) {
    return new AppError(
      "INVALID_URL",
      "This URL format is not supported by the media extractor.",
      400,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("only images are available") ||
    lower.includes("contains no video") ||
    lower.includes("no media found")
  ) {
    return new AppError(
      "NO_DOWNLOADABLE_MEDIA",
      "This post does not contain any downloadable video or audio streams.",
      404,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("not available on this app") ||
    lower.includes("requested format is not available") ||
    lower.includes("no video formats") ||
    lower.includes("unable to extract") ||
    lower.includes("player response") ||
    lower.includes("nsig") ||
    lower.includes("js challenge")
  ) {
    return new AppError(
      "EXTRACTION_FAILED",
      "Media extraction failed while retrieving stream formats from the source.",
      502,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("http error 500") ||
    lower.includes("http error 502") ||
    lower.includes("http error 503") ||
    lower.includes("service unavailable") ||
    lower.includes("temporarily unavailable")
  ) {
    return new AppError(
      "PROVIDER_UNAVAILABLE",
      "The source platform returned a temporary server error. Please try again shortly.",
      503,
      capability,
      diagOpts
    );
  }
  if (lower.includes("timed out") || lower.includes("timeout")) {
    return new AppError(
      "EXTRACTION_TIMEOUT",
      "Media extraction timed out while contacting the source.",
      504,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("getaddrinfo") ||
    lower.includes("enotfound") ||
    lower.includes("econnreset") ||
    lower.includes("econnrefused") ||
    lower.includes("network")
  ) {
    return new AppError(
      "NETWORK_ERROR",
      "A network error occurred while reaching the media source. Check your connection and try again.",
      502,
      capability,
      diagOpts
    );
  }
  if (
    lower.includes("video unavailable") ||
    lower.includes("video is unavailable") ||
    lower.includes("video is not available") ||
    lower.includes("track is unavailable") ||
    lower.includes("track is not available") ||
    lower.includes("content isn't available") ||
    lower.includes("content is not available") ||
    lower.includes("has been removed") ||
    lower.includes("does not exist") ||
    lower.includes("no longer available") ||
    lower.includes("http error 404")
  ) {
    return new AppError(
      "VIDEO_UNAVAILABLE",
      "This video is unavailable or has been removed on the source platform.",
      404,
      capability,
      diagOpts
    );
  }
  if (lower.includes("unable to download webpage")) {
    return new AppError(
      "EXTRACTION_FAILED",
      "Could not fetch media page metadata from the source.",
      502,
      capability,
      diagOpts
    );
  }
  return new AppError(
    "EXTRACTION_FAILED",
    "Could not retrieve media formats from this source. Please verify the link and try again.",
    502,
    capability,
    diagOpts
  );
}

function hasPlayableYtDlpFormats(info: YtDlpInfoJson): boolean {
  if (info.url && info.ext && info.ext !== "mhtml") {
    return true;
  }
  const formats = info.formats || [];
  return formats.some((f) => {
    if (!f.format_id || f.ext === "mhtml" || f.protocol === "mhtml") return false;
    const note = (f.format_note || "").toLowerCase();
    if (note.includes("storyboard")) return false;
    const hasVideo = Boolean(
      (f.vcodec && f.vcodec !== "none") ||
        (f.video_ext && f.video_ext !== "none") ||
        (typeof f.height === "number" && f.height >= 100)
    );
    const hasAudio = Boolean(
      (f.acodec && f.acodec !== "none") ||
        (f.audio_ext && f.audio_ext !== "none")
    );
    return hasVideo || hasAudio;
  });
}

async function runYtDlpInspectOnce(
  args: string[],
  capability: ProviderCapability,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<YtDlpInfoJson> {
  const startedAt = Date.now();
  let result;
  try {
    result = await runSafeBinary("yt-dlp", args, {
      timeoutMs,
      signal,
    });
  } catch (err) {
    if (err instanceof AppError && err.code === "TIMEOUT") {
      logger.warn("yt-dlp inspection timed out", {
        stage: "ytdlp_inspect_timeout",
        provider: capability.id,
        durationMs: Date.now() - startedAt,
        timeoutMs,
      });
      throw new AppError(
        "EXTRACTION_TIMEOUT",
        "The source or extraction server took too long to respond. Please try again later.",
        504,
        capability,
        {
          stage: "ytdlp_inspect_timeout",
          diagnosticDetail: `yt-dlp timed out after ${timeoutMs} ms`,
        }
      );
    }
    throw err;
  }

  if (result.exitCode !== 0 || !result.stdout.trim()) {
    logger.warn("yt-dlp inspection failed", {
      stage: "ytdlp_inspect_error",
      provider: capability.id,
      durationMs: Date.now() - startedAt,
      exitCode: result.exitCode,
      stderr: sanitizeYtDlpStderr(result.stderr),
    });
    throw mapYtDlpError(result.stderr, capability, result.exitCode);
  }

  let parsed: YtDlpInfoJson;
  try {
    parsed = JSON.parse(result.stdout) as YtDlpInfoJson;
  } catch {
    logger.warn("yt-dlp returned malformed JSON", {
      stage: "ytdlp_json_parse",
      provider: capability.id,
      durationMs: Date.now() - startedAt,
      exitCode: result.exitCode,
    });
    throw new AppError(
      "EXTRACTION_FAILED",
      "Received invalid metadata from the source.",
      502,
      capability,
      {
        stage: "ytdlp_json_parse",
        diagnosticDetail: "yt-dlp returned malformed JSON output.",
      }
    );
  }

  logger.info("yt-dlp inspection succeeded", {
    stage: "ytdlp_inspect_complete",
    provider: capability.id,
    durationMs: Date.now() - startedAt,
    exitCode: result.exitCode,
    rawFormatCount: parsed.formats?.length ?? (parsed.url ? 1 : 0),
  });

  return parsed;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError("CANCELLED", "Request was cancelled.", 499));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError("CANCELLED", "Request was cancelled.", 499));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function getYtDlpCacheDir(): string | null {
  try {
    const dir = path.join(config.dataDir, "yt-dlp-cache");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

export async function inspectWithYtDlp(
  url: string,
  capability: ProviderCapability,
  signal?: AbortSignal,
  onStage?: (stage: ProcessingState, detail?: string) => void
): Promise<YtDlpInfoJson> {
  const totalBudgetMs =
    capability.id === "youtube"
      ? Math.min(Math.max(config.metadataTimeoutMs, 42_000), 46_000)
      : Math.min(config.metadataTimeoutMs, 40_000);
  const startedAt = Date.now();
  const cacheDir = getYtDlpCacheDir();
  const baseNoJsArgs = [
    "--dump-single-json",
    "--no-playlist",
    "--no-warnings",
    "--skip-download",
    "--no-check-formats",
    "--socket-timeout",
    "10",
    ...(cacheDir ? ["--cache-dir", cacheDir] : []),
  ];
  const baseArgs = [...baseNoJsArgs, "--js-runtimes", "node"];

  // For YouTube, prefer tv_samsung + android_vr with persistent player-JS cache
  // (avoids slower visionos HLS probing while keeping HD adaptive + progressive formats).
  const primaryArgs =
    capability.id === "youtube"
      ? [...baseArgs, "--extractor-args", "youtube:player_client=tv_samsung,android_vr", "--", url]
      : [...baseArgs, "--", url];

  const primaryTimeoutMs =
    capability.id === "youtube"
      ? Math.max(15_000, Math.min(22_000, Math.floor(totalBudgetMs * 0.52)))
      : totalBudgetMs;

  let parsed: YtDlpInfoJson | null = null;
  let primaryError: unknown = null;

  try {
    parsed = await runYtDlpInspectOnce(primaryArgs, capability, primaryTimeoutMs, signal);
  } catch (err) {
    primaryError = err;
  }

  const normalizedPrimaryDiagnostic = (
    primaryError instanceof AppError ? primaryError.diagnosticDetail || "" : ""
  )
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'");

  // Never retry immediately on RATE_LIMITED / bot challenges — fail fast cleanly so cooldown applies.
  // Allow fast android_vr fallback on EXTRACTION_TIMEOUT so slow server CPUs still return playable streams.
  const isPrimaryTimeout =
    primaryError instanceof AppError && primaryError.code === "EXTRACTION_TIMEOUT";

  const shouldRetryYoutubeFallback =
    capability.id === "youtube" &&
    !signal?.aborted &&
    (parsed
      ? !hasPlayableYtDlpFormats(parsed)
      : primaryError instanceof AppError &&
        primaryError.code !== "RATE_LIMITED" &&
        primaryError.code !== "BOT_CHALLENGE" &&
        (isPrimaryTimeout ||
          primaryError.code === "EXTRACTION_FAILED" ||
          primaryError.code === "PROCESSING_FAILED" ||
          primaryError.code === "ACCESS_RESTRICTED" ||
          (primaryError.code === "VIDEO_UNAVAILABLE" &&
            normalizedPrimaryDiagnostic.includes("content isn't available"))));

  if (shouldRetryYoutubeFallback) {
    const remainingMs = totalBudgetMs - (Date.now() - startedAt);
    const fallbackTimeoutMs = Math.max(12_000, remainingMs);
    onStage?.(
      "retrying_fallback",
      isPrimaryTimeout
        ? "Retrying with faster extraction client"
        : "Retrying with alternate player client"
    );
    logger.info("Retrying YouTube inspection with fallback player clients", {
      stage: "ytdlp_youtube_fallback",
      provider: capability.id,
      reason: primaryError instanceof AppError ? primaryError.code : "no_playable_formats",
    });

    // Jittered pause before fallback retry to avoid bursting YouTube
    await sleepWithAbort(350 + Math.round(Math.random() * 300), signal);

    const fallbackArgs = isPrimaryTimeout
      ? [
          ...baseNoJsArgs,
          "--extractor-args",
          "youtube:player_client=android_vr",
          "--",
          url,
        ]
      : [
          ...baseArgs,
          "--remote-components",
          "ejs:github",
          "--extractor-args",
          "youtube:player_client=android_vr,default",
          "--",
          url,
        ];
    try {
      const fallbackParsed = await runYtDlpInspectOnce(
        fallbackArgs,
        capability,
        fallbackTimeoutMs,
        signal
      );
      if (!parsed || hasPlayableYtDlpFormats(fallbackParsed)) {
        parsed = fallbackParsed;
        primaryError = null;
      }
    } catch (fallbackErr) {
      if (!parsed) {
        if (
          isAppError(fallbackErr) &&
          (fallbackErr.code === "RATE_LIMITED" ||
            fallbackErr.code === "BOT_CHALLENGE" ||
            fallbackErr.code === "VIDEO_UNAVAILABLE" ||
            fallbackErr.code === "PRIVATE_CONTENT" ||
            fallbackErr.code === "AUTH_REQUIRED" ||
            fallbackErr.code === "UNSUPPORTED_MEDIA")
        ) {
          throw fallbackErr;
        }
        throw primaryError ?? fallbackErr;
      }
    }
  }

  if (primaryError && !parsed) {
    throw primaryError;
  }
  if (!parsed) {
    throw new AppError(
      "EXTRACTION_FAILED",
      "Could not retrieve media metadata from the source.",
      502,
      capability
    );
  }

  onStage?.("loading_formats", "Discovering available formats");

  if (parsed.drm) {
    throw new AppError(
      "UNSUPPORTED_MEDIA",
      "This media is protected by DRM and cannot be downloaded.",
      403,
      capability
    );
  }

  if (parsed.is_live) {
    throw new AppError(
      "UNSUPPORTED_MEDIA",
      "Active livestreams cannot be downloaded.",
      400,
      capability
    );
  }

  const resolvedDuration = resolveYtDlpDurationSeconds(parsed);
  if (resolvedDuration !== null) {
    parsed.duration = resolvedDuration;
  } else {
    const probedDuration = await probeMissingDurationViaFfprobe(parsed, signal);
    if (probedDuration !== null) {
      parsed.duration = probedDuration;
    }
  }

  if (
    typeof parsed.duration === "number" &&
    parsed.duration > config.maxDurationSeconds
  ) {
    throw new AppError(
      "DURATION_EXCEEDED",
      `Media exceeds the maximum allowed duration of ${Math.round(config.maxDurationSeconds / 60)} minutes.`,
      400,
      capability
    );
  }

  return parsed;
}

export function buildYtDlpMetadata(params: {
  info: YtDlpInfoJson;
  providerId: ProviderId;
  providerName: string;
  sourceUrl: string;
  normalizedUrl: string;
  allowVideo: boolean;
  allowAudio: boolean;
}): MediaMetadata {
  const { info, providerId, providerName, sourceUrl, normalizedUrl, allowVideo, allowAudio } = params;
  const duration = resolveYtDlpDurationSeconds(info);
  const requestedById = new Map<string, YtDlpRawFormat>();
  for (const rf of info.requested_formats || []) {
    if (rf.format_id) requestedById.set(rf.format_id, rf);
  }
  const rawList: YtDlpRawFormat[] =
    info.formats && info.formats.length > 0
      ? info.formats
      : info.url
        ? [
            {
              format_id: "default",
              url: info.url,
              ext: info.ext,
              vcodec: info.vcodec,
              acodec: info.acodec,
              width: info.width ?? null,
              height: info.height ?? null,
              fps: info.fps ?? null,
              protocol: info.protocol,
              filesize: info.filesize ?? null,
              filesize_approx: info.filesize_approx ?? null,
              tbr: info.tbr ?? null,
            },
          ]
        : [];

  const rawFormats = rawList.filter(
    (f) => f.format_id && f.ext !== "mhtml" && f.protocol !== "mhtml"
  );

  const audioOnlyExts = new Set(["m4a", "webm", "mp3", "opus", "ogg", "aac", "wav", "flac"]);
  const pureAudioExts = new Set(["m4a", "mp3", "opus", "ogg", "aac", "wav", "flac"]);

  const audioStreams = rawFormats.filter((f) => {
    if (f.format_id?.endsWith("-drc")) return false;
    const hasVideo = Boolean(
      (f.vcodec && f.vcodec !== "none") ||
        (f.video_ext && f.video_ext !== "none") ||
        (typeof f.height === "number" && f.height > 0)
    );
    if (hasVideo) return false;
    if (f.acodec === "none") return false;
    const ext = (f.ext || "").toLowerCase();
    const hasExplicitAudio = Boolean(
      (f.acodec && f.acodec !== "none") ||
        (f.audio_ext && f.audio_ext !== "none") ||
        pureAudioExts.has(ext)
    );
    if (!hasExplicitAudio) return false;
    return audioOnlyExts.has(ext) || (ext === "mp4" && f.vcodec === "none");
  });

  const bestAudioM4a = audioStreams
    .filter((a) => a.ext === "m4a" || a.acodec?.includes("mp4a"))
    .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];

  const bestAudioWebm = audioStreams
    .filter((a) => a.ext === "webm" || a.acodec?.includes("opus") || a.acodec?.includes("vorbis"))
    .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];

  const bestAudioAny = [...audioStreams].sort(
    (a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0)
  )[0];

  const videoFormats: VideoFormatOption[] = [];
  if (allowVideo) {
    const seenKeys = new Set<string>();
    const rawVideo = rawFormats.filter((f) => {
      const note = (f.format_note || "").toLowerCase();
      if (note.includes("storyboard")) return false;
      if (typeof f.height === "number" && f.height > 0 && f.height < 100) return false;
      if (f.vcodec === "none" || f.video_ext === "none") return false;
      const hasVideoCodec = Boolean(f.vcodec && f.vcodec !== "none");
      const hasVideoExt = Boolean(f.video_ext && f.video_ext !== "none");
      const hasVideoDims = typeof f.height === "number" && f.height >= 100;
      const container = normalizeVideoContainer(f.ext);
      const isUntaggedMuxedVideo =
        (container === "mp4" || container === "mov" || container === "mkv") &&
        !f.vcodec &&
        !audioOnlyExts.has((f.ext || "").toLowerCase());
      return (hasVideoCodec || hasVideoExt || hasVideoDims || isUntaggedMuxedVideo) && container !== "unknown";
    });

    // Sort descending by height, then HD vs SD tags, then HTTPS over m3u8, then MP4/H264 preference
    rawVideo.sort((a, b) => {
      const hDiff = (b.height || 0) - (a.height || 0);
      if (hDiff !== 0) return hDiff;
      const aTag = (a.format_id || "").toLowerCase();
      const bTag = (b.format_id || "").toLowerCase();
      const aTagRank = aTag === "hd" ? 2 : aTag === "sd" ? 1 : 0;
      const bTagRank = bTag === "hd" ? 2 : bTag === "sd" ? 1 : 0;
      if (bTagRank !== aTagRank) return bTagRank - aTagRank;
      const aProto = a.protocol === "https" || a.protocol === "http" ? 2 : 0;
      const bProto = b.protocol === "https" || b.protocol === "http" ? 2 : 0;
      if (bProto !== aProto) return bProto - aProto;
      const aHasAudio = a.acodec && a.acodec !== "none" ? 1 : 0;
      const bHasAudio = b.acodec && b.acodec !== "none" ? 1 : 0;
      const aCodecBonus = a.vcodec?.startsWith("avc1") ? 2 : 0;
      const bCodecBonus = b.vcodec?.startsWith("avc1") ? 2 : 0;
      const aScore = (a.ext === "mp4" ? 2 : 0) + aHasAudio + aCodecBonus;
      const bScore = (b.ext === "mp4" ? 2 : 0) + bHasAudio + bCodecBonus;
      if (bScore !== aScore) return bScore - aScore;
      const fpsDiff = (b.fps || 0) - (a.fps || 0);
      if (fpsDiff !== 0) return fpsDiff;
      return (resolveFormatBitrateKbps(b) || 0) - (resolveFormatBitrateKbps(a) || 0);
    });

    for (const f of rawVideo) {
      const height = typeof f.height === "number" && f.height > 0 ? f.height : null;
      const container = normalizeVideoContainer(f.ext);
      if (container === "unknown") continue;

      const isUnknownProgressiveMuxed =
        !f.vcodec &&
        !f.acodec &&
        f.audio_ext !== "none" &&
        (container === "mp4" || container === "webm" || container === "mov");
      const hasAudio = Boolean(f.acodec && f.acodec !== "none") || isUnknownProgressiveMuxed;
      const matchedAudio = hasAudio
        ? null
        : container === "mp4"
          ? bestAudioM4a || bestAudioAny || null
          : container === "webm"
            ? bestAudioWebm || bestAudioAny || null
            : bestAudioAny || null;

      const dedupeKey = `${height ?? f.format_id ?? "auto"}-${container}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const vSize = resolveFormatSize(f, requestedById, duration);
      const aSize = matchedAudio
        ? resolveFormatSize(matchedAudio, requestedById, duration)
        : { bytes: 0, estimated: false };

      let totalSize: number | null = null;
      let isEstimated = false;
      if (vSize.bytes !== null && aSize.bytes !== null) {
        totalSize = vSize.bytes + aSize.bytes;
        isEstimated = vSize.estimated || aSize.estimated;
      } else if (vSize.bytes !== null) {
        totalSize = vSize.bytes;
        isEstimated = true;
      } else if (matchedAudio && aSize.bytes !== null && aSize.bytes > 0) {
        totalSize = null;
        isEstimated = false;
      }

      if (typeof totalSize === "number" && totalSize > config.maxFileSizeBytes) {
        continue;
      }

      const formatId = matchedAudio ? `${f.format_id}+${matchedAudio.format_id}` : f.format_id!;
      const formatTag = (f.format_id || "").toLowerCase();
      const label = height
        ? QUALITY_LABELS[height] || `${height}p`
        : formatTag === "hd"
          ? "HD Quality"
          : formatTag === "sd"
            ? "SD Quality"
            : "Best Quality";
      const rankHeight = height ?? (formatTag === "hd" ? 720 : formatTag === "sd" ? 480 : 360);

      videoFormats.push({
        id: formatId,
        label,
        resolutionHeight: height,
        width: f.width ?? null,
        height,
        container,
        videoCodec: normalizeCodecName(f.vcodec),
        audioCodec:
          f.acodec && f.acodec !== "none"
            ? normalizeCodecName(f.acodec)
            : matchedAudio
              ? normalizeCodecName(matchedAudio.acodec)
              : isUnknownProgressiveMuxed
                ? "AAC"
                : null,
        fps: f.fps ? Math.round(f.fps) : null,
        filesizeBytes: totalSize,
        filesizeEstimated: Boolean(totalSize && isEstimated),
        hasAudio: hasAudio || Boolean(matchedAudio),
        requiresMerge: !hasAudio && Boolean(matchedAudio),
        qualityRank: rankHeight * 10 + (container === "mp4" ? 5 : 1),
      });
    }
  }

  const hasAnyAudioSource =
    Boolean(bestAudioAny) ||
    videoFormats.some((v) => v.hasAudio) ||
    rawFormats.some((f) => Boolean(f.acodec && f.acodec !== "none"));

  const audioFormats: AudioFormatOption[] = [];
  if (allowAudio && hasAnyAudioSource) {
    const sourceAudio = bestAudioAny;
    const sourceBitrate = sourceAudio
      ? Math.round(sourceAudio.abr || resolveFormatBitrateKbps(sourceAudio) || 0) || null
      : null;

    if (sourceAudio?.format_id) {
      const origExt = (sourceAudio.ext || "m4a").toLowerCase();
      const safeOrigContainer: AudioFormatOption["container"] =
        origExt === "m4a" || origExt === "webm" || origExt === "opus" || origExt === "mp3" || origExt === "ogg" || origExt === "aac" || origExt === "flac"
          ? (origExt === "webm" ? "opus" : origExt)
          : "original";

      const resolvedAudioSize = resolveFormatSize(sourceAudio, requestedById, duration);

      audioFormats.push({
        id: `orig:${sourceAudio.format_id}:${origExt}`,
        label: `Original (${origExt.toUpperCase()}${sourceBitrate ? ` · ${sourceBitrate} kbps` : ""})`,
        container: safeOrigContainer,
        codec: normalizeCodecName(sourceAudio.acodec),
        bitrateKbps: sourceBitrate,
        sourceBitrateKbps: sourceBitrate,
        isTranscoded: false,
        filesizeBytes: resolvedAudioSize.bytes,
        filesizeEstimated: resolvedAudioSize.estimated,
      });
    }

    // Only offer transcode bitrates that do not exceed the original source bitrate
    const maxAllowedKbps = sourceBitrate ? Math.min(320, Math.max(96, sourceBitrate)) : 192;
    const candidateBitrates = [320, 256, 192, 128, 96, 64].filter(
      (kbps) => kbps <= maxAllowedKbps
    );
    const chosenBitrates = candidateBitrates.slice(0, 3);
    if (!chosenBitrates.includes(128) && maxAllowedKbps >= 128) {
      chosenBitrates.push(128);
    }

    for (const kbps of chosenBitrates) {
      const estBytes =
        duration && duration > 0 ? Math.round((kbps * 1000 * duration) / 8) : null;
      audioFormats.push({
        id: `mp3:${kbps}`,
        label: `MP3 · ${kbps} kbps`,
        container: "mp3",
        codec: "MP3",
        bitrateKbps: kbps,
        sourceBitrateKbps: sourceBitrate,
        isTranscoded: true,
        filesizeBytes: estBytes,
        filesizeEstimated: estBytes !== null,
      });
    }

    const m4aKbps = Math.min(256, maxAllowedKbps);
    if (sourceAudio?.ext !== "m4a") {
      const estBytes =
        duration && duration > 0 ? Math.round((m4aKbps * 1000 * duration) / 8) : null;
      audioFormats.push({
        id: `m4a:${m4aKbps}`,
        label: `M4A (AAC) · ${m4aKbps} kbps`,
        container: "m4a",
        codec: "AAC",
        bitrateKbps: m4aKbps,
        sourceBitrateKbps: sourceBitrate,
        isTranscoded: true,
        filesizeBytes: estBytes,
        filesizeEstimated: estBytes !== null,
      });
    }

    // WAV uncompressed PCM (estimate ~1411 kbps 16-bit 44.1kHz stereo)
    const wavEstBytes =
      duration && duration > 0 ? Math.round(duration * 176400) : null;
    if (!wavEstBytes || wavEstBytes <= config.maxFileSizeBytes) {
      audioFormats.push({
        id: "wav:pcm",
        label: "WAV (Uncompressed PCM)",
        container: "wav",
        codec: "PCM",
        bitrateKbps: 1411,
        sourceBitrateKbps: sourceBitrate,
        isTranscoded: true,
        filesizeBytes: wavEstBytes,
        filesizeEstimated: wavEstBytes !== null,
      });
    }
  }

  const creator = info.uploader || info.channel || info.artist || info.creator || null;
  const description =
    typeof info.description === "string" && info.description.trim()
      ? info.description.trim().slice(0, 500)
      : null;
  const durationSeconds = duration;

  const mediaType: MediaMetadata["mediaType"] =
    videoFormats.length > 0 && audioFormats.length > 0
      ? "video+audio"
      : videoFormats.length > 0
        ? "video"
        : "audio";

  return {
    id: crypto.randomUUID(),
    providerId,
    providerName,
    sourceUrl,
    normalizedUrl,
    title: (info.title || "Untitled media").trim(),
    creator: creator ? creator.trim() : null,
    description,
    durationSeconds,
    thumbnailUrl: info.thumbnail || null,
    mediaType,
    videoFormats,
    audioFormats,
    warnings: [],
  };
}

function parseProgressLine(line: string): {
  downloadedBytes: number;
  totalBytes: number | null;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  progressPercent: number | null;
} | null {
  // Format: RELAY_PROGRESS|<downloaded>|<total>|<speed>|<eta>
  if (!line.startsWith("RELAY_PROGRESS|")) return null;
  const [, dlRaw, totalRaw, speedRaw, etaRaw] = line.split("|");
  const downloadedBytes = Number.parseFloat(dlRaw);
  const totalParsed = Number.parseFloat(totalRaw);
  const speedParsed = Number.parseFloat(speedRaw);
  const etaParsed = Number.parseFloat(etaRaw);

  if (!Number.isFinite(downloadedBytes)) return null;
  const totalBytes = Number.isFinite(totalParsed) && totalParsed > 0 ? Math.round(totalParsed) : null;
  const speedBytesPerSec =
    Number.isFinite(speedParsed) && speedParsed > 0 ? Math.round(speedParsed) : null;
  const etaSeconds = Number.isFinite(etaParsed) && etaParsed >= 0 ? Math.round(etaParsed) : null;
  const progressPercent =
    totalBytes && totalBytes > 0
      ? Math.min(99, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)))
      : null;

  return {
    downloadedBytes: Math.round(downloadedBytes),
    totalBytes,
    speedBytesPerSec,
    etaSeconds,
    progressPercent,
  };
}

export async function downloadWithYtDlp(
  params: PrepareDownloadParams,
  capability: ProviderCapability
): Promise<PreparedDownloadResult> {
  const { sourceUrl, mediaKind, formatId, videoFormat, audioFormat, outputBasePath, signal, onProgress } =
    params;

  onProgress({
    status: "preparing_media",
    progressPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    speedBytesPerSec: null,
    etaSeconds: null,
  });

  const maxSizeMb = `${Math.floor(config.maxFileSizeBytes / (1024 * 1024))}M`;
  const outputTemplate = `${outputBasePath}.%(ext)s`;
  const args: string[] = [
    "--no-playlist",
    "--no-warnings",
    "--newline",
    "--js-runtimes",
    "node",
    "--remote-components",
    "ejs:github",
    "--max-filesize",
    maxSizeMb,
    "--progress-template",
    "download:RELAY_PROGRESS|%(progress.downloaded_bytes)s|%(progress.total_bytes|progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
  ];

  let expectedExtension = "mp4";
  let expectedMime = "video/mp4";

  if (mediaKind === "video") {
    const ext = videoFormat?.container && videoFormat.container !== "unknown" ? videoFormat.container : "mp4";
    expectedExtension = assertSafeExtension(ext);
    expectedMime =
      expectedExtension === "webm"
        ? "video/webm"
        : expectedExtension === "mov"
          ? "video/quicktime"
          : expectedExtension === "mkv"
            ? "video/x-matroska"
            : "video/mp4";

    if (!/^[a-zA-Z0-9_+.-]+$/.test(formatId)) {
      throw new AppError("FORMAT_UNAVAILABLE", "Invalid video format identifier.", 400, capability);
    }

    args.push("-f", formatId);
    if (videoFormat?.requiresMerge) {
      args.push("--merge-output-format", expectedExtension);
    }
  } else {
    if (formatId.startsWith("orig:")) {
      const [, rawId, rawExt] = formatId.split(":");
      if (!rawId || !/^[a-zA-Z0-9_.-]+$/.test(rawId)) {
        throw new AppError("FORMAT_UNAVAILABLE", "Invalid audio format identifier.", 400, capability);
      }
      expectedExtension = assertSafeExtension(rawExt === "webm" ? "webm" : rawExt || "m4a");
      expectedMime =
        expectedExtension === "m4a"
          ? "audio/mp4"
          : expectedExtension === "mp3"
            ? "audio/mpeg"
            : expectedExtension === "ogg"
              ? "audio/ogg"
              : "audio/webm";
      args.push("-f", rawId);
    } else {
      const [targetCodec, targetBitrate] = formatId.split(":");
      const safeCodec = assertSafeExtension(targetCodec || "mp3");
      expectedExtension = safeCodec;
      expectedMime =
        safeCodec === "mp3"
          ? "audio/mpeg"
          : safeCodec === "m4a"
            ? "audio/mp4"
            : safeCodec === "wav"
              ? "audio/wav"
              : "audio/aac";

      args.push("-f", "bestaudio/best", "-x", "--audio-format", safeCodec);
      if (safeCodec !== "wav" && targetBitrate && /^\d{2,3}$/.test(targetBitrate)) {
        args.push("--audio-quality", `${targetBitrate}K`);
      } else if (audioFormat?.bitrateKbps && safeCodec !== "wav") {
        args.push("--audio-quality", `${audioFormat.bitrateKbps}K`);
      }
    }
  }

  args.push("-o", outputTemplate, "--", sourceUrl);

  const runDownload = (downloadArgs: string[]) =>
    runSafeBinary("yt-dlp", downloadArgs, {
      timeoutMs: config.processTimeoutMs,
      signal,
      onStdoutLine: (line) => {
        const parsed = parseProgressLine(line);
        if (parsed) {
          onProgress({
            status: "processing",
            ...parsed,
          });
        }
      },
    });

  let result = await runDownload(args);

  if (result.exitCode !== 0) {
    const mappedErr = mapYtDlpError(result.stderr, capability, result.exitCode);
    const normDiag = (mappedErr.diagnosticDetail || "")
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'");
    const canRetryDownload =
      capability.id === "youtube" &&
      !signal.aborted &&
      mappedErr.code !== "RATE_LIMITED" &&
      mappedErr.code !== "BOT_CHALLENGE" &&
      (mappedErr.code === "EXTRACTION_FAILED" ||
        mappedErr.code === "ACCESS_RESTRICTED" ||
        (mappedErr.code === "VIDEO_UNAVAILABLE" &&
          normDiag.includes("content isn't available")));

    if (canRetryDownload) {
      logger.info("Retrying YouTube download with fallback player clients", {
        stage: "ytdlp_youtube_download_fallback",
        provider: capability.id,
        reason: mappedErr.code,
      });
      const fallbackDownloadArgs = [
        ...args.filter((a) => a !== "--remote-components" && a !== "ejs:github"),
      ];
      const dashDashIdx = fallbackDownloadArgs.indexOf("--");
      fallbackDownloadArgs.splice(
        dashDashIdx >= 0 ? dashDashIdx : fallbackDownloadArgs.length,
        0,
        "--extractor-args",
        "youtube:player_client=android_vr,tv_simply,default"
      );
      result = await runDownload(fallbackDownloadArgs);
      if (result.exitCode !== 0) {
        throw mapYtDlpError(result.stderr, capability, result.exitCode);
      }
    } else {
      throw mappedErr;
    }
  }

  // Locate the generated file safely inside config.tempDir
  const baseName = path.basename(outputBasePath);
  const dirEntries = await fsp.readdir(config.tempDir);
  const matched = dirEntries.find((entry) => entry.startsWith(`${baseName}.`) && !entry.endsWith(".part"));
  if (!matched) {
    throw new AppError(
      "PROCESSING_FAILED",
      "Media processing finished, but the output file was not produced.",
      500,
      capability
    );
  }

  const finalPath = path.join(config.tempDir, matched);
  const verifiedSize = await validateDownloadedMediaFile(finalPath, capability);

  const actualExt = path.extname(matched).replace(/^\./, "").toLowerCase() || expectedExtension;
  const safeActualExt = assertSafeExtension(actualExt);

  return {
    filePath: finalPath,
    extension: safeActualExt,
    mimeType:
      safeActualExt === "mp4"
        ? "video/mp4"
        : safeActualExt === "webm"
          ? mediaKind === "audio"
            ? "audio/webm"
            : "video/webm"
          : safeActualExt === "mov"
            ? "video/quicktime"
            : safeActualExt === "mp3"
              ? "audio/mpeg"
              : safeActualExt === "m4a"
                ? "audio/mp4"
                : safeActualExt === "wav"
                  ? "audio/wav"
                  : expectedMime,
    fileSizeBytes: verifiedSize,
  };
}
