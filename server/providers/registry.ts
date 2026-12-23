import type {
  InspectionCapabilityStatus,
  InstagramUiState,
  MediaMetadata,
  ProviderCapability,
  ProviderId,
  ResolvedMediaReference,
} from "../../shared/types.js";
import { resolveUniversalUrl } from "../url/universalResolver.js";
import { AppError } from "../utils/errors.js";
import { archiveOrgProvider } from "./archiveOrg.js";
import { directMediaProvider } from "./directMedia.js";
import { instagramProvider } from "./instagram.js";
import { redditProvider } from "./reddit.js";
import { facebookProvider, tiktokProvider, xProvider } from "./restricted.js";
import { soundcloudProvider } from "./soundcloud.js";
import type { MediaProvider } from "./types.js";
import { vimeoProvider } from "./vimeo.js";
import { youtubeProvider } from "./youtube.js";

const PROVIDERS: MediaProvider[] = [
  youtubeProvider,
  vimeoProvider,
  soundcloudProvider,
  redditProvider,
  archiveOrgProvider,
  instagramProvider,
  tiktokProvider,
  facebookProvider,
  xProvider,
  directMediaProvider,
];

const METADATA_CACHE_TTL_MS = 5 * 60 * 1000;
const metadataCache = new Map<
  string,
  {
    media: MediaMetadata;
    capability: ProviderCapability;
    resolution: ResolvedMediaReference;
    expiresAt: number;
  }
>();

export function getAllProviderCapabilities(): ProviderCapability[] {
  return PROVIDERS.map((p) => p.capability);
}

export function getProviderById(id: ProviderId): MediaProvider | undefined {
  return PROVIDERS.find((p) => p.capability.id === id);
}

export async function inspectMediaUrl(
  rawUrl: string,
  signal?: AbortSignal
): Promise<{
  media?: MediaMetadata;
  capability: ProviderCapability;
  resolution: ResolvedMediaReference;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
  cached: boolean;
}> {
  const resolution = await resolveUniversalUrl(rawUrl, { signal });
  if (resolution.platform === "unknown") {
    throw new AppError(
      "UNKNOWN_PLATFORM",
      "This platform or URL format is not supported.",
      400,
      undefined,
      { resolution }
    );
  }

  const provider = getProviderById(resolution.platform);
  if (!provider) {
    throw new AppError(
      "UNKNOWN_PLATFORM",
      "No provider adapter is registered for this platform.",
      400,
      undefined,
      { resolution }
    );
  }

  await provider.validate(resolution);

  const buildSuccessStatus = (media: MediaMetadata): InspectionCapabilityStatus => ({
    urlRecognized: true,
    urlResolved: true,
    metadataAvailable: true,
    formatsAvailable: media.videoFormats.length > 0 || media.audioFormats.length > 0,
    downloadPermitted: provider.capability.downloadPermitted,
    authenticationRequired: false,
    accessRestricted: false,
    unsupportedByProvider: false,
    contentTypeLabel: `${provider.capability.name} ${resolution.mediaKindHint === "audio" ? "Audio" : "Media"}`,
    stages: ["URL_RECOGNIZED", "URL_RESOLVED", "METADATA_RETRIEVED", "DOWNLOAD_PERMITTED"],
    authRequiredFor: null,
    attemptedMethods: [
      {
        method: "provider_native",
        label: provider.capability.name,
        status: "succeeded",
        detail: "Retrieved metadata and download formats from provider adapter.",
      },
    ],
    reason: "Authorized metadata and download formats are available.",
  });

  if (provider.inspect) {
    const inspected = await provider.inspect(resolution, signal);
    return {
      media: inspected.media,
      capability: provider.capability,
      resolution,
      capabilityStatus: inspected.capabilityStatus,
      instagramState: inspected.instagramState,
      cached: false,
    };
  }

  const cacheKey = `${provider.capability.id}:${resolution.canonicalUrl}`;
  const hit = metadataCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    const media = { ...hit.media, sourceUrl: resolution.originalUrl };
    return {
      media,
      capability: hit.capability,
      resolution,
      capabilityStatus: buildSuccessStatus(media),
      cached: true,
    };
  }

  const media = await provider.getMetadata(resolution, signal);

  if (metadataCache.size > 100) {
    const oldestKey = metadataCache.keys().next().value;
    if (oldestKey) metadataCache.delete(oldestKey);
  }
  metadataCache.set(cacheKey, {
    media,
    capability: provider.capability,
    resolution,
    expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
  });

  return {
    media,
    capability: provider.capability,
    resolution,
    capabilityStatus: buildSuccessStatus(media),
    cached: false,
  };
}
