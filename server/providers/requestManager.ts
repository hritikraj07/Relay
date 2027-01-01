import type {
  InspectionEtaEstimate,
  ProcessingState,
  ProviderCapability,
  ProviderId,
} from "../../shared/types.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

interface ProviderPolicy {
  maxConcurrent: number;
  minIntervalMs: number;
  maxQueueSize: number;
  conservativeMs: number;
  cooldownEnabled: boolean;
  cooldownBaseMs: number;
  cooldownMaxMs: number;
}

const DEFAULT_POLICY: ProviderPolicy = {
  maxConcurrent: 3,
  minIntervalMs: 250,
  maxQueueSize: 20,
  conservativeMs: 4000,
  cooldownEnabled: false,
  cooldownBaseMs: 15_000,
  cooldownMaxMs: 120_000,
};

const PROVIDER_POLICIES: Record<ProviderId, ProviderPolicy> = {
  youtube: {
    maxConcurrent: 1,
    minIntervalMs: 1500,
    maxQueueSize: 15,
    conservativeMs: 15_000,
    cooldownEnabled: true,
    cooldownBaseMs: 30_000,
    cooldownMaxMs: 300_000,
  },
  vimeo: {
    maxConcurrent: 3,
    minIntervalMs: 300,
    maxQueueSize: 20,
    conservativeMs: 3500,
    cooldownEnabled: false,
    cooldownBaseMs: 15_000,
    cooldownMaxMs: 120_000,
  },
  soundcloud: {
    maxConcurrent: 3,
    minIntervalMs: 300,
    maxQueueSize: 20,
    conservativeMs: 3000,
    cooldownEnabled: false,
    cooldownBaseMs: 15_000,
    cooldownMaxMs: 120_000,
  },
  reddit: {
    maxConcurrent: 3,
    minIntervalMs: 300,
    maxQueueSize: 20,
    conservativeMs: 3500,
    cooldownEnabled: false,
    cooldownBaseMs: 15_000,
    cooldownMaxMs: 120_000,
  },
  facebook: {
    maxConcurrent: 2,
    minIntervalMs: 500,
    maxQueueSize: 20,
    conservativeMs: 4500,
    cooldownEnabled: true,
    cooldownBaseMs: 20_000,
    cooldownMaxMs: 180_000,
  },
  "archive-org": {
    maxConcurrent: 4,
    minIntervalMs: 100,
    maxQueueSize: 30,
    conservativeMs: 2000,
    cooldownEnabled: false,
    cooldownBaseMs: 10_000,
    cooldownMaxMs: 60_000,
  },
  "direct-media": {
    maxConcurrent: 5,
    minIntervalMs: 0,
    maxQueueSize: 30,
    conservativeMs: 1500,
    cooldownEnabled: false,
    cooldownBaseMs: 5000,
    cooldownMaxMs: 30_000,
  },
  instagram: {
    maxConcurrent: 3,
    minIntervalMs: 200,
    maxQueueSize: 20,
    conservativeMs: 2500,
    cooldownEnabled: false,
    cooldownBaseMs: 15_000,
    cooldownMaxMs: 120_000,
  },
  tiktok: DEFAULT_POLICY,
  x: DEFAULT_POLICY,
};

interface QueueWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface ProviderRuntimeState {
  active: number;
  lastStartedAt: number;
  queue: QueueWaiter[];
  consecutiveRateLimits: number;
  cooldownUntilMs: number;
  lastRateLimitCode?: "RATE_LIMITED" | "BOT_CHALLENGE";
  lastRateLimitDiagnostic?: string;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailureCode?: string;
  durationHistoryMs: number[];
}

const MAX_HISTORY_SAMPLES = 20;
const states = new Map<ProviderId, ProviderRuntimeState>();

function getState(providerId: ProviderId): ProviderRuntimeState {
  let state = states.get(providerId);
  if (!state) {
    state = {
      active: 0,
      lastStartedAt: 0,
      queue: [],
      consecutiveRateLimits: 0,
      cooldownUntilMs: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      durationHistoryMs: [],
    };
    states.set(providerId, state);
  }
  return state;
}

function getPolicy(providerId: ProviderId): ProviderPolicy {
  return PROVIDER_POLICIES[providerId] ?? DEFAULT_POLICY;
}

