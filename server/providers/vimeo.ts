import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  AudioFormatOption,
  MediaMetadata,
  ResolvedMediaReference,
  RetrievalMethodAttempt,
  VideoFormatOption,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { safeFetch } from "../security/ssrf.js";
import { AppError, isAppError } from "../utils/errors.js";
import { assertSafeExtension } from "../utils/filename.js";
import { runSafeBinary } from "../utils/mediaTools.js";
import { buildYtDlpMetadata, downloadWithYtDlp, inspectWithYtDlp } from "./ytdlpHelper.js";
import type {
  MediaProvider,
  PrepareDownloadParams,
  PreparedDownloadResult,
  ProviderInspectionResult,
} from "./types.js";

interface VimeoApiFileEntry {
  quality?: string;
  rendition?: string;
  type?: string;
  width?: number;
  height?: number;
  link?: string;
  size?: number;
  fps?: number;
}

interface VimeoApiVideo {
  name?: string;
  duration?: number;
  user?: { name?: string };
  pictures?: { sizes?: Array<{ width?: number; link?: string }> };
  download?: VimeoApiFileEntry[];
  files?: VimeoApiFileEntry[];
}

interface VimeoOembedResponse {
  title?: string;
  author_name?: string;
  thumbnail_url?: string;
  duration?: number;
}

