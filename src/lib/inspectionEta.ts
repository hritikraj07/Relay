import type {
  InspectionEtaEstimate,
  ProcessingState,
  ProviderId,
} from "@shared/types";

const HISTORY_STORAGE_KEY = "relay_inspection_history_v1";
const MAX_CLIENT_SAMPLES = 20;

const STAGE_MIN_PERCENT: Partial<Record<ProcessingState, number>> = {
  validating_url: 8,
  connecting_worker: 14,
  detecting_platform: 22,
  checking_cache: 30,
  resolving_shared_link: 38,
  fetching_metadata: 48,
  loading_formats: 82,
  preparing_options: 92,
  completed: 100,
};

const STAGE_FALLBACK_WEIGHT: Partial<Record<ProcessingState, number>> = {
  validating_url: 8,
  connecting_worker: 15,
  detecting_platform: 25,
  checking_cache: 35,
  resolving_shared_link: 45,
  fetching_metadata: 58,
  loading_formats: 84,
  preparing_options: 94,
  completed: 100,
};

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function readHistoryMap(): Partial<Record<ProviderId, number[]>> {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Partial<Record<ProviderId, number[]>>)
      : {};
  } catch {
    return {};
  }
}

export function recordClientInspectionDuration(
  providerId: ProviderId,
  durationMs: number
): void {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 90_000) return;
  try {
    const map = readHistoryMap();
    const list = Array.isArray(map[providerId]) ? [...map[providerId]!] : [];
    list.push(Math.round(durationMs));
    while (list.length > MAX_CLIENT_SAMPLES) {
      list.shift();
    }
    map[providerId] = list;
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

export function getClientHistoryEstimate(
  providerId?: ProviderId
): { medianMs: number; sampleCount: number } | null {
  if (!providerId) return null;
  const list = readHistoryMap()[providerId];
  if (!Array.isArray(list) || list.length < 2) return null;
  const medianMs = computeMedian(list.filter((n) => Number.isFinite(n) && n > 0));
  return medianMs !== null ? { medianMs, sampleCount: list.length } : null;
}

export function resolveEffectiveEta(params: {
  providerId?: ProviderId;
  serverEta?: InspectionEtaEstimate | null;
}): {
  estimatedTotalMs: number | null;
  source: InspectionEtaEstimate["source"];
  sampleCount: number;
} {
  const { providerId, serverEta } = params;
  const clientHist = getClientHistoryEstimate(providerId);

  if (serverEta) {
    if (serverEta.source === "cache" || serverEta.source === "cooldown") {
      return {
        estimatedTotalMs: serverEta.estimatedTotalMs,
        source: serverEta.source,
        sampleCount: serverEta.sampleCount,
      };
    }

    if (serverEta.source === "history" && serverEta.estimatedTotalMs !== null) {
      // Blend server and client rolling medians if both exist
      const blended =
        clientHist !== null && !(serverEta.queuedAhead && serverEta.queuedAhead > 0)
          ? Math.round((serverEta.estimatedTotalMs + clientHist.medianMs) / 2)
          : serverEta.estimatedTotalMs;
      return {
        estimatedTotalMs: blended,
        source: "history",
        sampleCount: Math.max(serverEta.sampleCount, clientHist?.sampleCount ?? 0),
      };
    }

    if (clientHist !== null && !(serverEta.queuedAhead && serverEta.queuedAhead > 0)) {
      return {
        estimatedTotalMs: clientHist.medianMs,
        source: "history",
        sampleCount: clientHist.sampleCount,
      };
    }

    return {
      estimatedTotalMs: serverEta.estimatedTotalMs,
      source: serverEta.source,
      sampleCount: serverEta.sampleCount,
    };
  }

  if (clientHist !== null) {
    return {
      estimatedTotalMs: clientHist.medianMs,
      source: "history",
      sampleCount: clientHist.sampleCount,
    };
  }

  return {
    estimatedTotalMs: null,
    source: "unknown",
    sampleCount: 0,
  };
}

export function formatRemainingDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  if (totalSeconds < 60) {
    return totalSeconds === 1 ? "1 second" : `${totalSeconds} seconds`;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (secs === 0) {
    return mins === 1 ? "1 minute" : `${mins} minutes`;
  }
  return `${mins} minute${mins === 1 ? "" : "s"} ${secs} seconds`;
}

export function computeInspectionProgressView(params: {
  phase: ProcessingState;
  stageLabel?: string | null;
  elapsedMs: number;
  estimatedTotalMs: number | null;
  source: InspectionEtaEstimate["source"];
}): {
  etaText: string;
  progressPercent: number | null;
} {
  const { phase, stageLabel, elapsedMs, estimatedTotalMs, source } = params;

  if (phase === "completed") {
    return {
      etaText: "Inspection complete",
      progressPercent: 100,
    };
  }

  if (phase === "queued") {
    if (estimatedTotalMs !== null && elapsedMs < estimatedTotalMs * 0.95) {
      const rem = estimatedTotalMs - elapsedMs;
      return {
        etaText: `Estimated time remaining: ~${formatRemainingDuration(rem)}`,
        progressPercent: null,
      };
    }
    if (stageLabel?.toLowerCase().includes("youtube availability")) {
      return {
        etaText: "Waiting for YouTube availability...",
        progressPercent: null,
      };
    }
    return {
      etaText: "Estimating remaining time...",
      progressPercent: null,
    };
  }

  if (phase === "retrying_fallback") {
    return {
      etaText: "Waiting for provider response...",
      progressPercent: null,
    };
  }

  if (source === "cache") {
    return {
      etaText: "Almost done...",
      progressPercent: STAGE_MIN_PERCENT[phase] ?? 90,
    };
  }

  if (source === "unknown" || estimatedTotalMs === null || estimatedTotalMs <= 0) {
    return {
      etaText: "Estimating remaining time...",
      progressPercent: null,
    };
  }

  // If the request exceeds the estimated time, never stall at 0s or jump to 100%.
  if (elapsedMs >= estimatedTotalMs * 0.96) {
    if (phase === "loading_formats" || phase === "preparing_options") {
      return {
        etaText: "Almost done...",
        progressPercent: STAGE_MIN_PERCENT[phase] ?? 90,
      };
    }
    return {
      etaText: "Waiting for provider response...",
      progressPercent: null,
    };
  }

  const remainingMs = Math.max(0, estimatedTotalMs - elapsedMs);
  const etaText =
    remainingMs <= 1800
      ? "Almost done..."
      : source === "conservative"
        ? `Estimated time remaining: ~${formatRemainingDuration(remainingMs)} (approx.)`
        : `Estimated time remaining: ${formatRemainingDuration(remainingMs)}`;

  const floor = STAGE_MIN_PERCENT[phase] ?? 10;
  const weight = STAGE_FALLBACK_WEIGHT[phase] ?? floor;
  const ratioPercent = Math.round((elapsedMs / estimatedTotalMs) * 88);
  const progressPercent = Math.min(94, Math.max(floor, Math.min(weight + 18, ratioPercent)));

  return {
    etaText,
    progressPercent,
  };
}
