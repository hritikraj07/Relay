import type {
  InspectionCapabilityStatus,
  InstagramUiState,
  MediaMetadata,
  ProcessingState,
  ProviderCapability,
  ProviderId,
  ResolvedMediaReference,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { instagramAuth } from "../services/instagramAuth.js";
import { jobStore } from "../services/jobStore.js";
import { resolveUniversalUrl } from "../url/universalResolver.js";
import { AppError } from "../utils/errors.js";
import { archiveOrgProvider } from "./archiveOrg.js";
import { directMediaProvider } from "./directMedia.js";
import { facebookProvider } from "./facebook.js";
import { instagramProvider } from "./instagram.js";
import { redditProvider } from "./reddit.js";
import { tiktokProvider, xProvider } from "./restricted.js";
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

const DOWNLOADABLE_CACHE_TTL_MS = 5 * 60 * 1000;

export interface InspectMediaResult {
  media?: MediaMetadata;
  capability: ProviderCapability;
  resolution: ResolvedMediaReference;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
  cached: boolean;
  extractionMs: number;
}

interface CacheEntry {
  media?: MediaMetadata;
  capability: ProviderCapability;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
  expiresAt: number;
}

const metadataCache = new Map<string, CacheEntry>();

interface InFlightEntry {
  promise: Promise<{
    media?: MediaMetadata;
    capability: ProviderCapability;
    capabilityStatus: InspectionCapabilityStatus;
    instagramState?: InstagramUiState;
    extractionMs: number;
  }>;
  subscribers: number;
  controller: AbortController;
}

const inFlightInspections = new Map<string, InFlightEntry>();

export function clearInspectionCache(): void {
  metadataCache.clear();
}

export function getAllProviderCapabilities(): ProviderCapability[] {
  return PROVIDERS.map((p) => p.capability);
}

export function getProviderById(id: ProviderId): MediaProvider | undefined {
  return PROVIDERS.find((p) => p.capability.id === id);
}

function buildCacheKey(providerId: ProviderId, canonicalUrl: string): string {
  switch (providerId) {
    case "youtube":
      return `youtube:${Boolean(config.youtubeApiKey)}:${canonicalUrl}`;
    case "vimeo":
      return `vimeo:${Boolean(config.vimeoAccessToken)}:${canonicalUrl}`;
    case "reddit":
      return `reddit:${Boolean(config.redditClientId && config.redditClientSecret)}:${canonicalUrl}`;
    case "instagram": {
      const ig = instagramAuth.getAuthStatus();
      const importCount = jobStore
        .listAllInternalJobs()
        .filter((j) => j.providerId === "instagram" && j.formatId.startsWith("import:")).length;
      return `instagram:${ig.connected}:${ig.account?.userId || "anon"}:${Boolean(config.metaAppAccessToken)}:${importCount}:${canonicalUrl}`;
    }
    default:
      return `${providerId}:${canonicalUrl}`;
  }
}

export interface InspectMediaOptions {
  signal?: AbortSignal;
  bypassCache?: boolean;
  onStage?: (stage: ProcessingState, detail?: string, providerId?: ProviderId) => void;
}

export async function inspectMediaUrl(
  rawUrl: string,
  signalOrOptions?: AbortSignal | InspectMediaOptions
): Promise<InspectMediaResult> {
  const opts: InspectMediaOptions =
    signalOrOptions && ("aborted" in signalOrOptions || signalOrOptions instanceof AbortSignal)
      ? { signal: signalOrOptions }
      : (signalOrOptions as InspectMediaOptions | undefined) ?? {};

  const signal = opts.signal;
  const onStage = opts.onStage;

  const resolution = await resolveUniversalUrl(rawUrl, {
    signal,
    onStage: (stage) => {
      if (stage === "detecting_platform") {
        onStage?.("detecting_platform", "Detecting media provider");
      } else if (stage === "resolving_shared_link") {
        onStage?.("resolving_shared_link", "Resolving shared link");
      }
    },
  });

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

  const cacheKey = buildCacheKey(provider.capability.id, resolution.canonicalUrl);
  if (!opts.bypassCache) {
    const hit = metadataCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      onStage?.("loading_formats", "Loaded cached format options", provider.capability.id);
      const media = hit.media
        ? { ...hit.media, sourceUrl: resolution.originalUrl }
        : undefined;
      return {
        media,
        capability: hit.capability,
        resolution,
        capabilityStatus: hit.capabilityStatus,
        instagramState: hit.instagramState,
        cached: true,
        extractionMs: 0,
      };
    }
  }

  onStage?.("fetching_metadata", "Resolving media metadata", provider.capability.id);

  let inFlight = inFlightInspections.get(cacheKey);
  if (!inFlight) {
    const sharedController = new AbortController();
    const run = (async () => {
      try {
        const extractStart = Date.now();
        let payload: {
          media?: MediaMetadata;
          capability: ProviderCapability;
          capabilityStatus: InspectionCapabilityStatus;
          instagramState?: InstagramUiState;
        };

        if (provider.inspect) {
          const inspected = await provider.inspect(resolution, sharedController.signal);
          payload = {
            media: inspected.media,
            capability: provider.capability,
            capabilityStatus: inspected.capabilityStatus,
            instagramState: inspected.instagramState,
          };
        } else {
          const media = await provider.getMetadata(resolution, sharedController.signal);
          payload = {
            media,
            capability: provider.capability,
            capabilityStatus: buildSuccessStatus(media),
          };
        }

        const extractionMs = Date.now() - extractStart;

        // Cache only genuine downloadable inspections from public/non-ephemeral sources
        // (skip preview-only fallbacks and local Data Export / connected-account Instagram responses).
        const isEphemeralInstagram =
          provider.capability.id === "instagram" &&
          Boolean(
            payload.media?.videoFormats.some((f) => f.id.startsWith("iglocal:")) ||
              instagramAuth.getAuthStatus().connected
          );

        if (payload.media && payload.capabilityStatus.formatsAvailable && !isEphemeralInstagram) {
          if (metadataCache.size > 150) {
            const oldestKey = metadataCache.keys().next().value;
            if (oldestKey) metadataCache.delete(oldestKey);
          }
          metadataCache.set(cacheKey, {
            ...payload,
            expiresAt: Date.now() + DOWNLOADABLE_CACHE_TTL_MS,
          });
        }

        return { ...payload, extractionMs };
      } finally {
        if (inFlightInspections.get(cacheKey) === inFlight) {
          inFlightInspections.delete(cacheKey);
        }
      }
    })();

    inFlight = {
      promise: run,
      subscribers: 0,
      controller: sharedController,
    };
    inFlightInspections.set(cacheKey, inFlight);
  }

  let settled = false;
  let rejectOnCallerAbort: ((err: unknown) => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectOnCallerAbort = reject;
      })
    : null;

  inFlight.subscribers += 1;
  const onCallerAbort = () => {
    if (settled) return;
    settled = true;
    inFlight!.subscribers -= 1;
    if (inFlight!.subscribers <= 0) {
      inFlight!.controller.abort();
      if (inFlightInspections.get(cacheKey) === inFlight) {
        inFlightInspections.delete(cacheKey);
      }
    }
    rejectOnCallerAbort?.(new AppError("CANCELLED", "Request was cancelled.", 499, provider.capability));
  };

  if (signal) {
    if (signal.aborted) {
      onCallerAbort();
      throw new AppError("CANCELLED", "Request was cancelled.", 499, provider.capability);
    }
    signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  try {
    const result = abortPromise
      ? await Promise.race([inFlight.promise, abortPromise])
      : await inFlight.promise;
    settled = true;
    onStage?.("loading_formats", "Discovering available formats", provider.capability.id);
    const media = result.media
      ? { ...result.media, sourceUrl: resolution.originalUrl }
      : undefined;
    return {
      media,
      capability: result.capability,
      resolution,
      capabilityStatus: result.capabilityStatus,
      instagramState: result.instagramState,
      cached: false,
      extractionMs: result.extractionMs,
    };
  } finally {
    settled = true;
    if (signal) {
      signal.removeEventListener("abort", onCallerAbort);
    }
  }
}
