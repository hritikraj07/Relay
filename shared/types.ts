export type ProviderId =
  | "youtube"
  | "vimeo"
  | "soundcloud"
  | "reddit"
  | "archive-org"
  | "direct-media"
  | "instagram"
  | "tiktok"
  | "facebook"
  | "x";

export type MediaTypeKind = "video" | "audio";

export type AuthRequirement = "none" | "optional_api_key" | "user_account_restricted";

export type UrlCategory =
  | "canonical"
  | "short"
  | "share"
  | "redirect"
  | "embed"
  | "playlist"
  | "collection"
  | "profile"
  | "story"
  | "cdn"
  | "direct";

export interface ResolvedMediaReference {
  originalUrl: string;
  normalizedUrl: string;
  canonicalUrl: string;
  finalUrl: string;
  initialPlatform: ProviderId | "shortener" | "unknown";
  platform: ProviderId | "unknown";
  urlCategory: UrlCategory;
  mediaKindHint: "video" | "audio" | "playlist" | "image" | "text" | "unknown";
  identifiers: Record<string, string>;
  redirected: boolean;
  redirectHops: Array<{ url: string; status: number }>;
}

export interface ProviderCapability {
  id: ProviderId;
  name: string;
  urlPatterns: string[];
  availabilityScope?: "public" | "connected_account_only" | "restricted";
  urlRecognitionSupported: boolean;
  redirectResolutionSupported: boolean;
  playlistSupported: boolean;
  supportedMediaTypes: MediaTypeKind[];
  metadataSupported: boolean;
  downloadPermitted: boolean;
  audioExtractionPermitted: boolean;
  qualitySelectionAvailable: boolean;
  authRequired: AuthRequirement;
  downloadMethods: string[];
  restrictions: string;
  officialRoute?: {
    label: string;
    url: string;
  };
}

export interface VideoFormatOption {
  id: string;
  label: string;
  resolutionHeight: number | null;
  width: number | null;
  height: number | null;
  container: "mp4" | "webm" | "mov" | "mkv" | "unknown";
  videoCodec: string | null;
  audioCodec: string | null;
  fps: number | null;
  filesizeBytes: number | null;
  filesizeEstimated: boolean;
  hasAudio: boolean;
  requiresMerge: boolean;
  qualityRank: number;
  technicalNote?: string;
}

export interface AudioFormatOption {
  id: string;
  label: string;
  container: "mp3" | "m4a" | "wav" | "aac" | "opus" | "ogg" | "flac" | "original";
  codec: string | null;
  bitrateKbps: number | null;
  sourceBitrateKbps: number | null;
  isTranscoded: boolean;
  filesizeBytes: number | null;
  filesizeEstimated: boolean;
}

export type NormalizedFormatType = "video+audio" | "video" | "audio";

export type NormalizedDownloadCapability =
  | "direct"
  | "ffmpeg_merge"
  | "ffmpeg_transcode";

export interface NormalizedFormatItem {
  formatId: string;
  extension: string;
  formatType: NormalizedFormatType;
  resolution: string | null;
  qualityLabel: string;
  videoCodec: string | null;
  audioCodec: string | null;
  bitrate: number | null;
  exactSize: number | null;
  approximateSize: number | null;
  downloadCapability: NormalizedDownloadCapability;
  requiresMerge: boolean;
  fps: number | null;
}

export interface NormalizedMediaInspection {
  success: true;
  source: ProviderId;
  canonicalUrl: string;
  title: string;
  thumbnail: string | null;
  uploader: string | null;
  duration: number | null;
  description: string | null;
  availableFormats: NormalizedFormatItem[];
  availableQualities: string[];
  videoFormats: NormalizedFormatItem[];
  audioFormats: NormalizedFormatItem[];
  selectedFormat: NormalizedFormatItem | null;
  fileSize: number | null;
  approximateFileSize: number | null;
  resolution: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  bitrate: number | null;
  requiresMerge: boolean;
}

export interface MediaMetadata {
  id: string;
  providerId: ProviderId;
  providerName: string;
  sourceUrl: string;
  normalizedUrl: string;
  title: string;
  creator: string | null;
  description?: string | null;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  mediaType: "video" | "audio" | "video+audio";
  videoFormats: VideoFormatOption[];
  audioFormats: AudioFormatOption[];
  warnings: string[];
}

export type ProcessingState =
  | "idle"
  | "validating_url"
  | "connecting_worker"
  | "detecting_platform"
  | "checking_cache"
  | "identifying_source"
  | "resolving_shared_link"
  | "queued"
  | "fetching_metadata"
  | "retrying_fallback"
  | "loading_formats"
  | "preparing_options"
  | "preparing_media"
  | "processing"
  | "download_ready"
  | "browser_saving"
  | "downloading"
  | "completed"
  | "failed"
  | "cancelled";

export type FilenameConvention = "title_quality" | "title_creator" | "title_only";

