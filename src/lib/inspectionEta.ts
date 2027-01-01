import type {
  InspectionEtaEstimate,
  ProcessingState,
  ProviderId,
} from "@shared/types";

const HISTORY_STORAGE_KEY = "relay_inspection_history_v1";
const MAX_CLIENT_SAMPLES = 20;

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
  return totalSeconds === 1 ? "1 second" : `${totalSeconds} seconds`;
}

export function computeInspectionProgressView(params: {
  phase: ProcessingState;
  elapsedMs: number;
  estimatedTotalMs: number | null;
  source: InspectionEtaEstimate["source"];
}): {
  etaText: string;
  progressPercent: number | null;
} {
  const { phase, elapsedMs, estimatedTotalMs, source } = params;

  if (phase === "completed") {
    return {
      etaText: "Done",
      progressPercent: 100,
    };
  }

  // Indeterminate loading bar whenever no reliable byte-level percentage exists;
  // do not fabricate fake percentage growth between stages.
  if (
    source === "unknown" ||
    estimatedTotalMs === null ||
    estimatedTotalMs <= 0 ||
    elapsedMs >= estimatedTotalMs
  ) {
    return {
      etaText: "Estimating time remaining...",
      progressPercent: null,
    };
  }

  const remainingMs = Math.max(1000, estimatedTotalMs - elapsedMs);
  return {
    etaText: `Estimated time remaining: ~${formatRemainingDuration(remainingMs)}`,
    progressPercent: null,
  };
}
