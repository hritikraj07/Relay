import type { MediaMetadata, ResolvedMediaReference } from "../../shared/types.js";
import { config } from "../config/env.js";
import { safeFetch } from "../security/ssrf.js";
import { AppError } from "../utils/errors.js";
import { buildYtDlpMetadata, downloadWithYtDlp, inspectWithYtDlp } from "./ytdlpHelper.js";
import type { MediaProvider, PrepareDownloadParams, PreparedDownloadResult, ProviderStageCallback } from "./types.js";

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
]);

async function fetchOfficialYouTubeSnippet(
  videoId: string,
  signal?: AbortSignal
): Promise<{ title?: string; channelTitle?: string; thumbnail?: string } | null> {
  if (!config.youtubeApiKey) return null;
  try {
    const apiUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(
      videoId
    )}&key=${encodeURIComponent(config.youtubeApiKey)}`;
    const { response } = await safeFetch(apiUrl, { timeoutMs: 8000, signal });
    if (!response.ok) return null;
    const json = (await response.json()) as {
      items?: Array<{
        snippet?: {
          title?: string;
          channelTitle?: string;
          thumbnails?: { high?: { url?: string }; maxres?: { url?: string } };
        };
      }>;
    };
    const snippet = json.items?.[0]?.snippet;
    if (!snippet) return null;
    return {
      title: snippet.title,
      channelTitle: snippet.channelTitle,
      thumbnail: snippet.thumbnails?.maxres?.url || snippet.thumbnails?.high?.url,
    };
  } catch {
    return null;
  }
}

export const youtubeProvider: MediaProvider = {
  capability: {
    id: "youtube",
    name: "YouTube",
    urlPatterns: [
      "youtube.com/watch?v=*",
      "youtu.be/*",
      "youtube.com/shorts/*",
      "youtube.com/embed/*",
      "youtube.com/live/*",
      "youtube.com/v/*",
      "youtube.com/clip/*",
      "youtube.com/playlist?list=*",
      "music.youtube.com/watch?v=*",
      "youtube-nocookie.com/embed/*",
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
      "Public non-DRM media stream resolution (yt-dlp + FFmpeg)",
      "Optional official YouTube Data API v3 metadata (snippet only; does not provide video streams)",
      "Official Google Takeout archive for your own uploaded videos",
    ],
    restrictions:
      "Supports public, non-DRM single videos, Shorts, and clips when permitted by YouTube. Hosted server IPs may receive bot/rate checks where Google Takeout remains available for your own uploads. YOUTUBE_API_KEY provides snippet metadata only and never provides stream downloads.",
    officialRoute: {
      label: "Google Takeout (download your own uploads)",
      url: "https://takeout.google.com/",
    },
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return YOUTUBE_HOSTS.has(host);
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    if (ref.urlCategory === "playlist") {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "YouTube playlist URLs are recognized, but bulk playlist downloading is not enabled. Paste a direct video link (or a watch?v=... link) to download an individual video.",
        400,
        this.capability,
        { resolution: ref }
      );
    }

    if (!ref.identifiers.videoId && !ref.identifiers.clipId) {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "This YouTube URL does not point to a specific video, Short, live stream, or clip.",
        400,
        this.capability,
        { resolution: ref }
      );
    }
  },

  async getMetadata(
    ref: ResolvedMediaReference,
    signal?: AbortSignal,
    onStage?: ProviderStageCallback
  ): Promise<MediaMetadata> {
    const targetUrl = ref.canonicalUrl;
    const videoId = ref.identifiers.videoId;

    const [info, official] = await Promise.all([
      inspectWithYtDlp(targetUrl, this.capability, signal, onStage),
      videoId ? fetchOfficialYouTubeSnippet(videoId, signal) : Promise.resolve(null),
    ]);

    const media = buildYtDlpMetadata({
      info: {
        ...info,
        title: official?.title || info.title,
        channel: official?.channelTitle || info.channel,
        thumbnail: official?.thumbnail || info.thumbnail,
      },
      providerId: "youtube",
      providerName: "YouTube",
      sourceUrl: ref.originalUrl,
      normalizedUrl: targetUrl,
      allowVideo: true,
      allowAudio: true,
    });

    if (media.videoFormats.length === 0 && media.audioFormats.length === 0) {
      throw new AppError(
        "NO_DOWNLOADABLE_MEDIA",
        "No downloadable video or audio streams are available for this URL.",
        404,
        this.capability,
        { resolution: ref }
      );
    }
    return media;
  },

  async prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult> {
    return downloadWithYtDlp(
      { ...params, sourceUrl: params.normalizedUrl },
      this.capability
    );
  },
};
