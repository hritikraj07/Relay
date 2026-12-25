import crypto from "node:crypto";
import fsp from "node:fs/promises";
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

const REDDIT_HOSTS = new Set(["reddit.com", "old.reddit.com", "new.reddit.com", "v.redd.it", "redd.it"]);

interface RedditPostData {
  title?: string;
  author?: string;
  thumbnail?: string;
  secure_media?: {
    reddit_video?: {
      fallback_url?: string;
      height?: number;
      width?: number;
      duration?: number;
      is_gif?: boolean;
    };
  };
}

async function fetchRedditOAuthPost(
  postId: string,
  signal?: AbortSignal
): Promise<RedditPostData | null> {
  if (!config.redditClientId || !config.redditClientSecret) return null;
  const auth = Buffer.from(`${config.redditClientId}:${config.redditClientSecret}`).toString("base64");
  const tokenRes = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "web:relay-media-utility:v1.0.0",
    },
    body: "grant_type=client_credentials",
    signal: signal ?? AbortSignal.timeout(8000),
  });
  if (!tokenRes.ok) return null;
  const tokenJson = (await tokenRes.json().catch(() => null)) as { access_token?: string } | null;
  if (!tokenJson?.access_token) return null;

  const { response: postRes } = await safeFetch(
    `https://oauth.reddit.com/comments/${encodeURIComponent(postId)}.json`,
    {
      headers: {
        Authorization: `Bearer ${tokenJson.access_token}`,
        "User-Agent": "web:relay-media-utility:v1.0.0",
      },
      timeoutMs: 10000,
      signal,
    }
  );
  if (!postRes.ok) return null;
  const listings = (await postRes.json().catch(() => null)) as Array<{
    data?: { children?: Array<{ data?: RedditPostData }> };
  }> | null;
  return listings?.[0]?.data?.children?.[0]?.data ?? null;
}