export function resetProviderRequestStates(): void {
  for (const state of states.values()) {
    for (const waiter of state.queue.splice(0)) {
      waiter.cleanup();
      waiter.reject(new AppError("CANCELLED", "Request was cancelled.", 499));
    }
  }
  states.clear();
}

export interface CooldownStatus {
  active: boolean;
  code: "RATE_LIMITED" | "BOT_CHALLENGE";
  retryAfterSeconds: number;
  retryAt: string | null;
  diagnosticDetail?: string;
  consecutiveHits: number;
}

export function getProviderCooldownState(providerId: ProviderId): CooldownStatus {
  const state = getState(providerId);
  const now = Date.now();
  if (state.cooldownUntilMs > now) {
    const remainingMs = state.cooldownUntilMs - now;
    return {
      active: true,
      code: state.lastRateLimitCode ?? "RATE_LIMITED",
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      retryAt: new Date(state.cooldownUntilMs).toISOString(),
      diagnosticDetail: state.lastRateLimitDiagnostic,
      consecutiveHits: state.consecutiveRateLimits,
    };
  }
  return {
    active: false,
    code: "RATE_LIMITED",
    retryAfterSeconds: 0,
    retryAt: null,
    consecutiveHits: state.consecutiveRateLimits,
  };
}

export function recordProviderRateLimit(
  providerId: ProviderId,
  options?: {
    code?: "RATE_LIMITED" | "BOT_CHALLENGE";
    retryAfterSeconds?: number;
    diagnosticDetail?: string;
  }
): { retryAfterSeconds: number; retryAt: string } {
  const state = getState(providerId);
  const policy = getPolicy(providerId);

  if (!policy.cooldownEnabled) {
    const requestedSec =
      typeof options?.retryAfterSeconds === "number" && options.retryAfterSeconds > 0
        ? Math.min(60, Math.round(options.retryAfterSeconds))
        : 15;
    return {
      retryAfterSeconds: requestedSec,
      retryAt: new Date(Date.now() + requestedSec * 1000).toISOString(),
    };
  }

  state.consecutiveRateLimits = Math.min(8, state.consecutiveRateLimits + 1);
  const expFactor = Math.pow(2, Math.min(3, Math.max(0, state.consecutiveRateLimits - 1)));
  const jitter = 0.85 + Math.random() * 0.3;
  const computedMs = Math.round(
    Math.min(policy.cooldownMaxMs, policy.cooldownBaseMs * expFactor * jitter)
  );
  const requestedMs =
    typeof options?.retryAfterSeconds === "number" && options.retryAfterSeconds > 0
      ? Math.min(policy.cooldownMaxMs, Math.round(options.retryAfterSeconds * 1000))
      : 0;

  const cooldownMs = Math.max(computedMs, requestedMs);
  state.cooldownUntilMs = Math.max(state.cooldownUntilMs, Date.now() + cooldownMs);
  state.lastRateLimitCode = options?.code ?? state.lastRateLimitCode ?? "RATE_LIMITED";
  state.lastFailureAt = Date.now();
  state.lastFailureCode = state.lastRateLimitCode;
  if (options?.diagnosticDetail) {
    state.lastRateLimitDiagnostic = options.diagnosticDetail;
  }

  const retryAfterSeconds = Math.max(1, Math.ceil((state.cooldownUntilMs - Date.now()) / 1000));
  const retryAt = new Date(state.cooldownUntilMs).toISOString();

  logger.warn("Provider entered rate-limit cooldown", {
    stage: "provider_rate_limit_cooldown",
    provider: providerId,
    consecutiveHits: state.consecutiveRateLimits,
    retryAfterSeconds,
    retryAt,
  });

  return { retryAfterSeconds, retryAt };
}

export function recordProviderFailure(providerId: ProviderId, code: string): void {
  const state = getState(providerId);
  state.lastFailureAt = Date.now();
  state.lastFailureCode = code;
}

export function getProviderAvailabilitySnapshot(providerId: ProviderId): {
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailureCode: string | null;
  cooldown: CooldownStatus;
} {
  const state = getState(providerId);
  return {
    lastSuccessAt: state.lastSuccessAt,
    lastFailureAt: state.lastFailureAt,
    lastFailureCode: state.lastFailureCode ?? null,
    cooldown: getProviderCooldownState(providerId),
  };
}

