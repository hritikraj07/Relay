import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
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
import type { MediaProvider, PrepareDownloadParams, PreparedDownloadResult } from "./types.js";

interface ArchiveFileEntry {
  name?: string;
  source?: string;
  format?: string;
  size?: string;
  length?: string;
  height?: string;
  width?: string;
  bitrate?: string;
}

interface ArchiveMetadataResponse {
  metadata?: {
    identifier?: string;
    title?: string | string[];
    creator?: string | string[];
    mediatype?: string;
  };
  files?: ArchiveFileEntry[];
}

function extractArchiveIdentifier(url: URL): string | null {
  const match = url.pathname.match(/^\/(?:details|download)\/([^/?#]+)/i);
  return match ? decodeURIComponent(match[1]) : null;
}

function buildArchiveDownloadUrl(identifier: string, fileName: string): string {
  const encodedFile = fileName
    .split("/")
    .filter((seg) => seg.length > 0 && seg !== "." && seg !== "..")
    .map(encodeURIComponent)
    .join("/");
  return `https://archive.org/download/${encodeURIComponent(identifier)}/${encodedFile}`;
}

export const archiveOrgProvider: MediaProvider = {
  capability: {
    id: "archive-org",
    name: "Internet Archive",
    urlPatterns: ["archive.org/details/*", "archive.org/download/*"],
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: ["video", "audio"],
    metadataSupported: true,
    downloadPermitted: true,
    audioExtractionPermitted: true,
    qualitySelectionAvailable: true,
    authRequired: "none",
    downloadMethods: ["Official Internet Archive Metadata API", "Direct HTTPS stream", "FFmpeg audio extraction"],
    restrictions: "Supports public non-restricted Internet Archive items within configured size limits.",
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return host === "archive.org" && extractArchiveIdentifier(url) !== null;
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    if (!ref.identifiers.identifier) {
      throw new AppError("UNSUPPORTED_URL_FORMAT", "Invalid Internet Archive item URL.", 400, this.capability, {
        resolution: ref,
      });
    }
  },

  async getMetadata(ref: ResolvedMediaReference, signal?: AbortSignal): Promise<MediaMetadata> {
    const identifier = ref.identifiers.identifier || extractArchiveIdentifier(new URL(ref.canonicalUrl));
    if (!identifier) {
      throw new AppError("UNSUPPORTED_URL_FORMAT", "Invalid Internet Archive item URL.", 400, this.capability, {
        resolution: ref,
      });
    }

    const apiUrl = `https://archive.org/metadata/${encodeURIComponent(identifier)}`;
    const { response } = await safeFetch(apiUrl, {
      timeoutMs: config.metadataTimeoutMs,
      signal,
    });

    if (!response.ok) {
      throw new AppError(
        "MEDIA_UNAVAILABLE",
        "Could not retrieve metadata from Internet Archive.",
        response.status === 404 ? 404 : 502,
        this.capability
      );
    }

    const data = (await response.json()) as ArchiveMetadataResponse;
    if (!data.metadata || !data.files || data.files.length === 0) {
      throw new AppError(
        "MEDIA_UNAVAILABLE",
        "No downloadable files found for this Internet Archive item.",
        404,
        this.capability
      );
    }

    const rawTitle = Array.isArray(data.metadata.title)
      ? data.metadata.title[0]
      : data.metadata.title;
    const rawCreator = Array.isArray(data.metadata.creator)
      ? data.metadata.creator[0]
      : data.metadata.creator;

    const videoFormats: VideoFormatOption[] = [];
    const audioFormats: AudioFormatOption[] = [];
    let durationSeconds: number | null = null;
    let thumbnailUrl: string | null = null;

    for (const file of data.files) {
      if (!file.name) continue;
      const lower = file.name.toLowerCase();
      const sizeNum = file.size ? Number.parseInt(file.size, 10) : null;
      const validSize = sizeNum && Number.isFinite(sizeNum) ? sizeNum : null;
      const parsedLen = parseDurationSeconds(file.length);
      if (parsedLen !== null && durationSeconds === null) {
        durationSeconds = parsedLen;
      }

      if (!thumbnailUrl && (lower.endsWith(".jpg") || lower.endsWith(".png"))) {
        if (!lower.includes("_thumb") || lower.endsWith("__ia_thumb.jpg")) {
          thumbnailUrl = buildArchiveDownloadUrl(identifier, file.name);
        }
      }

      if (validSize && validSize > config.maxFileSizeBytes) continue;

      if (lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov")) {
        const ext = lower.endsWith(".webm") ? "webm" : lower.endsWith(".mov") ? "mov" : "mp4";
        const height = file.height ? Number.parseInt(file.height, 10) : null;
        const width = file.width ? Number.parseInt(file.width, 10) : null;
        const validHeight = height && Number.isFinite(height) ? height : null;
        const directUrl = buildArchiveDownloadUrl(identifier, file.name);

        videoFormats.push({
          id: `file:${directUrl}`,
          label: validHeight ? `${validHeight}p` : file.format || ext.toUpperCase(),
          resolutionHeight: validHeight,
          width: width && Number.isFinite(width) ? width : null,
          height: validHeight,
          container: ext,
          videoCodec: ext === "mp4" ? "H.264" : ext === "webm" ? "VP9" : null,
          audioCodec: null,
          fps: null,
          filesizeBytes: validSize,
          filesizeEstimated: false,
          hasAudio: true,
          requiresMerge: false,
          qualityRank: (validHeight || 480) * 10 + (ext === "mp4" ? 5 : 1),
        });
      } else if (
        lower.endsWith(".mp3") ||
        lower.endsWith(".m4a") ||
        lower.endsWith(".ogg") ||
        lower.endsWith(".flac") ||
        lower.endsWith(".wav")
      ) {
        const ext = lower.split(".").pop() as AudioFormatOption["container"];
        const bitrate = file.bitrate ? Math.round(Number.parseFloat(file.bitrate)) : null;
        const directUrl = buildArchiveDownloadUrl(identifier, file.name);
        audioFormats.push({
          id: `file:${directUrl}`,
          label: `${ext.toUpperCase()}${bitrate ? ` · ${bitrate} kbps` : ""}`,
          container: ext,
          codec: ext.toUpperCase(),
          bitrateKbps: bitrate && Number.isFinite(bitrate) ? bitrate : null,
          sourceBitrateKbps: bitrate && Number.isFinite(bitrate) ? bitrate : null,
          isTranscoded: false,
          filesizeBytes: validSize,
          filesizeEstimated: false,
        });
      }
    }

    videoFormats.sort((a, b) => b.qualityRank - a.qualityRank);

    if (videoFormats.length === 0 && audioFormats.length === 0) {
      throw new AppError("NO_FORMATS", "No downloadable formats are available.", 404, this.capability);
    }

    // If item has video but no standalone audio file, offer honest FFmpeg extraction from best MP4
    if (videoFormats.length > 0 && audioFormats.length === 0) {
      const bestVideo = videoFormats[0];
      const videoUrl = bestVideo.id.replace(/^file:/, "");
      audioFormats.push(
        {
          id: `extract:mp3:192:${videoUrl}`,
          label: "MP3 · 192 kbps (extracted)",
          container: "mp3",
          codec: "MP3",
          bitrateKbps: 192,
          sourceBitrateKbps: null,
          isTranscoded: true,
          filesizeBytes: durationSeconds ? Math.round((192 * 1000 * durationSeconds) / 8) : null,
          filesizeEstimated: Boolean(durationSeconds),
        },
        {
          id: `extract:m4a:192:${videoUrl}`,
          label: "M4A · 192 kbps (extracted)",
          container: "m4a",
          codec: "AAC",
          bitrateKbps: 192,
          sourceBitrateKbps: null,
          isTranscoded: true,
          filesizeBytes: durationSeconds ? Math.round((192 * 1000 * durationSeconds) / 8) : null,
          filesizeEstimated: Boolean(durationSeconds),
        }
      );
    }

    return {
      id: crypto.randomUUID(),
      providerId: "archive-org",
      providerName: "Internet Archive",
      sourceUrl: ref.originalUrl,
      normalizedUrl: ref.canonicalUrl,
      title: (rawTitle || identifier).trim(),
      creator: rawCreator ? rawCreator.trim() : null,
      durationSeconds,
      thumbnailUrl,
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
    const { formatId, outputBasePath, signal, onProgress } = params;

    const isExtract = formatId.startsWith("extract:");
    let targetUrl: string;
    let targetExt: string;
    let extractBitrate = "192k";

    if (isExtract) {
      const parts = formatId.split(":");
      targetExt = assertSafeExtension(parts[1] || "mp3");
      extractBitrate = `${parts[2] || "192"}k`;
      targetUrl = parts.slice(3).join(":");
    } else if (formatId.startsWith("file:")) {
      targetUrl = formatId.slice(5);
      const urlPath = new URL(targetUrl).pathname;
      const ext = urlPath.split(".").pop()?.toLowerCase() || "mp4";
      targetExt = assertSafeExtension(ext);
    } else {
      throw new AppError("FORMAT_UNAVAILABLE", "Selected format is invalid.", 400, this.capability);
    }

    onProgress({
      status: "preparing_media",
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSec: null,
      etaSeconds: null,
    });

    const { response } = await safeFetch(targetUrl, {
      timeoutMs: config.processTimeoutMs,
      signal,
    });

    if (!response.ok || !response.body) {
      throw new AppError("MEDIA_UNAVAILABLE", "Failed to download file from Internet Archive.", 502, this.capability);
    }

    const totalHeader = response.headers.get("content-length");
    const totalBytes = totalHeader ? Number.parseInt(totalHeader, 10) : null;
    if (totalBytes && totalBytes > config.maxFileSizeBytes) {
      await response.body.cancel().catch(() => {});
      throw new AppError("FILE_TOO_LARGE", "Media exceeds the configured maximum file size.", 413, this.capability);
    }

    const rawPath = isExtract ? `${outputBasePath}.source.tmp` : `${outputBasePath}.${targetExt}`;
    let downloadedBytes = 0;
    const startMs = Date.now();
    const reader = response.body.getReader();
    const nodeStream = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          downloadedBytes += value.byteLength;
          if (downloadedBytes > config.maxFileSizeBytes) {
            this.destroy(new AppError("FILE_TOO_LARGE", "Media exceeds the maximum allowed size.", 413));
            return;
          }
          const elapsedSec = Math.max(0.25, (Date.now() - startMs) / 1000);
          const speed = Math.round(downloadedBytes / elapsedSec);
          const pct = totalBytes ? Math.min(isExtract ? 80 : 99, Math.round((downloadedBytes / totalBytes) * (isExtract ? 80 : 100))) : null;
          const eta = totalBytes && speed > 0 ? Math.max(0, Math.round((totalBytes - downloadedBytes) / speed)) : null;
          onProgress({
            status: "processing",
            progressPercent: pct,
            downloadedBytes,
            totalBytes,
            speedBytesPerSec: speed,
            etaSeconds: eta,
          });
          this.push(Buffer.from(value));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error("Stream failed"));
        }
      },
    });

    try {
      await pipeline(nodeStream, fs.createWriteStream(rawPath), { signal });
    } catch (err) {
      await fsp.rm(rawPath, { force: true }).catch(() => {});
      if (signal.aborted) {
        throw new AppError("CANCELLED", "Your download was cancelled.", 499, this.capability);
      }
      throw err;
    }

    let finalPath = rawPath;
    if (isExtract) {
      finalPath = `${outputBasePath}.${targetExt}`;
      const args = ["-y", "-i", rawPath, "-vn", "-b:a", extractBitrate, finalPath];
      const ff = await runSafeBinary("ffmpeg", args, { timeoutMs: config.processTimeoutMs, signal });
      await fsp.rm(rawPath, { force: true }).catch(() => {});
      if (ff.exitCode !== 0) {
        await fsp.rm(finalPath, { force: true }).catch(() => {});
        throw new AppError("PROCESSING_FAILED", "Audio extraction failed.", 500, this.capability);
      }
    }

    const stat = await fsp.stat(finalPath);
    return {
      filePath: finalPath,
      extension: targetExt,
      mimeType: targetExt === "mp3" ? "audio/mpeg" : targetExt === "m4a" ? "audio/mp4" : targetExt === "webm" ? "video/webm" : "video/mp4",
      fileSizeBytes: stat.size,
    };
  },
};
