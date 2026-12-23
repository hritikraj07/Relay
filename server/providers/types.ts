import type {
  AudioFormatOption,
  InspectionCapabilityStatus,
  InstagramUiState,
  MediaMetadata,
  ProviderCapability,
  ResolvedMediaReference,
  VideoFormatOption,
} from "../../shared/types.js";

export interface DownloadProgressUpdate {
  status: "preparing_media" | "processing";
  progressPercent: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
}

export interface PrepareDownloadParams {
  sourceUrl: string;
  normalizedUrl: string;
  mediaKind: "video" | "audio";
  formatId: string;
  videoFormat?: VideoFormatOption;
  audioFormat?: AudioFormatOption;
  outputBasePath: string; // Full path without extension inside config.tempDir
  signal: AbortSignal;
  onProgress: (update: DownloadProgressUpdate) => void;
}

export interface PreparedDownloadResult {
  filePath: string;
  extension: string;
  mimeType: string;
  fileSizeBytes: number;
}

export interface ProviderInspectionResult {
  media?: MediaMetadata;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
}

export interface MediaProvider {
  readonly capability: ProviderCapability;
  canHandle(url: URL): boolean;
  validate(ref: ResolvedMediaReference): Promise<void>;
  getMetadata(ref: ResolvedMediaReference, signal?: AbortSignal): Promise<MediaMetadata>;
  inspect?(ref: ResolvedMediaReference, signal?: AbortSignal): Promise<ProviderInspectionResult>;
  prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult>;
}
