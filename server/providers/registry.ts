import type {
  InspectionCapabilityStatus,
  InspectionEtaEstimate,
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
import { AppError, isAppError } from "../utils/errors.js";
import { trackSubprocesses } from "../utils/mediaTools.js";
import { archiveOrgProvider } from "./archiveOrg.js";
import { directMediaProvider } from "./directMedia.js";
import { facebookProvider } from "./facebook.js";
import { instagramProvider } from "./instagram.js";
import { redditProvider } from "./reddit.js";
import {
  buildRateLimitError,
  getProviderCooldownState,
  getProviderEtaEstimate,
  recordProviderFailure,
  recordProviderRateLimit,
  recordProviderSuccess,
  resetProviderRequestStates,
  runWithProviderSlot,
} from "./requestManager.js";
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

const DOWNLOADABLE_CACHE_TTL_MS = 10 * 60 * 1000;

export interface InspectMediaResult {
  media?: MediaMetadata;
  capability: ProviderCapability;
  resolution: ResolvedMediaReference;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
  cached: boolean;
  extractionMs: number;
  resolveUrlMs: number;
  cacheCheckMs: number;
  queueWaitMs: number;
  subprocessCount: number;
}

interface CacheEntry {
  media?: MediaMetadata;
  capability: ProviderCapability;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
  expiresAt: number;
}

const metadataCache = new Map<string, CacheEntry>();

type StageListener = (stage: ProcessingState, detail: string) => void;

interface InFlightEntry {
  promise: Promise<{
    media?: MediaMetadata;
    capability: ProviderCapability;
    capabilityStatus: InspectionCapabilityStatus;
    instagramState?: InstagramUiState;
    extractionMs: number;
    queueWaitMs: number;
    subprocessCount: number;
  }>;
  subscribers: number;
  controller: AbortController;
  currentStage: ProcessingState;
  currentDetail: string;
  listeners: Set<StageListener>;
}

const inFlightInspections = new Map<string, InFlightEntry>();

export function clearInspectionCache(): void {
  metadataCache.clear();
  resetProviderRequestStates();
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
  onStage?: (
    stage: ProcessingState,
    detail?: string,
    providerId?: ProviderId,
    eta?: InspectionEtaEstimate
  ) => void;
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
  const inspectStartedAt = Date.now();

  let emittedDetecting = false;
  const resolveStart = Date.now();
  const resolution = await resolveUniversalUrl(rawUrl, {
    signal,
    onStage: (stage) => {
      if (stage === "detecting_platform" && !emittedDetecting) {
        emittedDetecting = true;
        onStage?.("detecting_platform", "Detecting provider");
      } else if (stage === "resolving_shared_link") {
        onStage?.("resolving_shared_link", "Resolving shared link");
      }
    },
  });
  const resolveUrlMs = Date.now() - resolveStart;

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

  const providerId = provider.capability.id;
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

  onStage?.(
    "checking_cache",
    "Checking cached metadata",
    providerId,
    getProviderEtaEstimate(providerId, { elapsedMs: Date.now() - inspectStartedAt })
  );

  const cacheKey = buildCacheKey(providerId, resolution.canonicalUrl);
  const cacheStart = Date.now();
  if (!opts.bypassCache) {
    const hit = metadataCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      const cacheCheckMs = Date.now() - cacheStart;
      onStage?.(
        "preparing_options",
        "Preparing download options",
        providerId,
        getProviderEtaEstimate(providerId, { cached: true })
      );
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
        resolveUrlMs,
        cacheCheckMs,
        queueWaitMs: 0,
        subprocessCount: 0,
      };
    }
  }
  const cacheCheckMs = Date.now() - cacheStart;

  let inFlight = inFlightInspections.get(cacheKey);
  if (!inFlight) {
    // Check active provider cooldown before queueing or spawning any extraction process
    const cooldown = getProviderCooldownState(providerId);
    if (cooldown.active && cooldown.retryAt) {
      throw buildRateLimitError(
        providerId,
        provider.capability,
        {
          code: cooldown.code,
          retryAfterSeconds: cooldown.retryAfterSeconds,
          retryAt: cooldown.retryAt,
          diagnosticDetail: cooldown.diagnosticDetail,
        },
        providerId === "youtube" ? "youtube_rate_limit_cooldown" : "provider_rate_limit_cooldown"
      );
    }

    const sharedController = new AbortController();
    const listeners = new Set<StageListener>();
    const entry: InFlightEntry = {
      promise: undefined as unknown as InFlightEntry["promise"],
      subscribers: 0,
      controller: sharedController,
      currentStage: "fetching_metadata",
      currentDetail: "Inspecting media metadata",
      listeners,
    };

    const broadcastStage = (stage: ProcessingState, detail: string) => {
      entry.currentStage = stage;
      entry.currentDetail = detail;
      for (const listener of listeners) {
        listener(stage, detail);
      }
    };

    entry.promise = (async () => {
      try {
        const slotRequestedAt = Date.now();
        return await runWithProviderSlot(providerId, provider.capability, {
          signal: sharedController.signal,
          onQueueWait: (info) => {
            const label =
              info.reason === "provider_throttle" && providerId === "youtube"
                ? "Waiting for YouTube availability..."
                : "Waiting for an available extraction slot...";
            broadcastStage("queued", label);
          },
          fn: async () => {
            broadcastStage("fetching_metadata", "Inspecting media metadata");
            const extractStart = Date.now();
            const queueWaitMs = extractStart - slotRequestedAt;
            const { result: payload, subprocessCount } = await trackSubprocesses(async () => {
              let extracted: {
                media?: MediaMetadata;
                capability: ProviderCapability;
                capabilityStatus: InspectionCapabilityStatus;
                instagramState?: InstagramUiState;
              };

              try {
                if (provider.inspect) {
                  const inspected = await provider.inspect(
                    resolution,
                    sharedController.signal,
                    (stage, detail) => {
                      broadcastStage(
                        stage,
                        detail ||
                          (stage === "loading_formats"
                            ? "Discovering available formats"
                            : stage === "retrying_fallback"
                              ? "Waiting for provider response..."
                              : "Inspecting media metadata")
                      );
                    }
                  );
                  extracted = {
                    media: inspected.media,
                    capability: provider.capability,
                    capabilityStatus: inspected.capabilityStatus,
                    instagramState: inspected.instagramState,
                  };
                } else {
                  const media = await provider.getMetadata(
                    resolution,
                    sharedController.signal,
                    (stage, detail) => {
                      broadcastStage(
                        stage,
                        detail ||
                          (stage === "loading_formats"
                            ? "Discovering available formats"
                            : stage === "retrying_fallback"
                              ? "Waiting for provider response..."
                              : "Inspecting media metadata")
                      );
                    }
                  );
                  extracted = {
                    media,
                    capability: provider.capability,
                    capabilityStatus: buildSuccessStatus(media),
                  };
                }
              } catch (err) {
                if (
                  isAppError(err) &&
                  (err.code === "RATE_LIMITED" || err.code === "BOT_CHALLENGE")
                ) {
                  const recorded = recordProviderRateLimit(providerId, {
                    code: err.code,
                    retryAfterSeconds: err.retryAfterSeconds,
                    diagnosticDetail: err.diagnosticDetail,
                  });
                  throw new AppError(
                    err.code,
                    err.message,
                    429,
                    provider.capability,
                    {
                      stage: err.stage || "ytdlp_inspect_error",
                      diagnosticDetail: err.diagnosticDetail,
                      retryAfterSeconds: recorded.retryAfterSeconds,
                      retryAt: recorded.retryAt,
                      resolution: err.resolution ?? resolution,
                      capabilityStatus: err.capabilityStatus,
                    }
                  );
                }
                if (isAppError(err)) {
                  recordProviderFailure(providerId, err.code);
                }
                throw err;
              }

              return extracted;
            });

            const extractionMs = Date.now() - extractStart;

            // Cache only genuine downloadable inspections from public/non-ephemeral sources
            const isEphemeralInstagram =
              providerId === "instagram" &&
              Boolean(
                payload.media?.videoFormats.some((f) => f.id.startsWith("iglocal:")) ||
                  instagramAuth.getAuthStatus().connected
              );

            if (
              payload.media &&
              payload.capabilityStatus.formatsAvailable &&
              !isEphemeralInstagram
            ) {
              recordProviderSuccess(providerId, extractionMs);
              if (metadataCache.size > 150) {
                const oldestKey = metadataCache.keys().next().value;
                if (oldestKey) metadataCache.delete(oldestKey);
              }
              metadataCache.set(cacheKey, {
                ...payload,
                expiresAt: Date.now() + DOWNLOADABLE_CACHE_TTL_MS,
              });
            }

            return { ...payload, extractionMs, queueWaitMs, subprocessCount };
          },
        });
      } finally {
        if (inFlightInspections.get(cacheKey) === entry) {
          inFlightInspections.delete(cacheKey);
        }
      }
    })();

    inFlight = entry;
    inFlightInspections.set(cacheKey, entry);
  }

  let settled = false;
  let rejectOnCallerAbort: ((err: unknown) => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectOnCallerAbort = reject;
      })
    : null;

  const listener: StageListener = (stage, detail) => {
    const cooldown = getProviderCooldownState(providerId);
    onStage?.(
      stage,
      detail,
      providerId,
      getProviderEtaEstimate(providerId, {
        elapsedMs: Date.now() - inspectStartedAt,
        stage,
        cooldownRemainingMs: cooldown.active ? cooldown.retryAfterSeconds * 1000 : undefined,
      })
    );
  };

  inFlight.subscribers += 1;
  inFlight.listeners.add(listener);

  // Immediately inform this caller of current stage
  listener(inFlight.currentStage, inFlight.currentDetail);

  const onCallerAbort = () => {
    if (settled) return;
    settled = true;
    inFlight!.listeners.delete(listener);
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
    onStage?.(
      "preparing_options",
      "Preparing download options",
      providerId,
      {
        estimatedTotalMs: 250,
        estimatedRemainingMs: 100,
        source: "history",
        sampleCount: 1,
      }
    );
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
      resolveUrlMs,
      cacheCheckMs,
      queueWaitMs: result.queueWaitMs,
      subprocessCount: result.subprocessCount,
    };
  } finally {
    settled = true;
    inFlight.listeners.delete(listener);
    if (signal) {
      signal.removeEventListener("abort", onCallerAbort);
    }
  }
}