export interface DownloadJob {
  id: string;
  mediaId: string;
  providerId: ProviderId;
  providerName: string;
  sourceUrl: string;
  title: string;
  creator: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  mediaKind: MediaTypeKind;
  formatId: string;
  formatLabel: string;
  container: string;
  qualityLabel: string;
  filenameConvention: FilenameConvention;
  outputFilename: string;
  status: ProcessingState;
  progressPercent: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  fileSizeBytes: number | null;
  fileAvailable: boolean;
  expiresAt: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface InspectionTimings {
  workerDurationMs?: number;
  extractionMs?: number;
  resolveUrlMs?: number;
  cacheCheckMs?: number;
  queueWaitMs?: number;
  subprocessCount?: number;
  cached?: boolean;
}

export interface InspectUrlResponse {
  ok: true;
  success?: true;
  media?: MediaMetadata;
  normalized?: NormalizedMediaInspection;
  capability: ProviderCapability;
  resolution: ResolvedMediaReference;
  capabilityStatus: InspectionCapabilityStatus;
  instagramState?: InstagramUiState;
  cached: boolean;
  timings?: InspectionTimings;
}

export interface InspectionEtaEstimate {
  estimatedTotalMs: number | null;
  estimatedRemainingMs: number | null;
  source: "cache" | "history" | "conservative" | "cooldown" | "unknown";
  sampleCount: number;
  queuedAhead?: number;
  cooldownRemainingMs?: number;
}

export type InspectionStreamEvent =
  | {
      type: "stage";
      stage: ProcessingState;
      label: string;
      providerId?: ProviderId;
      elapsedMs: number;
      eta?: InspectionEtaEstimate;
    }
  | {
      type: "complete";
      data: InspectUrlResponse;
    }
  | {
      type: "error";
      status: number;
      error: ApiErrorResponse;
    };

export type ApiErrorCode =
  | "INVALID_URL"
  | "SSRF_BLOCKED"
  | "UNKNOWN_PLATFORM"
  | "UNSUPPORTED_PLATFORM"
  | "UNSUPPORTED_URL_FORMAT"
  | "UNSUPPORTED_MEDIA"
  | "REDIRECT_FAILED"
  | "REDIRECT_LOOP"
  | "UNSAFE_REDIRECT"
  | "MEDIA_NOT_FOUND"
  | "MEDIA_DELETED"
  | "PRIVATE_CONTENT"
  | "REGION_RESTRICTED"
  | "AUTHENTICATION_REQUIRED"
  | "ACCESS_RESTRICTED"
  | "DOWNLOAD_NOT_PERMITTED"
  | "AUTH_REQUIRED"
  | "NO_FORMATS"
  | "NO_AVAILABLE_FORMATS"
  | "NO_DOWNLOADABLE_MEDIA"
  | "FORMAT_UNAVAILABLE"
  | "FILE_TOO_LARGE"
  | "DURATION_EXCEEDED"
  | "TIMEOUT"
  | "NETWORK_TIMEOUT"
  | "EXTRACTION_TIMEOUT"
  | "NETWORK_ERROR"
  | "CANCELLED"
  | "RATE_LIMITED"
  | "BOT_CHALLENGE"
  | "NOT_FOUND"
  | "FILE_EXPIRED"
  | "MEDIA_UNAVAILABLE"
  | "VIDEO_UNAVAILABLE"
  | "PROVIDER_UNAVAILABLE"
  | "BINARY_UNAVAILABLE"
  | "EXTRACTOR_UNAVAILABLE"
  | "EXTRACTION_FAILED"
  | "WORKER_NOT_CONFIGURED"
  | "WORKER_UNREACHABLE"
  | "WORKER_UNAVAILABLE"
  | "WORKER_AUTH_ERROR"
  | "WORKER_TIMEOUT"
  | "MALFORMED_WORKER_RESPONSE"
  | "INVALID_WORKER_RESPONSE"
  | "PROCESSING_FAILED"
  | "BAD_REQUEST"
  | "INSTAGRAM_AUTH_REQUIRED"
  | "INSTAGRAM_TOKEN_EXPIRED"
  | "INSTAGRAM_NOT_OWNED"
  | "INSTAGRAM_MEDIA_RESTRICTED"
  | "INSTAGRAM_UNSUPPORTED_TYPE"
  | "INSTAGRAM_URL_EXPIRED";

export type InstagramUiState =
  | "public_access_restricted"
  | "connect_account"
  | "auth_expired"
  | "not_owned_public"
  | "media_restricted"
  | "unsupported_content"
  | "expired_cdn_url";

export type InspectionPipelineStage =
  | "URL_RECOGNIZED"
  | "URL_RESOLVED"
  | "METADATA_RETRIEVED"
  | "AUTHENTICATION_REQUIRED"
  | "ACCESS_RESTRICTED"
  | "DOWNLOAD_PERMITTED"
  | "UNSUPPORTED";

export interface RetrievalMethodAttempt {
  method:
    | "direct_cdn"
    | "data_export_library"
    | "instagram_graph_api"
    | "meta_oembed"
    | "tiktok_oembed"
    | "x_oembed"
    | "vimeo_api"
    | "vimeo_embed"
    | "vimeo_oembed"
    | "reddit_oauth"
    | "yt_dlp_web"
    | "gallery_dl_web"
    | "provider_native";
  label: string;
  status:
    | "succeeded"
    | "requires_authentication"
    | "access_restricted"
    | "not_applicable"
    | "missing_credentials"
    | "not_found"
    | "tool_unavailable"
    | "rate_limited"
    | "failed";
  detail: string;
  missingCredentials?: string[];
}

export interface InspectionCapabilityStatus {
  urlRecognized: boolean;
  urlResolved: boolean;
  metadataAvailable: boolean;
  formatsAvailable: boolean;
  downloadPermitted: boolean;
  authenticationRequired: boolean;
  accessRestricted: boolean;
  unsupportedByProvider: boolean;
  contentTypeLabel: string;
  reason: string;
  stages: InspectionPipelineStage[];
  authRequiredFor?: string | null;
  attemptedMethods?: RetrievalMethodAttempt[];
  instagramState?: InstagramUiState;
}

export interface InstagramAuthStatus {
  oauthConfigured: boolean;
  missingConfig: string[];
  metaOembedConfigured: boolean;
  missingOembedConfig: string[];
  redirectUri: string;
  requiredScopes: string[];
  connected: boolean;
  expired: boolean;
  expiresAt: string | null;
  account: {
    userId: string;
    username: string;
    accountType: string;
  } | null;
}

export interface InstagramMediaItem {
  id: string;
  caption: string | null;
  mediaType: "VIDEO" | "IMAGE" | "CAROUSEL_ALBUM";
  mediaUrl: string | null;
  permalink: string;
  thumbnailUrl: string | null;
  timestamp: string | null;
  hasDownloadableVideo: boolean;
}

export interface ApiErrorResponse {
  ok: false;
  code: string;
  message: string;
  requestId?: string;
  stage?: string;
  diagnosticDetail?: string;
  retryAfterSeconds?: number;
  retryAt?: string;
  timings?: InspectionTimings;
  provider?: ProviderCapability;
  officialRoute?: {
    label: string;
    url: string;
  };
  instagramState?: InstagramUiState;
  instagramAuth?: InstagramAuthStatus;
  resolution?: ResolvedMediaReference;
  capabilityStatus?: InspectionCapabilityStatus;
}

export interface ServerStorageInfo {
  tempFileCount: number;
  totalTempBytes: number;
  cleanupTtlMinutes: number;
  maxFileSizeBytes: number;
  maxDurationSeconds: number;
}

export type ThemeMode = "light" | "dark" | "system";

export interface UserPreferences {
  theme: ThemeMode;
  defaultMediaType: MediaTypeKind;
  defaultVideoContainer: "mp4" | "webm" | "best";
  defaultAudioFormat: "mp3" | "m4a" | "wav" | "aac" | "original";
  preferredQuality: "best" | "1080" | "720" | "480" | "360";
  filenameConvention: FilenameConvention;
}

export interface BinaryToolHealth {
  name: "yt-dlp" | "gallery-dl" | "ffmpeg" | "ffprobe";
  available: boolean;
  version: string | null;
  resolvedPath?: string | null;
  error: string | null;
}

export interface CredentialStatusItem {
  envVar: string;
  requiredFor: string;
  configured: boolean;
  required: boolean;
}

export type ProviderOperationalStatus =
  | "ready"
  | "partial_needs_config"
  | "temporarily_unavailable"
  | "missing_dependency"
  | "restricted";

export interface ProviderDiagnosticReport {
  id: ProviderId;
  name: string;
  urlDetectionSupported: boolean;
  backendAvailable: boolean;
  status: ProviderOperationalStatus;
  requiredDependencies: Array<{ name: string; available: boolean }>;
  requiredEnvVars: CredentialStatusItem[];
  capabilities: {
    metadata: boolean;
    formats: boolean;
    download: boolean;
    audioExtraction: boolean;
  };
  unavailableReasons: string[];
  setupInstructions: string;
  testable: boolean;
  connectionSummary: string;
}

export interface ProviderTestResult {
  providerId: ProviderId;
  ok: boolean;
  status: "connected" | "partial" | "temporarily_unavailable" | "missing_credentials" | "failed";
  checkedAt: string;
  summary: string;
  details: string[];
}

export interface SystemHealthReport {
  ok: boolean;
  checkedAt: string;
  backend: {
    ok: boolean;
    nodeVersion: string;
    uptimeSeconds: number;
  };
  tools: {
    ytDlp: BinaryToolHealth;
    galleryDl: BinaryToolHealth;
    ffmpeg: BinaryToolHealth;
    ffprobe: BinaryToolHealth;
  };
  storage: {
    tempDirWritable: boolean;
    dataDirWritable: boolean;
    tempFileCount: number;
    totalTempBytes: number;
  };
  downloads: {
    permittedProviders: number;
    restrictedProviders: number;
    totalProviders: number;
  };
  endpoints: {
    health: boolean;
    providers: boolean;
    inspect: boolean;
    downloads: boolean;
  };
}