async function fetchVimeoOembed(
  normalizedUrl: string,
  signal?: AbortSignal
): Promise<VimeoOembedResponse | null> {
  try {
    const oembedUrl = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(normalizedUrl)}`;
    const { response } = await safeFetch(oembedUrl, { timeoutMs: 8000, signal });
    if (!response.ok) return null;
    return (await response.json().catch(() => null)) as VimeoOembedResponse | null;
  } catch {
    return null;
  }
}

export const vimeoProvider: MediaProvider = {
  capability: {
    id: "vimeo",
    name: "Vimeo",
    urlPatterns: [
      "vimeo.com/*",
      "player.vimeo.com/video/*",
      "vimeo.com/channels/*/*",
      "vimeo.com/groups/*/videos/*",
      "vimeo.com/showcase/*",
    ],
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: ["video", "audio"],
    metadataSupported: true,
    downloadPermitted: true,
    audioExtractionPermitted: true,
    qualitySelectionAvailable: true,
    authRequired: "optional_api_key",
    downloadMethods: [
      "Official Vimeo API progressive streams (VIMEO_ACCESS_TOKEN)",
      "Official Vimeo oEmbed preview metadata",
      "Public non-password-protected stream inspection (yt-dlp)",
    ],
    restrictions:
      "Vimeo currently requires login/account tokens for many web videos. Official Vimeo oEmbed provides metadata previews, while authorized API video downloads support tokens via VIMEO_ACCESS_TOKEN.",
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return host === "vimeo.com" || host === "player.vimeo.com";
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    if (ref.urlCategory === "collection") {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "Vimeo showcase and album collection URLs are recognized, but bulk collection downloading is not supported. Open an individual video in the showcase and paste its video URL.",
        400,
        this.capability,
        { resolution: ref }
      );
    }

    if (!ref.identifiers.videoId) {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "Please provide a valid Vimeo video URL.",
        400,
        this.capability,
        { resolution: ref }
      );
    }
  },

  async inspect(
    ref: ResolvedMediaReference,
    signal?: AbortSignal
  ): Promise<ProviderInspectionResult> {
    await this.validate(ref);
    const vimeoId = ref.identifiers.videoId!;
    const normalizedUrl = ref.canonicalUrl;
    const attemptedMethods: RetrievalMethodAttempt[] = [];

    let officialTitle: string | undefined;
    let officialCreator: string | undefined;
    let officialThumb: string | undefined;
    let officialDuration: number | undefined;

    // 1. Official Vimeo REST API when VIMEO_ACCESS_TOKEN is configured
    if (config.vimeoAccessToken) {
      try {
        const { response } = await safeFetch(`https://api.vimeo.com/videos/${vimeoId}`, {
          headers: { Authorization: `Bearer ${config.vimeoAccessToken}` },
          timeoutMs: 8000,
          signal,
        });
        if (response.ok) {
          const data = (await response.json()) as VimeoApiVideo;
          officialTitle = data.name;
          officialCreator = data.user?.name;
          officialDuration =
            typeof data.duration === "number" && data.duration > 0 ? data.duration : undefined;
          const picSizes = data.pictures?.sizes || [];
          officialThumb = picSizes[picSizes.length - 1]?.link;

          const directPool = [...(data.download || []), ...(data.files || [])].filter(
            (f) =>
              Boolean(f.link) &&
              (f.type === "video/mp4" || f.quality === "hd" || f.quality === "sd" || f.quality === "source") &&
              typeof f.height === "number"
          );

          if (directPool.length > 0) {
            directPool.sort((a, b) => (b.height || 0) - (a.height || 0));
            const seenHeights = new Set<number>();
            const videoFormats: VideoFormatOption[] = [];
            for (const f of directPool) {
              const h = f.height!;
              if (seenHeights.has(h)) continue;
              seenHeights.add(h);
              videoFormats.push({
                id: `vimeourl:${f.link!}`,
                label: h >= 2160 ? "2160p 4K" : h >= 1080 ? "1080p Full HD" : h >= 720 ? "720p HD" : `${h}p`,
                resolutionHeight: h,
                width: f.width ?? null,
                height: h,
                container: "mp4",
                videoCodec: "H.264",
                audioCodec: "AAC",
                fps: f.fps ? Math.round(f.fps) : null,
                filesizeBytes: typeof f.size === "number" && f.size > 0 ? f.size : null,
                filesizeEstimated: false,
                hasAudio: true,
                requiresMerge: false,
                qualityRank: h * 10,
              });
            }
            const bestLink = videoFormats[0].id.slice(9);
            const audioFormats: AudioFormatOption[] = [
              {
                id: `vimeoxtract:mp3:192:${bestLink}`,
                label: "MP3 · 192 kbps (extracted)",
                container: "mp3",
                codec: "MP3",
                bitrateKbps: 192,
                sourceBitrateKbps: null,
                isTranscoded: true,
                filesizeBytes: officialDuration ? Math.round((192 * 1000 * officialDuration) / 8) : null,
                filesizeEstimated: Boolean(officialDuration),
              },
            ];
            attemptedMethods.push({
              method: "vimeo_api",
              label: "Official Vimeo API",
              status: "succeeded",
              detail: `Retrieved metadata and ${videoFormats.length} progressive MP4 format(s).`,
            });
            return {
              media: {
                id: crypto.randomUUID(),
                providerId: "vimeo",
                providerName: "Vimeo",
                sourceUrl: ref.originalUrl,
                normalizedUrl,
                title: (officialTitle || `Vimeo video ${vimeoId}`).trim(),
                creator: officialCreator ? officialCreator.trim() : null,
                durationSeconds: officialDuration ?? null,
                thumbnailUrl: officialThumb ?? null,
                mediaType: "video+audio",
                videoFormats,
                audioFormats,
                warnings: [],
              },
              capabilityStatus: {
                urlRecognized: true,
                urlResolved: true,
                metadataAvailable: true,
                formatsAvailable: true,
                downloadPermitted: true,
                authenticationRequired: false,
                accessRestricted: false,
                unsupportedByProvider: false,
                contentTypeLabel: "Vimeo Video",
                stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
                authRequiredFor: null,
                attemptedMethods,
                reason: "Official Vimeo API streams retrieved.",
              },
            };
          }

          attemptedMethods.push({
            method: "vimeo_api",
            label: "Official Vimeo API",
            status: "not_found",
            detail: "Retrieved metadata from Vimeo API, but the token does not include progressive download links.",
          });
        } else {
          attemptedMethods.push({
            method: "vimeo_api",
            label: "Official Vimeo API",
            status: "requires_authentication",
            detail: `Vimeo API returned HTTP ${response.status}.`,
          });
        }
      } catch {
        attemptedMethods.push({
          method: "vimeo_api",
          label: "Official Vimeo API",
          status: "access_restricted",
          detail: "Vimeo API request failed.",
        });
      }
    } else {
      attemptedMethods.push({
        method: "vimeo_api",
        label: "Official Vimeo API",
        status: "missing_credentials",
        detail: "Authorized progressive file retrieval requires VIMEO_ACCESS_TOKEN in .env.",
        missingCredentials: ["VIMEO_ACCESS_TOKEN"],
      });
    }

    // 2. Public yt-dlp stream extraction
    try {
      const info = await inspectWithYtDlp(normalizedUrl, this.capability, signal);
      const media = buildYtDlpMetadata({
        info: {
          ...info,
          title: officialTitle || info.title,
          uploader: officialCreator || info.uploader,
          thumbnail: officialThumb || info.thumbnail,
        },
        providerId: "vimeo",
        providerName: "Vimeo",
        sourceUrl: ref.originalUrl,
        normalizedUrl,
        allowVideo: true,
        allowAudio: true,
      });

      if (media.videoFormats.length === 0 && media.audioFormats.length === 0) {
        throw new AppError(
          "NO_DOWNLOADABLE_MEDIA",
          "No downloadable video or audio streams are available for this Vimeo video.",
          404,
          this.capability,
          { resolution: ref }
        );
      }

      attemptedMethods.push({
        method: "yt_dlp_web",
        label: "Public web stream extraction",
        status: "succeeded",
        detail: `Retrieved ${media.videoFormats.length} video and ${media.audioFormats.length} audio formats.`,
      });

      return {
        media,
        capabilityStatus: {
          urlRecognized: true,
          urlResolved: true,
          metadataAvailable: true,
          formatsAvailable: true,
          downloadPermitted: true,
          authenticationRequired: false,
          accessRestricted: false,
          unsupportedByProvider: false,
          contentTypeLabel: "Vimeo Video",
          stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
          authRequiredFor: null,
          attemptedMethods,
          reason: "Vimeo metadata and formats retrieved.",
        },
      };
    } catch (err) {
      const errMsg = isAppError(err) ? err.message : "Vimeo stream extraction failed.";
      const isAuth = isAppError(err) && err.code === "AUTH_REQUIRED";
      const isTransientFailure =
        isAppError(err) &&
        (err.code === "EXTRACTION_TIMEOUT" ||
          err.code === "TIMEOUT" ||
          err.code === "NETWORK_TIMEOUT" ||
          err.code === "NETWORK_ERROR" ||
          err.code === "PROVIDER_UNAVAILABLE");

      attemptedMethods.push({
        method: "yt_dlp_web",
        label: "Public web stream extraction",
        status: isAuth
          ? "requires_authentication"
          : isTransientFailure
            ? "failed"
            : "access_restricted",
        detail: isAuth
          ? "Vimeo requires an authenticated session or API token to access video streams."
          : errMsg,
      });

      // 3. Official Vimeo oEmbed fallback for legitimate metadata preview (when blocked by auth/access, not network timeout)
      const oembed = isTransientFailure ? null : await fetchVimeoOembed(normalizedUrl, signal);
      if (oembed) {
        const reason =
          "Vimeo provided a preview for this video, but direct stream downloading requires an authorized Vimeo account or API token.";
        attemptedMethods.push({
          method: "vimeo_oembed",
          label: "Official Vimeo oEmbed API",
          status: "succeeded",
          detail: "Retrieved official title, author, duration, and thumbnail preview.",
        });

        return {
          media: {
            id: crypto.randomUUID(),
            providerId: "vimeo",
            providerName: "Vimeo",
            sourceUrl: ref.originalUrl,
            normalizedUrl,
            title: (officialTitle || oembed.title || `Vimeo video ${vimeoId}`).trim(),
            creator: (officialCreator || oembed.author_name || "").trim() || null,
            durationSeconds:
              officialDuration ??
              (typeof oembed.duration === "number" && oembed.duration > 0
                ? Math.round(oembed.duration)
                : null),
            thumbnailUrl: officialThumb || oembed.thumbnail_url || null,
            mediaType: "video",
            videoFormats: [],
            audioFormats: [],
            warnings: [reason],
          },
          capabilityStatus: {
            urlRecognized: true,
            urlResolved: true,
            metadataAvailable: true,
            formatsAvailable: false,
            downloadPermitted: false,
            authenticationRequired: isAuth,
            accessRestricted: true,
            unsupportedByProvider: false,
            contentTypeLabel: "Vimeo Video",
            stages: isAuth
              ? ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "AUTHENTICATION_REQUIRED", "ACCESS_RESTRICTED"]
              : ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "ACCESS_RESTRICTED"],
            authRequiredFor: isAuth
              ? "Stream download requires Vimeo account authorization or VIMEO_ACCESS_TOKEN in .env."
              : null,
            attemptedMethods,
            reason,
          },
        };
      }

      if (isAppError(err)) {
        throw new AppError(err.code, err.message, err.statusCode, this.capability, {
          resolution: ref,
          stage: err.stage,
          diagnosticDetail: err.diagnosticDetail,
          capabilityStatus: {
            urlRecognized: true,
            urlResolved: true,
            metadataAvailable: false,
            formatsAvailable: false,
            downloadPermitted: false,
            authenticationRequired: isAuth,
            accessRestricted: !isTransientFailure,
            unsupportedByProvider: false,
            contentTypeLabel: "Vimeo Video",
            stages: isAuth
              ? ["URL_RECOGNIZED", "URL_RESOLVED", "AUTHENTICATION_REQUIRED", "ACCESS_RESTRICTED"]
              : ["URL_RECOGNIZED", "URL_RESOLVED", "ACCESS_RESTRICTED"],
            authRequiredFor: isAuth ? "Set VIMEO_ACCESS_TOKEN in .env for authorized API access." : null,
            attemptedMethods,
            reason: err.message,
          },
        });
      }
      throw err;
    }
  },

  async getMetadata(ref: ResolvedMediaReference, signal?: AbortSignal): Promise<MediaMetadata> {
    const inspected = await this.inspect!(ref, signal);
    if (!inspected.media) {
      throw new AppError("MEDIA_UNAVAILABLE", inspected.capabilityStatus.reason, 404, this.capability, {
        resolution: ref,
        capabilityStatus: inspected.capabilityStatus,
      });
    }
    return inspected.media;
  },

  async prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult> {
    const { formatId, outputBasePath, signal, onProgress } = params;
    if (formatId.startsWith("vimeourl:") || formatId.startsWith("vimeoxtract:")) {
      const isExtract = formatId.startsWith("vimeoxtract:");
      let targetUrl: string;
      let targetExt = "mp4";
      let extractBitrate = "192k";
      if (isExtract) {
        const parts = formatId.split(":");
        targetExt = assertSafeExtension(parts[1] || "mp3");
        extractBitrate = `${parts[2] || "192"}k`;
        targetUrl = parts.slice(3).join(":");
      } else {
        targetUrl = formatId.slice(9);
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
        throw new AppError("MEDIA_UNAVAILABLE", "Could not download Vimeo video stream.", 502, this.capability);
      }

      const totalHeader = response.headers.get("content-length");
      const totalBytes = totalHeader ? Number.parseInt(totalHeader, 10) : null;
      const rawPath = isExtract ? `${outputBasePath}.source.mp4` : `${outputBasePath}.${targetExt}`;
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
              this.destroy(new AppError("FILE_TOO_LARGE", "Media exceeds maximum allowed size.", 413));
              return;
            }
            const elapsed = Math.max(0.25, (Date.now() - startMs) / 1000);
            const speed = Math.round(downloadedBytes / elapsed);
            const capPct = isExtract ? 80 : 99;
            const pct = totalBytes
              ? Math.min(capPct, Math.round((downloadedBytes / totalBytes) * capPct))
              : null;
            onProgress({
              status: "processing",
              progressPercent: pct,
              downloadedBytes,
              totalBytes,
              speedBytesPerSec: speed,
              etaSeconds: totalBytes && speed > 0 ? Math.max(0, Math.round((totalBytes - downloadedBytes) / speed)) : null,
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
        const ff = await runSafeBinary(
          "ffmpeg",
          ["-y", "-i", rawPath, "-vn", "-b:a", extractBitrate, finalPath],
          { timeoutMs: config.processTimeoutMs, signal }
        );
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
        mimeType: targetExt === "mp3" ? "audio/mpeg" : "video/mp4",
        fileSizeBytes: stat.size,
      };
    }

    return downloadWithYtDlp(
      { ...params, sourceUrl: params.normalizedUrl },
      this.capability
    );
  },
};
