import type { MediaMetadata, ResolvedMediaReference } from "../../shared/types.js";
import { AppError } from "../utils/errors.js";
import { buildYtDlpMetadata, downloadWithYtDlp, inspectWithYtDlp } from "./ytdlpHelper.js";
import type { MediaProvider, PrepareDownloadParams, PreparedDownloadResult, ProviderStageCallback } from "./types.js";

export const soundcloudProvider: MediaProvider = {
  capability: {
    id: "soundcloud",
    name: "SoundCloud",
    urlPatterns: ["soundcloud.com/*/*", "soundcloud.com/*/sets/*", "on.soundcloud.com/*"],
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: ["audio"],
    metadataSupported: true,
    downloadPermitted: true,
    audioExtractionPermitted: true,
    qualitySelectionAvailable: true,
    authRequired: "optional_api_key",
    downloadMethods: ["Public stream audio extraction", "FFmpeg transcoding (MP3 / M4A / WAV)"],
    restrictions:
      "Supports public, non-Go+ single audio tracks and resolved on.soundcloud.com share links. Playlists (/sets/), private tracks, and Go+ subscription streams are not supported.",
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return host === "soundcloud.com" || host === "m.soundcloud.com" || host === "on.soundcloud.com";
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    if (ref.urlCategory === "playlist") {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "SoundCloud playlist (/sets/) URLs are recognized, but bulk playlist downloading is not supported. Paste an individual track link instead.",
        400,
        this.capability,
        { resolution: ref }
      );
    }

    if (!ref.identifiers.trackSlug) {
      throw new AppError(
        "UNSUPPORTED_URL_FORMAT",
        "Please provide a direct SoundCloud track URL or on.soundcloud.com share link.",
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
    const normalizedUrl = ref.canonicalUrl;
    const info = await inspectWithYtDlp(normalizedUrl, this.capability, signal, onStage);
    const media = buildYtDlpMetadata({
      info,
      providerId: "soundcloud",
      providerName: "SoundCloud",
      sourceUrl: ref.originalUrl,
      normalizedUrl,
      allowVideo: false,
      allowAudio: true,
    });

    if (media.audioFormats.length === 0) {
      throw new AppError(
        "NO_DOWNLOADABLE_MEDIA",
        "No downloadable audio formats are available for this track.",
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