export function recordProviderSuccess(providerId: ProviderId, durationMs: number): void {
  const state = getState(providerId);
  state.consecutiveRateLimits = 0;
  state.cooldownUntilMs = 0;
  state.lastRateLimitCode = undefined;
  state.lastRateLimitDiagnostic = undefined;
  state.lastFailureCode = undefined;
  state.lastSuccessAt = Date.now();

  if (Number.isFinite(durationMs) && durationMs > 0 && durationMs <= 60_000) {
    state.durationHistoryMs.push(Math.round(durationMs));
    if (state.durationHistoryMs.length > MAX_HISTORY_SAMPLES) {
      state.durationHistoryMs.shift();
    }
  }
}

export function computeMedianMs(samples: number[]): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function getProviderEtaEstimate(
  providerId: ProviderId,
  options?: {
    elapsedMs?: number;
    stage?: ProcessingState;
    cached?: boolean;
    queuedAhead?: number;
    throttleDelayMs?: number;
    cooldownRemainingMs?: number;
  }
): InspectionEtaEstimate {
  if (options?.cached) {
    return {
      estimatedTotalMs: 250,
      estimatedRemainingMs: 100,
      source: "cache",
      sampleCount: getState(providerId).durationHistoryMs.length,
    };
  }

  if (typeof options?.cooldownRemainingMs === "number" && options.cooldownRemainingMs > 0) {
    return {
      estimatedTotalMs: options.cooldownRemainingMs,
      estimatedRemainingMs: options.cooldownRemainingMs,
      source: "cooldown",
      sampleCount: getState(providerId).durationHistoryMs.length,
      cooldownRemainingMs: options.cooldownRemainingMs,
    };
  }

  const state = getState(providerId);
  const policy = getPolicy(providerId);
  const sampleCount = state.durationHistoryMs.length;
  const median = sampleCount >= 2 ? computeMedianMs(state.durationHistoryMs) : null;
  const baseMs = median ?? policy.conservativeMs;
  const source: InspectionEtaEstimate["source"] = median !== null ? "history" : "conservative";

  const queuedAhead = options?.queuedAhead ?? 0;
  const queuePenaltyMs = queuedAhead > 0 ? queuedAhead * baseMs : 0;
  const throttleMs = options?.throttleDelayMs ?? 0;
  const estimatedTotalMs = baseMs + queuePenaltyMs + throttleMs;

  const elapsedMs = Math.max(0, options?.elapsedMs ?? 0);
  const estimatedRemainingMs =
    elapsedMs >= estimatedTotalMs ? null : Math.max(0, estimatedTotalMs - elapsedMs);

  return {
    estimatedTotalMs,
    estimatedRemainingMs,
    source,
    sampleCount,
    ...(queuedAhead > 0 ? { queuedAhead } : {}),
  };
}

export function buildRateLimitError(
  providerId: ProviderId,
  capability: ProviderCapability,
  cooldown: {
    code?: "RATE_LIMITED" | "BOT_CHALLENGE";
    retryAfterSeconds: number;
    retryAt: string;
    diagnosticDetail?: string;
  },
  stage = "provider_rate_limit_cooldown"
): AppError {
  const message =
    providerId === "youtube"
      ? "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link."
      : `${capability.name} temporarily rate-limited automated requests. Please wait before trying again.`;

  return new AppError(cooldown.code ?? "RATE_LIMITED", message, 429, capability, {
    stage,
    retryAfterSeconds: cooldown.retryAfterSeconds,
    retryAt: cooldown.retryAt,
    diagnosticDetail:
      cooldown.diagnosticDetail ||
      `Provider cooldown active for another ${cooldown.retryAfterSeconds}s.`,
  });
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError("CANCELLED", "Request was cancelled.", 499));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError("CANCELLED", "Request was cancelled.", 499));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pumpQueue(providerId: ProviderId): void {
  const state = getState(providerId);
  const policy = getPolicy(providerId);
  while (state.active < policy.maxConcurrent && state.queue.length > 0) {
    const waiter = state.queue.shift()!;
    state.active += 1;
    waiter.cleanup();
    waiter.resolve();
  }
}

