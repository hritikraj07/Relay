import type { ProcessingState } from "@shared/types";

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "Unknown";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const decimals = idx === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "Unavailable";
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${Math.round(seconds)}s left`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  if (mins < 60) return `${mins}m ${secs}s left`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m left`;
}

export function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function getProcessingStateLabel(state: ProcessingState): string {
  switch (state) {
    case "idle":
      return "Idle";
    case "validating_url":
      return "Validating URL";
    case "connecting_worker":
      return "Waiting for extraction worker";
    case "detecting_platform":
      return "Detecting provider";
    case "checking_cache":
      return "Checking cached metadata";
    case "identifying_source":
      return "Recognizing URL format";
    case "resolving_shared_link":
      return "Resolving shared link";
    case "fetching_metadata":
      return "Inspecting media metadata";
    case "retrying_fallback":
      return "Retrying extraction";
    case "loading_formats":
      return "Discovering available formats";
    case "preparing_options":
      return "Preparing download options";
    case "queued":
      return "Waiting for an available extraction slot...";
    case "preparing_media":
      return "Preparing media";
    case "processing":
      return "Downloading";
    case "download_ready":
      return "Download ready";
    case "browser_saving":
    case "downloading":
      return "Browser saving";
    case "completed":
      return "Inspection complete";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}
