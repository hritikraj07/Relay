import type {
  AudioFormatOption,
  InspectionCapabilityStatus,
  InstagramUiState,
  MediaMetadata,
  ProcessingState,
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

export type ProviderStageCallback = (stage: ProcessingState, detail?: string) => void;

export interface MediaProvider {
  readonly capability: ProviderCapability;
  canHandle(url: URL): boolean;
  validate(ref: ResolvedMediaReference): Promise<void>;
  getMetadata(
    ref: ResolvedMediaReference,
    signal?: AbortSignal,
    onStage?: ProviderStageCallback
  ): Promise<MediaMetadata>;
  inspect?(
    ref: ResolvedMediaReference,
    signal?: AbortSignal,
    onStage?: ProviderStageCallback
  ): Promise<ProviderInspectionResult>;
  prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult>;
}
