import type {
  AudioFormatOption,
  MediaMetadata,
  ProviderCapability,
  ResolvedMediaReference,
  VideoFormatOption,
} from "../../shared/types.js";
import { resolveUniversalUrl } from "../url/universalResolver.js";
import type {
  MediaProvider,
  PrepareDownloadParams,
  PreparedDownloadResult,
  ProviderInspectionResult,
} from "./types.js";

export interface UnifiedProviderAdapter {
  readonly capability: ProviderCapability;
  canHandle(url: URL): boolean;
  normalizeUrl(rawUrl: string, signal?: AbortSignal): Promise<ResolvedMediaReference>;
  inspect(rawUrl: string, signal?: AbortSignal): Promise<ProviderInspectionResult>;
  getMetadata(rawUrl: string, signal?: AbortSignal): Promise<MediaMetadata>;
  getAvailableFormats(
    rawUrl: string,
    signal?: AbortSignal
  ): Promise<{ videoFormats: VideoFormatOption[]; audioFormats: AudioFormatOption[] }>;
  download(params: PrepareDownloadParams): Promise<PreparedDownloadResult>;
  getErrorDetails(): {
    providerId: string;
    name: string;
    restrictions: string;
    authRequired: ProviderCapability["authRequired"];
  };
}

/**
 * Wraps any MediaProvider in the unified 7-method adapter contract without
 * duplicating provider-specific logic.
 */
export function toUnifiedAdapter(provider: MediaProvider): UnifiedProviderAdapter {
  const normalize = async (rawUrl: string, signal?: AbortSignal) => {
    const ref = await resolveUniversalUrl(rawUrl, { signal });
    await provider.validate(ref);
    return ref;
  };

  const inspectUrl = async (
    rawUrl: string,
    signal?: AbortSignal
  ): Promise<ProviderInspectionResult> => {
    const ref = await normalize(rawUrl, signal);
    if (provider.inspect) {
      return provider.inspect(ref, signal);
    }
    const media = await provider.getMetadata(ref, signal);
    return {
      media,
      capabilityStatus: {
        urlRecognized: true,
        urlResolved: true,
        metadataAvailable: true,
        formatsAvailable: media.videoFormats.length > 0 || media.audioFormats.length > 0,
        downloadPermitted: provider.capability.downloadPermitted,
        authenticationRequired: false,
        accessRestricted: false,
        unsupportedByProvider: false,
        contentTypeLabel: provider.capability.name,
        stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
        authRequiredFor: null,
        reason: "Authorized metadata and download formats are available.",
      },
    };
  };

  return {
    capability: provider.capability,
    canHandle: (url: URL) => provider.canHandle(url),
    normalizeUrl: normalize,
    inspect: inspectUrl,
    getMetadata: async (rawUrl: string, signal?: AbortSignal) => {
      const ref = await normalize(rawUrl, signal);
      return provider.getMetadata(ref, signal);
    },
    getAvailableFormats: async (rawUrl: string, signal?: AbortSignal) => {
      const res = await inspectUrl(rawUrl, signal);
      return {
        videoFormats: res.media?.videoFormats ?? [],
        audioFormats: res.media?.audioFormats ?? [],
      };
    },
    download: (params: PrepareDownloadParams) => provider.prepareDownload(params),
    getErrorDetails: () => ({
      providerId: provider.capability.id,
      name: provider.capability.name,
      restrictions: provider.capability.restrictions,
      authRequired: provider.capability.authRequired,
    }),
  };
}