export const redditProvider: MediaProvider = {
  capability: {
    id: "reddit",
    name: "Reddit",
    urlPatterns: [
      "reddit.com/r/*/comments/*",
      "reddit.com/r/*/s/*",
      "old.reddit.com/r/*/comments/*",
      "redd.it/*",
      "v.redd.it/*",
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
      "Official Reddit OAuth API + v.redd.it FFmpeg merge (REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET)",
      "Public Reddit stream inspection (yt-dlp)",
    ],
    restrictions:
      "Reddit often blocks unauthenticated scraping with HTTP 403. For reliable Reddit-hosted video posts, set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env. Private/quarantined communities and text/image posts are not downloadable.",
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return REDDIT_HOSTS.has(host);
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    if (!ref.identifiers.postId && !ref.identifiers.videoId) {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "Please provide a direct Reddit post, mobile share link (/s/...), redd.it, or v.redd.it video link.",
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
    const normalizedUrl = ref.canonicalUrl;
    const attemptedMethods: RetrievalMethodAttempt[] = [];

    if (ref.identifiers.postId && config.redditClientId && config.redditClientSecret) {
      try {
        const post = await fetchRedditOAuthPost(ref.identifiers.postId, signal);
        const rv = post?.secure_media?.reddit_video;
        if (post && rv?.fallback_url) {
          const cleanVideoUrl = rv.fallback_url.split("?")[0];
          const height = typeof rv.height === "number" && rv.height > 0 ? rv.height : null;
          const videoFormats: VideoFormatOption[] = [
            {
              id: `redditav:${cleanVideoUrl}`,
              label: height ? `${height}p` : "Original (MP4)",
              resolutionHeight: height,
              width: rv.width ?? null,
              height,
              container: "mp4",
              videoCodec: "H.264",
              audioCodec: rv.is_gif ? null : "AAC",
              fps: null,
              filesizeBytes: null,
              filesizeEstimated: false,
              hasAudio: !rv.is_gif,
              requiresMerge: !rv.is_gif,
              qualityRank: (height || 720) * 10,
            },
          ];
          const audioFormats: AudioFormatOption[] = rv.is_gif
            ? []
            : [
                {
                  id: `redditextract:mp3:192:${cleanVideoUrl}`,
                  label: "MP3 · 192 kbps (extracted)",
                  container: "mp3",
                  codec: "MP3",
                  bitrateKbps: 192,
                  sourceBitrateKbps: null,
                  isTranscoded: true,
                  filesizeBytes: rv.duration ? Math.round((192 * 1000 * rv.duration) / 8) : null,
                  filesizeEstimated: Boolean(rv.duration),
                },
              ];

          attemptedMethods.push({
            method: "reddit_oauth",
            label: "Official Reddit OAuth API",
            status: "succeeded",
            detail: "Retrieved Reddit-hosted video stream metadata via OAuth API.",
          });

          const thumb =
            post.thumbnail && post.thumbnail.startsWith("http") ? post.thumbnail : null;
          return {
            media: {
              id: crypto.randomUUID(),
              providerId: "reddit",
              providerName: "Reddit",
              sourceUrl: ref.originalUrl,
              normalizedUrl,
              title: (post.title || `Reddit post ${ref.identifiers.postId}`).trim(),
              creator: post.author ? `u/${post.author}` : null,
              durationSeconds: rv.duration ? Math.round(rv.duration) : null,
              thumbnailUrl: thumb,
              mediaType: audioFormats.length > 0 ? "video+audio" : "video",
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
              contentTypeLabel: "Reddit Video",
              stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
              authRequiredFor: null,
              attemptedMethods,
              reason: "Authorized Reddit OAuth video metadata and formats retrieved.",
            },
          };
        }
        attemptedMethods.push({
          method: "reddit_oauth",
          label: "Official Reddit OAuth API",
          status: "not_found",
          detail: "Post does not contain a Reddit-hosted v.redd.it video stream.",
        });
      } catch {
        attemptedMethods.push({
          method: "reddit_oauth",
          label: "Official Reddit OAuth API",
          status: "access_restricted",
          detail: "Reddit OAuth API request failed.",
        });
      }
    } else {
      attemptedMethods.push({
        method: "reddit_oauth",
        label: "Official Reddit OAuth API",
        status: "missing_credentials",
        detail: "Official Reddit API retrieval requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env.",
        missingCredentials: ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"],
      });
    }

    try {
      const info = await inspectWithYtDlp(normalizedUrl, this.capability, signal);
      const media = buildYtDlpMetadata({
        info,
        providerId: "reddit",
        providerName: "Reddit",
        sourceUrl: ref.originalUrl,
        normalizedUrl,
        allowVideo: true,
        allowAudio: true,
      });

      if (media.videoFormats.length === 0 && media.audioFormats.length === 0) {
        throw new AppError(
          "NO_DOWNLOADABLE_MEDIA",
          "No downloadable video or audio was found in this Reddit post.",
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
          contentTypeLabel: "Reddit Video",
          stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
          authRequiredFor: null,
          attemptedMethods,
          reason: "Reddit video metadata and formats retrieved.",
        },
      };
    } catch (err) {
      const isAuth = isAppError(err) && err.code === "AUTH_REQUIRED";
      const message = isAuth
        ? "Reddit blocked unauthenticated access to this post. Configure Reddit API credentials on the server to retrieve hosted video streams."
        : isAppError(err)
          ? err.message
          : "Could not retrieve media from this Reddit post.";

      const code = isAuth
        ? "ACCESS_RESTRICTED"
        : isAppError(err)
          ? err.code
          : "EXTRACTION_FAILED";
      const statusCode = isAuth ? 403 : isAppError(err) ? err.statusCode : 502;

      attemptedMethods.push({
        method: "yt_dlp_web",
        label: "Public web stream extraction",
        status: isAuth
          ? "access_restricted"
          : code === "NO_DOWNLOADABLE_MEDIA" || code === "MEDIA_UNAVAILABLE"
            ? "not_found"
            : "failed",
        detail: message,
      });

      throw new AppError(code, message, statusCode, this.capability, {
        resolution: ref,
        stage: isAppError(err) ? err.stage : undefined,
        diagnosticDetail: isAppError(err) ? err.diagnosticDetail : undefined,
        capabilityStatus: {
          urlRecognized: true,
          urlResolved: true,
          metadataAvailable: false,
          formatsAvailable: false,
          downloadPermitted: false,
          authenticationRequired: isAuth,
          accessRestricted: isAuth,
          unsupportedByProvider: false,
          contentTypeLabel: "Reddit Video",
          stages: isAuth
            ? ["URL_RECOGNIZED", "URL_RESOLVED", "AUTHENTICATION_REQUIRED", "ACCESS_RESTRICTED"]
            : ["URL_RECOGNIZED", "URL_RESOLVED", "ACCESS_RESTRICTED"],
          authRequiredFor: isAuth ? "Set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env." : null,
          attemptedMethods,
          reason: message,
        },
      });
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

    if (formatId.startsWith("redditav:") || formatId.startsWith("redditextract:")) {
      const isExtract = formatId.startsWith("redditextract:");
      const videoUrl = isExtract ? formatId.split(":").slice(3).join(":") : formatId.slice(9);
      const parsed = new URL(videoUrl);
      const baseDir = `${parsed.origin}${parsed.pathname.replace(/\/[^/]+$/, "")}`;
      const audioCandidates = [`${baseDir}/DASH_AUDIO_128.mp4`, `${baseDir}/DASH_AUDIO_64.mp4`, `${baseDir}/DASH_audio.mp4`];

      onProgress({
        status: "processing",
        progressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        speedBytesPerSec: null,
        etaSeconds: null,
      });

      if (isExtract) {
        const outPath = `${outputBasePath}.mp3`;
        for (const aUrl of audioCandidates) {
          const ff = await runSafeBinary("ffmpeg", ["-y", "-i", aUrl, "-vn", "-b:a", "192k", outPath], {
            timeoutMs: config.processTimeoutMs,
            signal,
          });
          if (ff.exitCode === 0) {
            const stat = await fsp.stat(outPath);
            return { filePath: outPath, extension: "mp3", mimeType: "audio/mpeg", fileSizeBytes: stat.size };
          }
        }
        throw new AppError("PROCESSING_FAILED", "No Reddit audio stream was available to extract.", 404, this.capability);
      }

      const outPath = `${outputBasePath}.mp4`;
      let merged = false;
      for (const aUrl of audioCandidates) {
        const ff = await runSafeBinary(
          "ffmpeg",
          ["-y", "-i", videoUrl, "-i", aUrl, "-c", "copy", outPath],
          { timeoutMs: config.processTimeoutMs, signal }
        );
        if (ff.exitCode === 0) {
          merged = true;
          break;
        }
      }
      if (!merged) {
        const ff = await runSafeBinary("ffmpeg", ["-y", "-i", videoUrl, "-c", "copy", outPath], {
          timeoutMs: config.processTimeoutMs,
          signal,
        });
        if (ff.exitCode !== 0) {
          throw new AppError("PROCESSING_FAILED", "Could not retrieve Reddit video stream.", 502, this.capability);
        }
      }

      const stat = await fsp.stat(outPath);
      return {
        filePath: outPath,
        extension: assertSafeExtension("mp4"),
        mimeType: "video/mp4",
        fileSizeBytes: stat.size,
      };
    }

    return downloadWithYtDlp(
      { ...params, sourceUrl: params.normalizedUrl },
      this.capability
    );
  },
};
