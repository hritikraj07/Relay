import crypto from "node:crypto";
import path from "node:path";
import type {
  AudioFormatOption,
  MediaMetadata,
  ResolvedMediaReference,
  VideoFormatOption,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { safeFetch } from "../security/ssrf.js";
import { parseDurationSeconds } from "../utils/duration.js";
import { AppError } from "../utils/errors.js";
import { assertSafeExtension } from "../utils/filename.js";
import { runSafeBinary } from "../utils/mediaTools.js";
import {
  streamHttpMediaToFile,
  transcodeFileAudioWithFfmpeg,
} from "../utils/streamDownload.js";
import type { MediaProvider, PrepareDownloadParams, PreparedDownloadResult } from "./types.js";

const DIRECT_VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
const DIRECT_AUDIO_EXTS = new Set(["mp3", "m4a", "wav", "aac", "ogg", "opus", "flac"]);

const MIME_TO_EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-m4v": "m4v",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/webm": "webm",
  "audio/flac": "flac",
};

function getUrlExtension(url: URL): string | null {
  const ext = path.posix.extname(url.pathname).toLowerCase().replace(/^\./, "");
  return ext || null;
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  bit_rate?: string;
}

interface ProbeOutput {
  format?: {
    duration?: string;
    size?: string;
    bit_rate?: string;
  };
  streams?: ProbeStream[];
}

function parseFps(rate: string | undefined): number | null {
  if (!rate || !rate.includes("/")) return null;
  const [numStr, denStr] = rate.split("/");
  const num = Number.parseFloat(numStr);
  const den = Number.parseFloat(denStr);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  const fps = Math.round(num / den);
  return fps > 0 && fps <= 240 ? fps : null;
}