export async function runWithProviderSlot<T>(
  providerId: ProviderId,
  capability: ProviderCapability,
  options: {
    signal?: AbortSignal;
    onQueueWait?: (info: {
      reason: "slot_queue" | "provider_throttle";
      queuedAhead: number;
      waitMs: number;
    }) => void;
    fn: () => Promise<T>;
  }
): Promise<T> {
  const cooldown = getProviderCooldownState(providerId);
  if (cooldown.active && cooldown.retryAt) {
    throw buildRateLimitError(
      providerId,
      capability,
      {
        code: cooldown.code,
        retryAfterSeconds: cooldown.retryAfterSeconds,
        retryAt: cooldown.retryAt,
        diagnosticDetail: cooldown.diagnosticDetail,
      },
      providerId === "youtube" ? "youtube_rate_limit_cooldown" : "provider_rate_limit_cooldown"
    );
  }

  const state = getState(providerId);
  const policy = getPolicy(providerId);

  if (state.active >= policy.maxConcurrent) {
    if (state.queue.length >= policy.maxQueueSize) {
      throw new AppError(
        "RATE_LIMITED",
        `The ${capability.name} inspection queue is currently busy. Please try again in a few seconds.`,
        429,
        capability,
        {
          stage: "provider_queue_full",
          retryAfterSeconds: 5,
          retryAt: new Date(Date.now() + 5000).toISOString(),
        }
      );
    }

    const queuedAhead = state.queue.length + 1;
    options.onQueueWait?.({
      reason: "slot_queue",
      queuedAhead,
      waitMs: queuedAhead * policy.conservativeMs,
    });

    await new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new AppError("CANCELLED", "Request was cancelled.", 499, capability));
        return;
      }

      const waiter: QueueWaiter = {
        resolve,
        reject,
        cleanup: () => {},
      };

      const onAbort = () => {
        const idx = state.queue.indexOf(waiter);
        if (idx !== -1) {
          state.queue.splice(idx, 1);
        }
        waiter.cleanup();
        reject(new AppError("CANCELLED", "Request was cancelled.", 499, capability));
      };

      waiter.cleanup = () => {
        options.signal?.removeEventListener("abort", onAbort);
      };

      options.signal?.addEventListener("abort", onAbort, { once: true });
      state.queue.push(waiter);
    });
  } else {
    state.active += 1;
  }

  try {
    // Re-check cooldown after waking from queue in case the preceding job triggered a rate limit
    const postQueueCooldown = getProviderCooldownState(providerId);
    if (postQueueCooldown.active && postQueueCooldown.retryAt) {
      throw buildRateLimitError(
        providerId,
        capability,
        {
          code: postQueueCooldown.code,
          retryAfterSeconds: postQueueCooldown.retryAfterSeconds,
          retryAt: postQueueCooldown.retryAt,
          diagnosticDetail: postQueueCooldown.diagnosticDetail,
        },
        providerId === "youtube" ? "youtube_rate_limit_cooldown" : "provider_rate_limit_cooldown"
      );
    }

    // Enforce minimum spacing between uncached upstream hits per provider
    if (policy.minIntervalMs > 0 && state.lastStartedAt > 0) {
      const waitMs = state.lastStartedAt + policy.minIntervalMs - Date.now();
      if (waitMs > 0) {
        options.onQueueWait?.({
          reason: "provider_throttle",
          queuedAhead: 0,
          waitMs,
        });
        await waitWithAbort(waitMs, options.signal);
      }
    }

    state.lastStartedAt = Date.now();
    return await options.fn();
  } finally {
    state.active = Math.max(0, state.active - 1);
    pumpQueue(providerId);
  }
}

export function getRequestManagerSnapshot() {
  const snapshot: Record<
    string,
    {
      active: number;
      queued: number;
      consecutiveRateLimits: number;
      cooldownActive: boolean;
      historySamples: number;
    }
  > = {};

  for (const [providerId, state] of states.entries()) {
    snapshot[providerId] = {
      active: state.active,
      queued: state.queue.length,
      consecutiveRateLimits: state.consecutiveRateLimits,
      cooldownActive: state.cooldownUntilMs > Date.now(),
      historySamples: state.durationHistoryMs.length,
    };
  }
  return snapshot;
}