export const directMediaProvider: MediaProvider = {
  capability: {
    id: "direct-media",
    name: "Direct Media URL",
    urlPatterns: ["*.mp4", "*.webm", "*.mov", "*.mp3", "*.m4a", "*.wav", "*.aac", "*.ogg", "*.flac"],
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: ["video", "audio"],
    metadataSupported: true,
    downloadPermitted: true,
    audioExtractionPermitted: true,
    qualitySelectionAvailable: true,
    authRequired: "none",
    downloadMethods: [
      "SSRF-validated HTTPS stream",
      "FFprobe stream inspection",
      "FFmpeg audio extraction & transcoding",
    ],
    restrictions:
      "Supports publicly accessible direct video/audio URLs over HTTP/HTTPS within configured size and duration limits.",
  },

  canHandle(url: URL): boolean {
    const ext = getUrlExtension(url);
    return Boolean(ext && (DIRECT_VIDEO_EXTS.has(ext) || DIRECT_AUDIO_EXTS.has(ext)));
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    const parsed = new URL(ref.canonicalUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError("INVALID_URL", "Only HTTP and HTTPS direct media URLs are supported.", 400, this.capability, {
        resolution: ref,
      });
    }
  },

  async getMetadata(ref: ResolvedMediaReference, signal?: AbortSignal): Promise<MediaMetadata> {
    const { response: headRes, finalUrl } = await safeFetch(ref.canonicalUrl, {
      method: "HEAD",
      timeoutMs: config.metadataTimeoutMs,
      signal,
    });

    let effectiveRes = headRes;
    if (
      headRes.status === 400 ||
      headRes.status === 403 ||
      headRes.status === 405 ||
      headRes.status === 501
    ) {
      await headRes.body?.cancel().catch(() => {});
      const rangeGet = await safeFetch(finalUrl, {
        method: "GET",
        headers: { Range: "bytes=0-1" },
        timeoutMs: config.metadataTimeoutMs,
        signal,
      });
      await rangeGet.response.body?.cancel().catch(() => {});
      effectiveRes = rangeGet.response;
    }

    if (!effectiveRes.ok) {
      if (effectiveRes.status === 401 || effectiveRes.status === 403) {
        throw new AppError(
          "ACCESS_RESTRICTED",
          `The direct media host denied access (HTTP ${effectiveRes.status}).`,
          effectiveRes.status,
          this.capability,
          {
            stage: "direct_media_head",
            diagnosticDetail: `Direct media URL returned HTTP ${effectiveRes.status}.`,
          }
        );
      }
      if (effectiveRes.status >= 500) {
        throw new AppError(
          "PROVIDER_UNAVAILABLE",
          `The direct media host returned a temporary server error (HTTP ${effectiveRes.status}).`,
          503,
          this.capability,
          {
            stage: "direct_media_head",
            diagnosticDetail: `Direct media URL returned HTTP ${effectiveRes.status}.`,
          }
        );
      }
      throw new AppError(
        "NO_DOWNLOADABLE_MEDIA",
        "The direct media URL could not be found or contains no downloadable stream.",
        404,
        this.capability,
        {
          stage: "direct_media_head",
          diagnosticDetail: `Direct media URL returned HTTP ${effectiveRes.status}.`,
        }
      );
    }

    const contentType = (effectiveRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const contentLengthHeader = effectiveRes.headers.get("content-length");
    const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : null;
    const validSize = contentLength && Number.isFinite(contentLength) ? contentLength : null;

    if (validSize && validSize > config.maxFileSizeBytes) {
      throw new AppError(
        "FILE_TOO_LARGE",
        `File size exceeds the maximum allowed limit of ${Math.round(config.maxFileSizeBytes / (1024 * 1024))} MB.`,
        413,
        this.capability
      );
    }

    const extFromMime = MIME_TO_EXT[contentType];
    const extFromUrl = getUrlExtension(new URL(finalUrl));
    const resolvedExt = extFromMime || extFromUrl;

    if (!resolvedExt || (!DIRECT_VIDEO_EXTS.has(resolvedExt) && !DIRECT_AUDIO_EXTS.has(resolvedExt))) {
      if (!contentType.startsWith("video/") && !contentType.startsWith("audio/")) {
        throw new AppError(
          "UNSUPPORTED_PLATFORM",
          "The URL does not point to a supported video or audio file.",
          400,
          this.capability
        );
      }
    }

    const finalExt = resolvedExt || (contentType.startsWith("audio/") ? "mp3" : "mp4");
    const isAudioOnly = DIRECT_AUDIO_EXTS.has(finalExt) || contentType.startsWith("audio/");

    // Probe stream metadata safely via ffprobe on the validated finalUrl
    let durationSeconds: number | null = null;
    let videoStream: ProbeStream | undefined;
    let audioStream: ProbeStream | undefined;
    let probedSize: number | null = validSize;

    try {
      const probe = await runSafeBinary(
        "ffprobe",
        [
          "-v",
          "quiet",
          "-analyzeduration",
          "2000000",
          "-probesize",
          "1048576",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          finalUrl,
        ],
        { timeoutMs: 8000, signal }
      );
      if (probe.exitCode === 0 && probe.stdout.trim()) {
        const data = JSON.parse(probe.stdout) as ProbeOutput & {
          streams?: Array<ProbeStream & { duration?: string }>;
        };
        const fmtDuration = parseDurationSeconds(data.format?.duration);
        if (fmtDuration !== null) {
          durationSeconds = fmtDuration;
        } else {
          for (const st of data.streams || []) {
            const stDuration = parseDurationSeconds(st.duration);
            if (stDuration !== null) {
              durationSeconds = stDuration;
              break;
            }
          }
        }
        if (!probedSize && data.format?.size) {
          const s = Number.parseInt(data.format.size, 10);
          if (Number.isFinite(s) && s > 0) probedSize = s;
        }
        videoStream = data.streams?.find((s) => s.codec_type === "video");
        audioStream = data.streams?.find((s) => s.codec_type === "audio");
      }
    } catch {
      // Fallback gracefully when remote server disallows byte-range probing
    }

    if (durationSeconds && durationSeconds > config.maxDurationSeconds) {
      throw new AppError(
        "DURATION_EXCEEDED",
        `Media exceeds the maximum allowed duration of ${Math.round(config.maxDurationSeconds / 60)} minutes.`,
        400,
        this.capability
      );
    }

    const rawFilename = decodeURIComponent(path.posix.basename(new URL(finalUrl).pathname) || "");
    const cleanTitle = rawFilename.replace(/\.[^.]+$/, "") || "Direct media file";

    const videoFormats: VideoFormatOption[] = [];
    const audioFormats: AudioFormatOption[] = [];

    if (!isAudioOnly) {
      const container =
        finalExt === "webm" ? "webm" : finalExt === "mov" ? "mov" : "mp4";
      const height = videoStream?.height ?? null;
      videoFormats.push({
        id: `orig:${finalExt}`,
        label: height ? `${height}p (${container.toUpperCase()})` : `Original (${container.toUpperCase()})`,
        resolutionHeight: height,
        width: videoStream?.width ?? null,
        height,
        container,
        videoCodec: videoStream?.codec_name ? videoStream.codec_name.toUpperCase() : null,
        audioCodec: audioStream?.codec_name ? audioStream.codec_name.toUpperCase() : null,
        fps: parseFps(videoStream?.avg_frame_rate),
        filesizeBytes: probedSize,
        filesizeEstimated: false,
        hasAudio: Boolean(audioStream) || !videoStream,
        requiresMerge: false,
        qualityRank: (height || 720) * 10,
      });
    }

    const sourceBitrate = audioStream?.bit_rate
      ? Math.round(Number.parseInt(audioStream.bit_rate, 10) / 1000)
      : null;

    if (isAudioOnly) {
      audioFormats.push({
        id: `orig:${finalExt}`,
        label: `Original (${finalExt.toUpperCase()}${sourceBitrate ? ` · ${sourceBitrate} kbps` : ""})`,
        container: DIRECT_AUDIO_EXTS.has(finalExt)
          ? (finalExt as AudioFormatOption["container"])
          : "original",
        codec: audioStream?.codec_name ? audioStream.codec_name.toUpperCase() : finalExt.toUpperCase(),
        bitrateKbps: sourceBitrate,
        sourceBitrateKbps: sourceBitrate,
        isTranscoded: false,
        filesizeBytes: probedSize,
        filesizeEstimated: false,
      });
    }

    if (audioStream || isAudioOnly || !videoStream) {
      const maxKbps = sourceBitrate ? Math.min(320, Math.max(96, sourceBitrate)) : 192;
      for (const kbps of [192, 128].filter((b) => b <= maxKbps)) {
        if (finalExt === "mp3" && kbps === sourceBitrate) continue;
        audioFormats.push({
          id: `transcode:mp3:${kbps}`,
          label: `MP3 · ${kbps} kbps`,
          container: "mp3",
          codec: "MP3",
          bitrateKbps: kbps,
          sourceBitrateKbps: sourceBitrate,
          isTranscoded: true,
          filesizeBytes: durationSeconds ? Math.round((kbps * 1000 * durationSeconds) / 8) : null,
          filesizeEstimated: Boolean(durationSeconds),
        });
      }
      if (finalExt !== "m4a") {
        audioFormats.push({
          id: `transcode:m4a:${Math.min(192, maxKbps)}`,
          label: `M4A (AAC) · ${Math.min(192, maxKbps)} kbps`,
          container: "m4a",
          codec: "AAC",
          bitrateKbps: Math.min(192, maxKbps),
          sourceBitrateKbps: sourceBitrate,
          isTranscoded: true,
          filesizeBytes: durationSeconds
            ? Math.round((Math.min(192, maxKbps) * 1000 * durationSeconds) / 8)
            : null,
          filesizeEstimated: Boolean(durationSeconds),
        });
      }
      if (finalExt !== "wav") {
        audioFormats.push({
          id: "transcode:wav:pcm",
          label: "WAV (Uncompressed PCM)",
          container: "wav",
          codec: "PCM",
          bitrateKbps: 1411,
          sourceBitrateKbps: sourceBitrate,
          isTranscoded: true,
          filesizeBytes: durationSeconds ? Math.round(durationSeconds * 176400) : null,
          filesizeEstimated: Boolean(durationSeconds),
        });
      }
    }

    return {
      id: crypto.randomUUID(),
      providerId: "direct-media",
      providerName: "Direct Media URL",
      sourceUrl: ref.originalUrl,
      normalizedUrl: finalUrl,
      title: cleanTitle,
      creator: new URL(finalUrl).hostname.replace(/^www\./, ""),
      durationSeconds,
      thumbnailUrl: null,
      mediaType:
        videoFormats.length > 0 && audioFormats.length > 0
          ? "video+audio"
          : videoFormats.length > 0
            ? "video"
            : "audio",
      videoFormats,
      audioFormats,
      warnings: [],
    };
  },

  async prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult> {
    const { normalizedUrl, formatId, outputBasePath, signal, onProgress } = params;

    onProgress({
      status: "preparing_media",
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSec: null,
      etaSeconds: null,
    });

    const isTranscode = formatId.startsWith("transcode:");
    const origExtRaw = formatId.startsWith("orig:")
      ? formatId.slice(5)
      : getUrlExtension(new URL(normalizedUrl)) || "mp4";
    const safeOrigExt = assertSafeExtension(origExtRaw);

    const rawPath = isTranscode
      ? `${outputBasePath}.source.${safeOrigExt}`
      : `${outputBasePath}.${safeOrigExt}`;

    const { bytesWritten, contentType } = await streamHttpMediaToFile({
      url: normalizedUrl,
      destPath: rawPath,
      capability: this.capability,
      signal,
      progressCapPercent: isTranscode ? 80 : 99,
      onProgress,
    });

    let finalPath = rawPath;
    let finalExt = assertSafeExtension(MIME_TO_EXT[contentType] || safeOrigExt);
    let finalSize = bytesWritten;

    if (!isTranscode && finalExt !== safeOrigExt) {
      // Rename to match verified MIME extension if server served an extensionless URL
      finalExt = safeOrigExt;
    }

    if (isTranscode) {
      const [, targetExtRaw, bitrateRaw] = formatId.split(":");
      finalExt = assertSafeExtension(targetExtRaw || "mp3");
      finalPath = `${outputBasePath}.${finalExt}`;
      const bitrateKbps =
        finalExt !== "wav" && bitrateRaw && /^\d{2,3}$/.test(bitrateRaw)
          ? `${bitrateRaw}k`
          : undefined;
      finalSize = await transcodeFileAudioWithFfmpeg({
        sourcePath: rawPath,
        destPath: finalPath,
        targetExt: finalExt,
        bitrateKbps,
        capability: this.capability,
        signal,
      });
    }

    return {
      filePath: finalPath,
      extension: finalExt,
      mimeType:
        finalExt === "mp3"
          ? "audio/mpeg"
          : finalExt === "m4a"
            ? "audio/mp4"
            : finalExt === "wav"
              ? "audio/wav"
              : finalExt === "webm"
                ? "video/webm"
                : finalExt === "mov"
                  ? "video/quicktime"
                  : "video/mp4",
      fileSizeBytes: finalSize,
    };
  },
};
