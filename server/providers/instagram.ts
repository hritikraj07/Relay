import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  AudioFormatOption,
  InspectionCapabilityStatus,
  InspectionPipelineStage,
  MediaMetadata,
  ProviderCapability,
  ResolvedMediaReference,
  RetrievalMethodAttempt,
  VideoFormatOption,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { safeFetch } from "../security/ssrf.js";
import { instagramAuth } from "../services/instagramAuth.js";
import { jobStore, type StoredJobRecord } from "../services/jobStore.js";
import { AppError, isAppError } from "../utils/errors.js";
import { assertSafeExtension } from "../utils/filename.js";
import { isBinaryMissingError, runSafeBinary } from "../utils/mediaTools.js";
import type {
  MediaProvider,
  PrepareDownloadParams,
  PreparedDownloadResult,
  ProviderInspectionResult,
} from "./types.js";
import { buildYtDlpMetadata, downloadWithYtDlp, inspectWithYtDlp } from "./ytdlpHelper.js";

const INSTAGRAM_APP_HOSTS = new Set(["instagram.com", "m.instagram.com", "instagr.am"]);

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  bit_rate?: string;
}

interface ProbeOutput {
  format?: {
    duration?: string;
    size?: string;
  };
  streams?: ProbeStream[];
}

export type InstagramUrlKind =
  | { kind: "post_or_reel"; shortcode: string }
  | { kind: "story_or_highlight" }
  | { kind: "profile_or_other" }
  | { kind: "cdn_url" };

export function extractInstagramShortcode(rawPathOrUrl: string): string | null {
  let pathname = rawPathOrUrl;
  try {
    pathname = new URL(rawPathOrUrl).pathname;
  } catch {
    // treat as pathname
  }
  const match = pathname.match(
    /\/(?:[a-zA-Z0-9._]+\/)?(?:p|reel|reels|tv)\/([a-zA-Z0-9_-]{5,})/i
  );
  return match ? match[1] : null;
}

export function classifyInstagramUrl(url: URL): InstagramUrlKind {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host.endsWith(".cdninstagram.com") || host === "cdninstagram.com") {
    return { kind: "cdn_url" };
  }
  if (/^\/stories\//i.test(url.pathname) || /^\/s\//i.test(url.pathname)) {
    return { kind: "story_or_highlight" };
  }
  const shortcode = extractInstagramShortcode(url.pathname);
  if (shortcode) {
    return { kind: "post_or_reel", shortcode };
  }
  return { kind: "profile_or_other" };
}

function parseFps(rate: string | undefined): number | null {
  if (!rate || !rate.includes("/")) return null;
  const [n, d] = rate.split("/").map(Number.parseFloat);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null;
  const fps = Math.round(n / d);
  return fps > 0 && fps <= 240 ? fps : null;
}

async function probeRemoteMedia(
  mediaUrl: string,
  capability: ProviderCapability,
  signal?: AbortSignal
): Promise<{
  sizeBytes: number | null;
  durationSeconds: number | null;
  videoStream?: ProbeStream;
  audioStream?: ProbeStream;
}> {
  let sizeBytes: number | null = null;
  const { response: headRes, finalUrl } = await safeFetch(mediaUrl, {
    method: "HEAD",
    timeoutMs: 10000,
    signal,
  });

  let effectiveRes = headRes;
  if (headRes.status === 405 || headRes.status === 501) {
    await headRes.body?.cancel().catch(() => {});
    const rangeGet = await safeFetch(finalUrl, {
      method: "GET",
      headers: { Range: "bytes=0-1" },
      timeoutMs: 10000,
      signal,
    });
    effectiveRes = rangeGet.response;
  }
  await effectiveRes.body?.cancel().catch(() => {});

  if (effectiveRes.status === 403 || effectiveRes.status === 404 || effectiveRes.status === 410) {
    throw new AppError(
      "INSTAGRAM_URL_EXPIRED",
      "The Instagram media URL has expired or is no longer accessible. Re-inspect the post from your connected account or import from your official export.",
      410,
      capability,
      { instagramState: "expired_cdn_url", instagramAuth: instagramAuth.getAuthStatus() }
    );
  }

  const ct = (effectiveRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (ct.startsWith("image/")) {
    throw new AppError(
      "INSTAGRAM_UNSUPPORTED_TYPE",
      "This Instagram CDN URL points to a static image rather than a video or audio stream.",
      400,
      capability,
      { instagramState: "unsupported_content", instagramAuth: instagramAuth.getAuthStatus() }
    );
  }

  const lenHeader = effectiveRes.headers.get("content-length");
  if (lenHeader) {
    const parsed = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(parsed) && parsed > 0) sizeBytes = parsed;
  }

  return runFfprobeSafe(finalUrl, sizeBytes, signal);
}

async function runFfprobeSafe(
  target: string,
  initialSizeBytes: number | null,
  signal?: AbortSignal
): Promise<{
  sizeBytes: number | null;
  durationSeconds: number | null;
  videoStream?: ProbeStream;
  audioStream?: ProbeStream;
}> {
  let sizeBytes = initialSizeBytes;
  let durationSeconds: number | null = null;
  let videoStream: ProbeStream | undefined;
  let audioStream: ProbeStream | undefined;

  try {
    const probe = await runSafeBinary(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", target],
      { timeoutMs: 12000, signal }
    );
    if (probe.exitCode === 0 && probe.stdout.trim()) {
      const data = JSON.parse(probe.stdout) as ProbeOutput;
      if (data.format?.duration) {
        const d = Math.round(Number.parseFloat(data.format.duration));
        if (Number.isFinite(d) && d > 0) durationSeconds = d;
      }
      if (!sizeBytes && data.format?.size) {
        const s = Number.parseInt(data.format.size, 10);
        if (Number.isFinite(s) && s > 0) sizeBytes = s;
      }
      videoStream = data.streams?.find((s) => s.codec_type === "video");
      audioStream = data.streams?.find((s) => s.codec_type === "audio");
    }
  } catch {
    // Graceful fallback if remote CDN disallows byte-range ffprobe
  }

  return { sizeBytes, durationSeconds, videoStream, audioStream };
}

function buildFormatsFromProbe(params: {
  idPrefix: "igurl" | "iglocal";
  extractPrefix: "igextract" | "iglocalextract";
  targetRef: string;
  sizeBytes: number | null;
  durationSeconds: number | null;
  videoStream?: ProbeStream;
  audioStream?: ProbeStream;
  containerExt?: "mp4" | "webm" | "mov";
}): { videoFormats: VideoFormatOption[]; audioFormats: AudioFormatOption[] } {
  const {
    idPrefix,
    extractPrefix,
    targetRef,
    sizeBytes,
    durationSeconds,
    videoStream,
    audioStream,
    containerExt = "mp4",
  } = params;
  const height = videoStream?.height ?? null;

  const videoFormats: VideoFormatOption[] = [
    {
      id: `${idPrefix}:${targetRef}`,
      label: height
        ? `${height}p (${containerExt.toUpperCase()})`
        : `Original (${containerExt.toUpperCase()})`,
      resolutionHeight: height,
      width: videoStream?.width ?? null,
      height,
      container: containerExt,
      videoCodec: videoStream?.codec_name ? videoStream.codec_name.toUpperCase() : null,
      audioCodec: audioStream?.codec_name ? audioStream.codec_name.toUpperCase() : null,
      fps: parseFps(videoStream?.avg_frame_rate),
      filesizeBytes: sizeBytes,
      filesizeEstimated: false,
      hasAudio: Boolean(audioStream) || !videoStream,
      requiresMerge: false,
      qualityRank: (height || 720) * 10,
    },
  ];

  const audioFormats: AudioFormatOption[] = [];
  if (audioStream || !videoStream) {
    const srcBitrate = audioStream?.bit_rate
      ? Math.round(Number.parseInt(audioStream.bit_rate, 10) / 1000)
      : null;
    const maxKbps = srcBitrate ? Math.min(256, Math.max(96, srcBitrate)) : 192;
    for (const kbps of [192, 128].filter((b) => b <= maxKbps)) {
      audioFormats.push({
        id: `${extractPrefix}:mp3:${kbps}:${targetRef}`,
        label: `MP3 · ${kbps} kbps`,
        container: "mp3",
        codec: "MP3",
        bitrateKbps: kbps,
        sourceBitrateKbps: srcBitrate,
        isTranscoded: true,
        filesizeBytes: durationSeconds ? Math.round((kbps * 1000 * durationSeconds) / 8) : null,
        filesizeEstimated: Boolean(durationSeconds),
      });
    }
    audioFormats.push({
      id: `${extractPrefix}:m4a:${Math.min(192, maxKbps)}:${targetRef}`,
      label: `M4A (AAC) · ${Math.min(192, maxKbps)} kbps`,
      container: "m4a",
      codec: "AAC",
      bitrateKbps: Math.min(192, maxKbps),
      sourceBitrateKbps: srcBitrate,
      isTranscoded: true,
      filesizeBytes: durationSeconds
        ? Math.round((Math.min(192, maxKbps) * 1000 * durationSeconds) / 8)
        : null,
      filesizeEstimated: Boolean(durationSeconds),
    });
  }

  return { videoFormats, audioFormats };
}

function getInstagramContentTypeLabel(ref: ResolvedMediaReference): string {
  if (ref.urlCategory === "cdn") return "Instagram CDN Video";
  if (ref.urlCategory === "story") return "Instagram Story / Highlight";
  if (ref.urlCategory === "profile") return "Instagram Profile / Page";
  if (ref.urlCategory === "share") return "Instagram Share Link";
  const seg = ref.identifiers.routeSegment;
  if (seg === "reel") return "Instagram Reel";
  if (seg === "tv") return "Instagram Video (TV)";
  if (seg === "p") return "Instagram Post";
  return "Instagram Media";
}

function buildCapabilityStatus(
  ref: ResolvedMediaReference,
  overrides: Partial<InspectionCapabilityStatus> & { reason: string }
): InspectionCapabilityStatus {
  const urlResolved =
    overrides.urlResolved ??
    (!ref.identifiers.redirectBlockedByLogin && !ref.identifiers.redirectUnavailable);
  const metadataAvailable = Boolean(overrides.metadataAvailable);
  const formatsAvailable = Boolean(overrides.formatsAvailable);
  const downloadPermitted = Boolean(overrides.downloadPermitted);
  const authenticationRequired = Boolean(overrides.authenticationRequired);
  const accessRestricted = Boolean(overrides.accessRestricted);
  const unsupportedByProvider = Boolean(overrides.unsupportedByProvider);

  const stages: InspectionPipelineStage[] = ["URL_RECOGNIZED"];
  if (urlResolved) stages.push("URL_RESOLVED");
  if (metadataAvailable) stages.push("METADATA_RETRIEVED");
  if (authenticationRequired) stages.push("AUTHENTICATION_REQUIRED");
  if (accessRestricted) stages.push("ACCESS_RESTRICTED");
  if (downloadPermitted) stages.push("DOWNLOAD_PERMITTED");
  if (unsupportedByProvider) stages.push("UNSUPPORTED");

  const cleanMethods = (overrides.attemptedMethods ?? []).filter(
    (m) => Boolean(m && m.label?.trim() && m.detail?.trim() && m.status)
  );

  return {
    urlRecognized: true,
    urlResolved,
    metadataAvailable,
    formatsAvailable,
    downloadPermitted,
    authenticationRequired,
    accessRestricted,
    unsupportedByProvider,
    contentTypeLabel: getInstagramContentTypeLabel(ref),
    stages,
    ...overrides,
    attemptedMethods: cleanMethods.length > 0 ? cleanMethods : undefined,
  };
}

function findMatchingImportedExport(
  ref: ResolvedMediaReference,
  shortcode: string | null
): StoredJobRecord | null {
  const resolvedTemp = path.resolve(config.tempDir);
  const candidates = jobStore
    .listAllInternalJobs()
    .filter(
      (j) =>
        j.providerId === "instagram" &&
        j.formatId.startsWith("import:") &&
        j.fileAvailable &&
        Boolean(j.internalFilePath)
    );

  const escapedCode = shortcode ? shortcode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
  const tokenRegex = escapedCode ? new RegExp(`(^|[^a-zA-Z0-9_-])${escapedCode}($|[^a-zA-Z0-9_-])`) : null;

  for (const job of candidates) {
    const absPath = path.resolve(job.internalFilePath!);
    if (!absPath.startsWith(resolvedTemp + path.sep) || !fs.existsSync(absPath)) {
      continue;
    }

    if (job.sourceUrl === ref.canonicalUrl || job.sourceUrl === ref.normalizedUrl) {
      return job;
    }

    if (shortcode) {
      const jobShortcode = extractInstagramShortcode(job.sourceUrl);
      if (jobShortcode && jobShortcode === shortcode) {
        return job;
      }
      if (
        shortcode.length >= 6 &&
        tokenRegex &&
        (tokenRegex.test(job.title) || tokenRegex.test(job.outputFilename))
      ) {
        return job;
      }
    }
  }

  return null;
}

interface MetaOembedResponse {
  title?: string;
  author_name?: string;
  thumbnail_url?: string;
  thumbnail_width?: number;
  thumbnail_height?: number;
  error?: { message?: string; code?: number };
}

async function fetchMetaOembedPreview(
  canonicalUrl: string,
  appToken: string,
  signal?: AbortSignal
): Promise<MetaOembedResponse | null> {
  const endpoint = new URL("https://graph.facebook.com/v22.0/instagram_oembed");
  endpoint.searchParams.set("url", canonicalUrl);
  endpoint.searchParams.set("omitscript", "true");
  endpoint.searchParams.set("access_token", appToken);

  try {
    const { response } = await safeFetch(endpoint.toString(), {
      timeoutMs: Math.min(config.metadataTimeoutMs, 10000),
      signal,
    });
    const json = (await response.json().catch(() => null)) as MetaOembedResponse | null;
    if (!response.ok || !json || json.error) {
      return null;
    }
    if (!json.title && !json.author_name && !json.thumbnail_url) {
      return null;
    }
    return json;
  } catch {
    return null;
  }
}

interface GalleryDlOutcome {
  status: "succeeded" | "unsupported_image_only" | "requires_authentication" | "rate_limited" | "not_found" | "not_installed" | "failed";
  detail: string;
  mediaKind?: "reel" | "video" | "image" | "carousel";
  videoUrls?: string[];
  thumbnailUrl?: string | null;
  title?: string | null;
  creator?: string | null;
  itemCount?: number;
}

const IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "heic", "avif"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "m4v"]);

function summarizeExtractorError(err: unknown, fallback: string): string {
  if (isAppError(err)) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

async function tryInspectWithGalleryDl(
  canonicalUrl: string,
  signal?: AbortSignal
): Promise<GalleryDlOutcome> {
  let result;
  try {
    result = await runSafeBinary("gallery-dl", ["-j", "--", canonicalUrl], {
      timeoutMs: config.metadataTimeoutMs,
      signal,
    });
  } catch (err) {
    if (isAppError(err) && err.code === "CANCELLED") {
      throw err;
    }
    const msg = err instanceof Error ? err.message : "gallery-dl failed";
    if (isBinaryMissingError(err)) {
      return {
        status: "not_installed",
        detail: "gallery-dl is not installed in this environment.",
      };
    }
    if (isAppError(err) && err.code === "TIMEOUT") {
      return { status: "failed", detail: "gallery-dl timed out while contacting Instagram." };
    }
    return { status: "failed", detail: msg };
  }

  let tuples: unknown[] = [];
  if (result.stdout.trim()) {
    try {
      const parsed = JSON.parse(result.stdout) as unknown;
      if (Array.isArray(parsed)) tuples = parsed;
    } catch {
      // Fall back to stderr diagnosis
    }
  }

  let tupleErrorMsg = "";
  const videoUrls: string[] = [];
  const imageUrls: string[] = [];
  let title: string | null = null;
  let creator: string | null = null;
  let sidecarCount = 0;

  for (const entry of tuples) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const tag = entry[0];
    if (tag === -1 && typeof entry[1] === "object" && entry[1] !== null) {
      const errObj = entry[1] as { error?: string; message?: string };
      tupleErrorMsg = [errObj.error, errObj.message].filter(Boolean).join(": ");
      continue;
    }

    if (tag === 3 && typeof entry[1] === "object" && entry[1] !== null) {
      const meta = entry[1] as Record<string, unknown>;
      if (typeof meta.description === "string" && !title) title = meta.description.split(/\r?\n/)[0]?.trim() || null;
      if (typeof meta.username === "string" && !creator) creator = `@${meta.username.replace(/^@/, "")}`;
      if (typeof meta.count === "number") sidecarCount = Math.max(sidecarCount, meta.count);
      if (typeof meta.video_url === "string" && meta.video_url.startsWith("http")) {
        videoUrls.push(meta.video_url);
      }
      continue;
    }

    if (tag === 2 && typeof entry[1] === "string" && entry[1].startsWith("http")) {
      const itemUrl = entry[1];
      const meta =
        entry[2] && typeof entry[2] === "object" ? (entry[2] as Record<string, unknown>) : {};
      if (typeof meta.description === "string" && !title) {
        title = meta.description.split(/\r?\n/)[0]?.trim() || null;
      }
      if (typeof meta.username === "string" && !creator) {
        creator = `@${String(meta.username).replace(/^@/, "")}`;
      }
      if (typeof meta.display_url === "string" && meta.display_url.startsWith("http")) {
        imageUrls.push(meta.display_url);
      }
      if (typeof meta.count === "number") {
        sidecarCount = Math.max(sidecarCount, meta.count);
      }

      const extFromMeta = typeof meta.extension === "string" ? meta.extension.toLowerCase() : "";
      let extFromPath = "";
      try {
        extFromPath = path.extname(new URL(itemUrl).pathname).replace(/^\./, "").toLowerCase();
      } catch {
        // Ignore malformed URL path
      }
      const ext = extFromMeta || extFromPath;
      if (VIDEO_EXTS.has(ext)) {
        videoUrls.push(itemUrl);
      } else if (IMAGE_EXTS.has(ext)) {
        imageUrls.push(itemUrl);
      }
    }
  }

  const combinedErr = [tupleErrorMsg, result.stderr].filter(Boolean).join(" | ").trim();
  const lowerErr = combinedErr.toLowerCase();

  if (videoUrls.length > 0) {
    const totalCount = Math.max(sidecarCount, videoUrls.length + imageUrls.length);
    return {
      status: "succeeded",
      mediaKind: totalCount > 1 ? "carousel" : "video",
      detail: `gallery-dl resolved ${videoUrls.length} direct video stream(s) cleanly without cookies.`,
      videoUrls,
      thumbnailUrl: imageUrls[0] || null,
      title,
      creator,
      itemCount: totalCount,
    };
  }

  if (imageUrls.length > 0) {
    const totalCount = Math.max(sidecarCount, imageUrls.length);
    return {
      status: "unsupported_image_only",
      mediaKind: totalCount > 1 ? "carousel" : "image",
      detail: `gallery-dl resolved ${totalCount} photo item(s), with no video or audio stream to download.`,
      thumbnailUrl: imageUrls[0],
      title,
      creator,
      itemCount: totalCount,
    };
  }

  if (lowerErr.includes("429") || lowerErr.includes("too many requests") || lowerErr.includes("rate limit")) {
    return {
      status: "rate_limited",
      detail: combinedErr || "gallery-dl received HTTP 429 rate-limit from Instagram.",
    };
  }
  if (lowerErr.includes("401") || lowerErr.includes("unauthorized") || lowerErr.includes("login")) {
    return {
      status: "requires_authentication",
      detail: combinedErr || "gallery-dl requires authenticated session cookies for this endpoint.",
    };
  }
  if (lowerErr.includes("404") || lowerErr.includes("not found")) {
    return {
      status: "not_found",
      detail: combinedErr || "Instagram returned 404 Not Found for this post.",
    };
  }

  return {
    status: "failed",
    detail: combinedErr || "gallery-dl did not return downloadable media URLs.",
  };
}

export const instagramProvider: MediaProvider = {
  capability: {
    id: "instagram",
    name: "Instagram",
    urlPatterns: [
      "instagram.com/reel/*",
      "instagram.com/reels/*",
      "instagram.com/p/*",
      "instagram.com/tv/*",
      "instagram.com/share/*",
      "instagr.am/*",
    ],
    availabilityScope: "connected_account_only",
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: ["video", "audio"],
    metadataSupported: true,
    downloadPermitted: true,
    audioExtractionPermitted: true,
    qualitySelectionAvailable: true,
    authRequired: "optional_api_key",
    downloadMethods: [
      "Installed unauthenticated extractors (yt-dlp primary, gallery-dl fallback when present)",
      "Instagram API with Instagram Login (connected Business/Creator accounts for own media)",
      "Imported official Instagram Data Export files in local Library",
      "Authorized Meta CDN video URLs and Meta instagram_oembed preview metadata",
    ],
    restrictions:
      "Public Reels and video posts are extracted without cookies where Instagram permits access. Login-gated, private, or rate-limited posts require owning the account via Instagram Business/Creator OAuth or importing an official Instagram Data Export.",
    officialRoute: {
      label: "Instagram Data Download (Account Center)",
      url: "https://help.instagram.com/181231772500920",
    },
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return (
      INSTAGRAM_APP_HOSTS.has(host) ||
      host === "cdninstagram.com" ||
      host.endsWith(".cdninstagram.com")
    );
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    if (ref.urlCategory === "story") {
      const reason =
        "Instagram Stories and Highlights expire automatically and are not downloadable via Meta's official API. Import saved files from your official Instagram Data Export if available.";
      throw new AppError("INSTAGRAM_UNSUPPORTED_TYPE", reason, 400, this.capability, {
        instagramState: "unsupported_content",
        instagramAuth: instagramAuth.getAuthStatus(),
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          unsupportedByProvider: true,
          reason,
        }),
      });
    }

    if (ref.urlCategory === "profile") {
      const reason =
        "This link points to an Instagram profile or page rather than a specific post or reel. Paste a /reel/ or /p/ URL, or import files from your official Instagram Data Export.";
      throw new AppError("INSTAGRAM_UNSUPPORTED_TYPE", reason, 400, this.capability, {
        instagramState: "unsupported_content",
        instagramAuth: instagramAuth.getAuthStatus(),
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          unsupportedByProvider: true,
          reason,
        }),
      });
    }
  },

  async inspect(
    ref: ResolvedMediaReference,
    signal?: AbortSignal
  ): Promise<ProviderInspectionResult> {
    await this.validate(ref);
    const authStatus = instagramAuth.getAuthStatus();
    const attemptedMethods: RetrievalMethodAttempt[] = [];

    // 1. Direct authorized CDN video stream
    if (ref.urlCategory === "cdn") {
      const probed = await probeRemoteMedia(ref.canonicalUrl, this.capability, signal);
      const { videoFormats, audioFormats } = buildFormatsFromProbe({
        idPrefix: "igurl",
        extractPrefix: "igextract",
        targetRef: ref.canonicalUrl,
        ...probed,
      });
      attemptedMethods.push({
        method: "direct_cdn",
        label: "Direct CDN stream",
        status: "succeeded",
        detail: "Verified Instagram CDN video stream headers and codecs.",
      });
      return {
        media: {
          id: crypto.randomUUID(),
          providerId: "instagram",
          providerName: "Instagram",
          sourceUrl: ref.originalUrl,
          normalizedUrl: ref.canonicalUrl,
          title: "Instagram CDN video",
          creator: null,
          durationSeconds: probed.durationSeconds,
          thumbnailUrl: null,
          mediaType: audioFormats.length > 0 ? "video+audio" : "video",
          videoFormats,
          audioFormats,
          warnings: [],
        },
        capabilityStatus: buildCapabilityStatus(ref, {
          metadataAvailable: true,
          formatsAvailable: true,
          downloadPermitted: true,
          attemptedMethods,
          reason: "Direct Instagram CDN video stream is ready for download.",
        }),
      };
    }

    const shortcode = ref.identifiers.shortcode ?? null;

    // 2. Check imported Instagram Data Export files in the local Library (works without Meta auth)
    const exportedJob = findMatchingImportedExport(ref, shortcode);
    if (exportedJob && exportedJob.internalFilePath) {
      const stat = await fsp.stat(exportedJob.internalFilePath).catch(() => null);
      if (stat) {
        const probed = await runFfprobeSafe(exportedJob.internalFilePath, stat.size, signal);
        const safeContainer =
          exportedJob.container === "webm" || exportedJob.container === "mov"
            ? exportedJob.container
            : "mp4";
        const { videoFormats, audioFormats } = buildFormatsFromProbe({
          idPrefix: "iglocal",
          extractPrefix: "iglocalextract",
          targetRef: exportedJob.id,
          sizeBytes: probed.sizeBytes ?? stat.size,
          durationSeconds: probed.durationSeconds ?? exportedJob.durationSeconds,
          videoStream: probed.videoStream,
          audioStream: probed.audioStream,
          containerExt: safeContainer,
        });

        attemptedMethods.push({
          method: "data_export_library",
          label: "Imported Data Export",
          status: "succeeded",
          detail: `Matched local imported archive file "${exportedJob.title}".`,
        });

        return {
          media: {
            id: crypto.randomUUID(),
            providerId: "instagram",
            providerName: "Instagram",
            sourceUrl: ref.originalUrl,
            normalizedUrl: ref.canonicalUrl,
            title: exportedJob.title,
            creator: exportedJob.creator || "Instagram Export",
            durationSeconds: probed.durationSeconds ?? exportedJob.durationSeconds,
            thumbnailUrl: exportedJob.thumbnailUrl,
            mediaType: audioFormats.length > 0 ? "video+audio" : "video",
            videoFormats,
            audioFormats,
            warnings: ["Loaded from your imported Instagram Data Export in Library."],
          },
          capabilityStatus: buildCapabilityStatus(ref, {
            metadataAvailable: true,
            formatsAvailable: true,
            downloadPermitted: true,
            attemptedMethods,
            reason: "Matched your imported Instagram Data Export file in Library.",
          }),
        };
      }
    }

    attemptedMethods.push({
      method: "data_export_library",
      label: "Imported Data Export",
      status: "not_found",
      detail: "No matching imported Instagram Data Export file was found in the local Library.",
    });

    // Opaque /share/ links without resolved shortcode cannot be matched via Graph API or oEmbed
    if (ref.urlCategory === "share" && !shortcode) {
      const reason =
        "Instagram share links use short-lived tokens that redirect to a login wall when accessed anonymously. Paste the canonical /reel/ or /p/ URL, or import your video via Instagram Data Export.";
      attemptedMethods.push({
        method: "instagram_graph_api",
        label: "Instagram Graph API (Own Media)",
        status: authStatus.connected ? "not_found" : "requires_authentication",
        detail: "Share tokens require a resolved post shortcode to query your connected account.",
      });
      throw new AppError("AUTHENTICATION_REQUIRED", reason, 401, this.capability, {
        instagramState: "connect_account",
        instagramAuth: authStatus,
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          urlResolved: false,
          authenticationRequired: true,
          accessRestricted: true,
          authRequiredFor:
            "Resolving anonymous Instagram /share/ redirects requires an authenticated browser session.",
          attemptedMethods,
          reason,
        }),
      });
    }

    // 3. Connected Instagram Professional Account via Meta Graph API (only if actually connected)
    if (authStatus.connected && shortcode) {
      let accountItems;
      try {
        accountItems = await instagramAuth.listAccountMedia(
          signal,
          this.capability,
          3,
          ref
        );
      } catch (err) {
        if (isAppError(err)) {
          throw new AppError(err.code, err.message, err.statusCode, this.capability, {
            instagramState: err.instagramState ?? "auth_expired",
            instagramAuth: instagramAuth.getAuthStatus(),
            resolution: ref,
            capabilityStatus: buildCapabilityStatus(ref, {
              authenticationRequired: true,
              authRequiredFor:
                "Your stored Instagram Professional OAuth token expired or was revoked.",
              attemptedMethods: [
                ...attemptedMethods,
                {
                  method: "instagram_graph_api",
                  label: "Instagram Graph API (Own Media)",
                  status: "requires_authentication",
                  detail: err.message,
                },
              ],
              reason: err.message,
            }),
          });
        }
        throw err;
      }

      const matched = accountItems.find(
        (item) => extractInstagramShortcode(item.permalink) === shortcode
      );

      if (matched) {
        const captionFirstLine = matched.caption?.split(/\r?\n/)[0]?.trim() || "";
        const baseTitle =
          captionFirstLine.slice(0, 90) ||
          `Instagram ${
            matched.mediaType === "CAROUSEL_ALBUM"
              ? "Carousel"
              : matched.mediaType === "IMAGE"
                ? "Post"
                : "Reel"
          } (${shortcode})`;
        const creator = authStatus.account?.username ? `@${authStatus.account.username}` : null;

        if (matched.mediaType === "IMAGE") {
          const reason =
            "Retrieved post preview from your connected Professional account. This is an image-only post with no video or audio stream to download.";
          attemptedMethods.push({
            method: "instagram_graph_api",
            label: "Instagram Graph API (Own Media)",
            status: "succeeded",
            detail: "Retrieved metadata for your own photo post.",
          });
          return {
            media: {
              id: crypto.randomUUID(),
              providerId: "instagram",
              providerName: "Instagram",
              sourceUrl: ref.originalUrl,
              normalizedUrl: matched.permalink,
              title: baseTitle,
              creator,
              durationSeconds: null,
              thumbnailUrl: matched.thumbnailUrl || matched.mediaUrl,
              mediaType: "video",
              videoFormats: [],
              audioFormats: [],
              warnings: [reason],
            },
            instagramState: "unsupported_content",
            capabilityStatus: buildCapabilityStatus(ref, {
              metadataAvailable: true,
              formatsAvailable: false,
              downloadPermitted: false,
              unsupportedByProvider: true,
              attemptedMethods,
              instagramState: "unsupported_content",
              reason,
            }),
          };
        }

        if (!matched.mediaUrl || !matched.hasDownloadableVideo) {
          const reason =
            "Retrieved post metadata from your connected Professional account, but Meta's Graph API omitted media_url for this item (for example, licensed audio or creator restrictions). Import your Data Export copy into the Library instead.";
          attemptedMethods.push({
            method: "instagram_graph_api",
            label: "Instagram Graph API (Own Media)",
            status: "access_restricted",
            detail: "Matched your post, but Meta omitted downloadable media_url.",
          });
          return {
            media: {
              id: crypto.randomUUID(),
              providerId: "instagram",
              providerName: "Instagram",
              sourceUrl: ref.originalUrl,
              normalizedUrl: matched.permalink,
              title: baseTitle,
              creator,
              durationSeconds: null,
              thumbnailUrl: matched.thumbnailUrl,
              mediaType: "video+audio",
              videoFormats: [],
              audioFormats: [],
              warnings: [reason],
            },
            instagramState: "media_restricted",
            capabilityStatus: buildCapabilityStatus(ref, {
              metadataAvailable: true,
              formatsAvailable: false,
              downloadPermitted: false,
              accessRestricted: true,
              attemptedMethods,
              instagramState: "media_restricted",
              reason,
            }),
          };
        }

        const probed = await probeRemoteMedia(matched.mediaUrl, this.capability, signal);
        const { videoFormats, audioFormats } = buildFormatsFromProbe({
          idPrefix: "igurl",
          extractPrefix: "igextract",
          targetRef: matched.mediaUrl,
          ...probed,
        });
        attemptedMethods.push({
          method: "instagram_graph_api",
          label: "Instagram Graph API (Own Media)",
          status: "succeeded",
          detail: `Retrieved authorized media stream for @${authStatus.account?.username || "connected"}.`,
        });

        return {
          media: {
            id: crypto.randomUUID(),
            providerId: "instagram",
            providerName: "Instagram",
            sourceUrl: ref.originalUrl,
            normalizedUrl: matched.permalink,
            title: baseTitle,
            creator,
            durationSeconds: probed.durationSeconds,
            thumbnailUrl: matched.thumbnailUrl,
            mediaType: audioFormats.length > 0 ? "video+audio" : "video",
            videoFormats,
            audioFormats,
            warnings: [],
          },
          capabilityStatus: buildCapabilityStatus(ref, {
            metadataAvailable: true,
            formatsAvailable: true,
            downloadPermitted: true,
            attemptedMethods,
            reason: "Authorized metadata and download formats are available from your connected account.",
          }),
        };
      }

      attemptedMethods.push({
        method: "instagram_graph_api",
        label: "Instagram Graph API (Own Media)",
        status: "not_found",
        detail: `Post ${shortcode} was not found in @${authStatus.account?.username || "connected"}'s owned media.`,
      });
    } else if (authStatus.expired) {
      attemptedMethods.push({
        method: "instagram_graph_api",
        label: "Instagram Graph API (Own Media)",
        status: "requires_authentication",
        detail: "Your stored Professional account session expired and must be reconnected to check owned media.",
      });
    } else {
      attemptedMethods.push({
        method: "instagram_graph_api",
        label: "Instagram Graph API (Own Media)",
        status: "requires_authentication",
        detail:
          "Required only if you own this post via an Instagram Business or Creator account (scope: instagram_business_basic).",
        missingCredentials: authStatus.missingConfig.length > 0 ? authStatus.missingConfig : undefined,
      });
    }

    // 4. Installed yt-dlp public extractor (unauthenticated; never passes browser cookies)
    let ytDlpError: AppError | null = null;
    try {
      const info = await inspectWithYtDlp(ref.canonicalUrl, this.capability, signal);
      const media = buildYtDlpMetadata({
        info,
        providerId: "instagram",
        providerName: "Instagram",
        sourceUrl: ref.originalUrl,
        normalizedUrl: ref.canonicalUrl,
        allowVideo: true,
        allowAudio: true,
      });

      if (media.videoFormats.length > 0 || media.audioFormats.length > 0) {
        attemptedMethods.push({
          method: "yt_dlp_web",
          label: "yt-dlp (Public Instagram Extractor)",
          status: "succeeded",
          detail: `Retrieved ${media.videoFormats.length} video and ${media.audioFormats.length} audio format(s) via yt-dlp.`,
        });
        return {
          media,
          capabilityStatus: buildCapabilityStatus(ref, {
            metadataAvailable: true,
            formatsAvailable: true,
            downloadPermitted: true,
            attemptedMethods,
            reason: "Retrieved public Instagram media metadata and download formats.",
          }),
        };
      }

      attemptedMethods.push({
        method: "yt_dlp_web",
        label: "yt-dlp (Public Instagram Extractor)",
        status: "not_found",
        detail: "yt-dlp inspected the URL but found no video or audio formats.",
      });
    } catch (err) {
      if (isAppError(err) && err.code === "CANCELLED") {
        throw err;
      }
      ytDlpError = isAppError(err)
        ? err
        : new AppError("PROCESSING_FAILED", summarizeExtractorError(err, "yt-dlp extraction failed."), 502, this.capability);
      const ytDlpStatus: RetrievalMethodAttempt["status"] = isBinaryMissingError(ytDlpError)
        ? "tool_unavailable"
        : ytDlpError.code === "AUTH_REQUIRED" || ytDlpError.code === "AUTHENTICATION_REQUIRED"
          ? "requires_authentication"
          : ytDlpError.code === "RATE_LIMITED"
            ? "rate_limited"
            : ytDlpError.code === "MEDIA_UNAVAILABLE"
              ? "not_found"
              : ytDlpError.code === "PROCESSING_FAILED" ||
                  ytDlpError.code === "TIMEOUT" ||
                  ytDlpError.code === "NETWORK_TIMEOUT" ||
                  ytDlpError.code === "NETWORK_ERROR" ||
                  ytDlpError.code === "PROVIDER_UNAVAILABLE"
                ? "failed"
                : "access_restricted";
      attemptedMethods.push({
        method: "yt_dlp_web",
        label: "yt-dlp (Public Instagram Extractor)",
        status: ytDlpStatus,
        detail: ytDlpError.message,
      });
    }

    // 5. Independent unauthenticated gallery-dl fallback (detects carousels, photo posts, or alternate video streams)
    const galleryOutcome = await tryInspectWithGalleryDl(ref.canonicalUrl, signal);
    if (galleryOutcome.status === "succeeded" && galleryOutcome.videoUrls && galleryOutcome.videoUrls.length > 0) {
      const targetVideoUrl = galleryOutcome.videoUrls[0];
      const probed = await probeRemoteMedia(targetVideoUrl, this.capability, signal);
      const { videoFormats, audioFormats } = buildFormatsFromProbe({
        idPrefix: "igurl",
        extractPrefix: "igextract",
        targetRef: targetVideoUrl,
        ...probed,
      });
      attemptedMethods.push({
        method: "gallery_dl_web",
        label: "gallery-dl (Fallback Extractor)",
        status: "succeeded",
        detail: galleryOutcome.detail,
      });
      return {
        media: {
          id: crypto.randomUUID(),
          providerId: "instagram",
          providerName: "Instagram",
          sourceUrl: ref.originalUrl,
          normalizedUrl: ref.canonicalUrl,
          title: galleryOutcome.title || `${getInstagramContentTypeLabel(ref)}${shortcode ? ` (${shortcode})` : ""}`,
          creator: galleryOutcome.creator || null,
          durationSeconds: probed.durationSeconds,
          thumbnailUrl: galleryOutcome.thumbnailUrl || null,
          mediaType: audioFormats.length > 0 ? "video+audio" : "video",
          videoFormats,
          audioFormats,
          warnings:
            galleryOutcome.mediaKind === "carousel"
              ? [`Resolved primary video from an Instagram carousel (${galleryOutcome.itemCount || 2} items).`]
              : [],
        },
        capabilityStatus: buildCapabilityStatus(ref, {
          metadataAvailable: true,
          formatsAvailable: true,
          downloadPermitted: true,
          attemptedMethods,
          contentTypeLabel:
            galleryOutcome.mediaKind === "carousel"
              ? "Instagram Video Carousel"
              : getInstagramContentTypeLabel(ref),
          reason: galleryOutcome.detail,
        }),
      };
    }

    if (galleryOutcome.status === "unsupported_image_only") {
      const reason =
        galleryOutcome.mediaKind === "carousel"
          ? `This Instagram Carousel (${galleryOutcome.itemCount || 2} items) contains photos only with no video or audio stream to download.`
          : "This Instagram Post is an image-only post with no video or audio stream to download.";
      attemptedMethods.push({
        method: "gallery_dl_web",
        label: "gallery-dl (Fallback Extractor)",
        status: "succeeded",
        detail: galleryOutcome.detail,
      });
      return {
        media: {
          id: crypto.randomUUID(),
          providerId: "instagram",
          providerName: "Instagram",
          sourceUrl: ref.originalUrl,
          normalizedUrl: ref.canonicalUrl,
          title: galleryOutcome.title || `${getInstagramContentTypeLabel(ref)}${shortcode ? ` (${shortcode})` : ""}`,
          creator: galleryOutcome.creator || null,
          durationSeconds: null,
          thumbnailUrl: galleryOutcome.thumbnailUrl || null,
          mediaType: "video",
          videoFormats: [],
          audioFormats: [],
          warnings: [reason],
        },
        instagramState: "unsupported_content",
        capabilityStatus: buildCapabilityStatus(ref, {
          metadataAvailable: true,
          formatsAvailable: false,
          downloadPermitted: false,
          unsupportedByProvider: true,
          attemptedMethods,
          contentTypeLabel:
            galleryOutcome.mediaKind === "carousel" ? "Instagram Photo Carousel" : "Instagram Photo Post",
          instagramState: "unsupported_content",
          reason,
        }),
      };
    }

    attemptedMethods.push({
      method: "gallery_dl_web",
      label: "gallery-dl (Fallback Extractor)",
      status:
        galleryOutcome.status === "requires_authentication"
          ? "requires_authentication"
          : galleryOutcome.status === "not_found"
            ? "not_found"
            : galleryOutcome.status === "not_installed"
              ? "tool_unavailable"
              : galleryOutcome.status === "rate_limited"
                ? "rate_limited"
                : galleryOutcome.status === "failed"
                  ? "failed"
                  : "access_restricted",
      detail: galleryOutcome.detail,
    });

    // 6. Official Meta Instagram oEmbed API for public preview metadata (does not require user login)
    const metaAppToken = instagramAuth.getMetaAppAccessToken();
    if (metaAppToken) {
      const oembed = await fetchMetaOembedPreview(ref.canonicalUrl, metaAppToken, signal);
      if (oembed) {
        const author = oembed.author_name ? `@${oembed.author_name.replace(/^@/, "")}` : null;
        const previewTitle =
          oembed.title?.trim() ||
          `${getInstagramContentTypeLabel(ref)}${author ? ` by ${author}` : ""}`;
        const uiState = authStatus.connected ? "not_owned_public" : "public_access_restricted";
        const contentLabel = getInstagramContentTypeLabel(ref);
        const reason = authStatus.connected
          ? `This ${contentLabel} belongs to another account (not @${authStatus.account?.username || "yours"}) and isn't available for downloading through supported access methods.`
          : `This ${contentLabel} isn't available for downloading through supported access methods.`;

        attemptedMethods.push({
          method: "meta_oembed",
          label: "Meta Instagram oEmbed API (Preview Metadata)",
          status: "succeeded",
          detail: "Retrieved official title, author, and thumbnail preview without a user login; video file URLs are not exposed by oEmbed.",
        });

        return {
          media: {
            id: crypto.randomUUID(),
            providerId: "instagram",
            providerName: "Instagram",
            sourceUrl: ref.originalUrl,
            normalizedUrl: ref.canonicalUrl,
            title: previewTitle,
            creator: author,
            durationSeconds: null,
            thumbnailUrl: oembed.thumbnail_url || null,
            mediaType: "video",
            videoFormats: [],
            audioFormats: [],
            warnings: [reason],
          },
          instagramState: uiState,
          capabilityStatus: buildCapabilityStatus(ref, {
            metadataAvailable: true,
            formatsAvailable: false,
            downloadPermitted: false,
            authenticationRequired: false,
            accessRestricted: true,
            authRequiredFor: null,
            attemptedMethods,
            instagramState: uiState,
            reason,
          }),
        };
      }

      attemptedMethods.push({
        method: "meta_oembed",
        label: "Meta Instagram oEmbed API (Preview Metadata)",
        status: "access_restricted",
        detail: "Meta oEmbed returned no preview data (ensure the Meta oEmbed Read feature is approved and the post permits embedding).",
      });
    } else {
      attemptedMethods.push({
        method: "meta_oembed",
        label: "Meta Instagram oEmbed API (Preview Metadata)",
        status: "missing_credentials",
        detail:
          "Public post preview metadata requires a Meta App Token (`META_APP_ACCESS_TOKEN`, or `FACEBOOK_APP_ID`+`FACEBOOK_APP_SECRET` / `INSTAGRAM_APP_ID`+`INSTAGRAM_APP_SECRET` with Meta oEmbed Read).",
        missingCredentials: authStatus.missingOembedConfig,
      });
    }

    // 7. Differentiate failure reasons honestly (do not collapse rate limits, 404s, or timeouts into ACCESS_RESTRICTED)
    if (authStatus.expired) {
      const reason =
        "Your Instagram Professional account session expired, and public extractors could not retrieve this link. Reconnect your account if you own this post, or import it from your Instagram Data Export.";
      throw new AppError("INSTAGRAM_TOKEN_EXPIRED", reason, 401, this.capability, {
        instagramState: "auth_expired",
        instagramAuth: authStatus,
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          authenticationRequired: true,
          accessRestricted: true,
          authRequiredFor: "Expired Instagram Professional account OAuth token.",
          attemptedMethods,
          reason,
        }),
      });
    }

    if (ytDlpError?.code === "RATE_LIMITED" || galleryOutcome.status === "rate_limited") {
      const reason = "Instagram temporarily rate-limited automated requests. Wait a few minutes and try again.";
      throw new AppError("RATE_LIMITED", reason, 429, this.capability, {
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          accessRestricted: true,
          attemptedMethods,
          reason,
        }),
      });
    }

    if (ytDlpError?.code === "MEDIA_UNAVAILABLE" || galleryOutcome.status === "not_found") {
      const reason = "This Instagram post could not be found, has expired, or has been removed.";
      throw new AppError("MEDIA_UNAVAILABLE", reason, 404, this.capability, {
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          accessRestricted: false,
          unsupportedByProvider: false,
          attemptedMethods,
          reason,
        }),
      });
    }

    if (ytDlpError?.code === "TIMEOUT" || ytDlpError?.code === "NETWORK_TIMEOUT") {
      const reason = "Timed out while contacting Instagram. Check your connection and try again.";
      throw new AppError("NETWORK_TIMEOUT", reason, 504, this.capability, {
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          attemptedMethods,
          reason,
        }),
      });
    }

    if (isBinaryMissingError(ytDlpError) && galleryOutcome.status === "not_installed") {
      const reason =
        "Media extractor binaries (yt-dlp and gallery-dl) are not installed in this runtime environment. Deploy the containerized worker and configure WORKER_URL.";
      throw new AppError("EXTRACTOR_UNAVAILABLE", reason, 503, this.capability, {
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          accessRestricted: false,
          attemptedMethods,
          reason,
        }),
      });
    }

    if (ytDlpError?.code === "NETWORK_ERROR" || ytDlpError?.code === "PROVIDER_UNAVAILABLE") {
      const code = ytDlpError.code;
      const status = ytDlpError.statusCode;
      throw new AppError(code, ytDlpError.message, status, this.capability, {
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          attemptedMethods,
          reason: ytDlpError.message,
        }),
      });
    }

    if (authStatus.connected) {
      const usernameNote = authStatus.account?.username ? ` (@${authStatus.account.username})` : "";
      const reason = `This post is not in your connected Instagram Professional account${usernameNote}. Downloading media posted by other accounts is restricted by Instagram.`;
      throw new AppError("INSTAGRAM_NOT_OWNED", reason, 403, this.capability, {
        instagramState: "not_owned_public",
        instagramAuth: authStatus,
        resolution: ref,
        capabilityStatus: buildCapabilityStatus(ref, {
          authenticationRequired: false,
          accessRestricted: true,
          unsupportedByProvider: false,
          authRequiredFor: null,
          attemptedMethods,
          reason,
        }),
      });
    }

    const contentLabel = getInstagramContentTypeLabel(ref);
    const reason = `This ${contentLabel} isn't available for downloading through supported access methods.`;
    throw new AppError("ACCESS_RESTRICTED", reason, 403, this.capability, {
      instagramState: "public_access_restricted",
      instagramAuth: authStatus,
      resolution: ref,
      capabilityStatus: buildCapabilityStatus(ref, {
        authenticationRequired: false,
        accessRestricted: true,
        unsupportedByProvider: false,
        authRequiredFor:
          "Own-account Professional API lookup requires OAuth (`instagram_business_basic`); public preview metadata requires `META_APP_ACCESS_TOKEN`.",
        attemptedMethods,
        reason,
      }),
    });
  },

  async getMetadata(ref: ResolvedMediaReference, signal?: AbortSignal): Promise<MediaMetadata> {
    const result = await this.inspect!(ref, signal);
    if (!result.media) {
      throw new AppError(
        result.capabilityStatus.authenticationRequired
          ? "AUTHENTICATION_REQUIRED"
          : "ACCESS_RESTRICTED",
        result.capabilityStatus.reason,
        result.capabilityStatus.authenticationRequired ? 401 : 403,
        this.capability,
        {
          resolution: ref,
          capabilityStatus: result.capabilityStatus,
          instagramState: result.instagramState,
          instagramAuth: instagramAuth.getAuthStatus(),
        }
      );
    }
    return result.media;
  },

  async prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult> {
    const { formatId, outputBasePath, signal, onProgress } = params;

    // Handle local imported Data Export files (`iglocal:<jobId>` and `iglocalextract:<ext>:<kbps>:<jobId>`)
    if (formatId.startsWith("iglocal:") || formatId.startsWith("iglocalextract:")) {
      const isLocalExtract = formatId.startsWith("iglocalextract:");
      let targetJobId: string;
      let targetExt = "mp4";
      let extractBitrate = "192k";

      if (isLocalExtract) {
        const parts = formatId.split(":");
        targetExt = assertSafeExtension(parts[1] || "mp3");
        extractBitrate = `${parts[2] || "192"}k`;
        targetJobId = parts.slice(3).join(":");
      } else {
        targetJobId = formatId.slice(8);
      }

      const sourceJob = jobStore.getInternalJob(targetJobId);
      const resolvedTemp = path.resolve(config.tempDir);
      if (
        !sourceJob?.fileAvailable ||
        !sourceJob.internalFilePath ||
        !path.resolve(sourceJob.internalFilePath).startsWith(resolvedTemp + path.sep)
      ) {
        throw new AppError(
          "FILE_EXPIRED",
          "The imported export file is no longer in temporary storage.",
          410,
          this.capability
        );
      }

      const stat = await fsp.stat(sourceJob.internalFilePath);
      onProgress({
        status: "processing",
        progressPercent: 50,
        downloadedBytes: Math.round(stat.size / 2),
        totalBytes: stat.size,
        speedBytesPerSec: null,
        etaSeconds: null,
      });

      if (!isLocalExtract) {
        targetExt = assertSafeExtension(sourceJob.container || "mp4");
        const outPath = `${outputBasePath}.${targetExt}`;
        await fsp.copyFile(sourceJob.internalFilePath, outPath);
        const outStat = await fsp.stat(outPath);
        return {
          filePath: outPath,
          extension: targetExt,
          mimeType:
            targetExt === "webm"
              ? "video/webm"
              : targetExt === "mov"
                ? "video/quicktime"
                : "video/mp4",
          fileSizeBytes: outStat.size,
        };
      }

      const outPath = `${outputBasePath}.${targetExt}`;
      const args = ["-y", "-i", sourceJob.internalFilePath, "-vn", "-b:a", extractBitrate, outPath];
      const ff = await runSafeBinary("ffmpeg", args, {
        timeoutMs: config.processTimeoutMs,
        signal,
      });
      if (ff.exitCode !== 0) {
        await fsp.rm(outPath, { force: true }).catch(() => {});
        throw new AppError("PROCESSING_FAILED", "Audio extraction failed.", 500, this.capability);
      }
      const outStat = await fsp.stat(outPath);
      return {
        filePath: outPath,
        extension: targetExt,
        mimeType: targetExt === "m4a" ? "audio/mp4" : "audio/mpeg",
        fileSizeBytes: outStat.size,
      };
    }

    let targetUrl: string;
    let isExtract = false;
    let targetExt = "mp4";
    let extractBitrate = "192k";

    if (formatId.startsWith("igurl:")) {
      targetUrl = formatId.slice(6);
    } else if (formatId.startsWith("igextract:")) {
      isExtract = true;
      const parts = formatId.split(":");
      targetExt = assertSafeExtension(parts[1] || "mp3");
      extractBitrate = `${parts[2] || "192"}k`;
      targetUrl = parts.slice(3).join(":");
    } else {
      return downloadWithYtDlp(params, this.capability);
    }

    onProgress({
      status: "preparing_media",
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      speedBytesPerSec: null,
      etaSeconds: null,
    });

    const { response } = await safeFetch(targetUrl, {
      timeoutMs: config.processTimeoutMs,
      signal,
    });

    if (response.status === 403 || response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => {});
      throw new AppError(
        "INSTAGRAM_URL_EXPIRED",
        "The authorized Instagram media URL expired before download completed. Re-inspect the post to obtain a fresh link.",
        410,
        this.capability,
        { instagramState: "expired_cdn_url", instagramAuth: instagramAuth.getAuthStatus() }
      );
    }

    if (!response.ok || !response.body) {
      throw new AppError("MEDIA_UNAVAILABLE", "Could not download the authorized Instagram media.", 502, this.capability);
    }

    const totalHeader = response.headers.get("content-length");
    const totalBytes = totalHeader ? Number.parseInt(totalHeader, 10) : null;
    if (totalBytes && totalBytes > config.maxFileSizeBytes) {
      await response.body.cancel().catch(() => {});
      throw new AppError("FILE_TOO_LARGE", "Media exceeds the maximum allowed size.", 413, this.capability);
    }

    const rawPath = isExtract ? `${outputBasePath}.source.mp4` : `${outputBasePath}.${targetExt}`;
    let downloadedBytes = 0;
    const startMs = Date.now();
    const reader = response.body.getReader();

    const nodeStream = new Readable({
      async read() {
        try {
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          downloadedBytes += value.byteLength;
          if (downloadedBytes > config.maxFileSizeBytes) {
            this.destroy(new AppError("FILE_TOO_LARGE", "Media exceeds maximum allowed size.", 413));
            return;
          }
          const elapsed = Math.max(0.25, (Date.now() - startMs) / 1000);
          const speed = Math.round(downloadedBytes / elapsed);
          const capPct = isExtract ? 80 : 99;
          const pct = totalBytes
            ? Math.min(capPct, Math.round((downloadedBytes / totalBytes) * capPct))
            : null;
          const eta =
            totalBytes && speed > 0 ? Math.max(0, Math.round((totalBytes - downloadedBytes) / speed)) : null;

          onProgress({
            status: "processing",
            progressPercent: pct,
            downloadedBytes,
            totalBytes,
            speedBytesPerSec: speed,
            etaSeconds: eta,
          });
          this.push(Buffer.from(value));
        } catch (err) {
          this.destroy(err instanceof Error ? err : new Error("Stream failed"));
        }
      },
    });

    try {
      await pipeline(nodeStream, fs.createWriteStream(rawPath), { signal });
    } catch (err) {
      await fsp.rm(rawPath, { force: true }).catch(() => {});
      if (signal.aborted) {
        throw new AppError("CANCELLED", "Your download was cancelled.", 499, this.capability);
      }
      throw err;
    }

    let finalPath = rawPath;
    if (isExtract) {
      finalPath = `${outputBasePath}.${targetExt}`;
      const args = ["-y", "-i", rawPath, "-vn", "-b:a", extractBitrate, finalPath];
      const ff = await runSafeBinary("ffmpeg", args, {
        timeoutMs: config.processTimeoutMs,
        signal,
      });
      await fsp.rm(rawPath, { force: true }).catch(() => {});
      if (ff.exitCode !== 0) {
        await fsp.rm(finalPath, { force: true }).catch(() => {});
        throw new AppError("PROCESSING_FAILED", "Audio extraction failed.", 500, this.capability);
      }
    }

    const stat = await fsp.stat(finalPath);
    return {
      filePath: finalPath,
      extension: targetExt,
      mimeType:
        targetExt === "mp3"
          ? "audio/mpeg"
          : targetExt === "m4a"
            ? "audio/mp4"
            : targetExt === "webm"
              ? "video/webm"
              : targetExt === "mov"
                ? "video/quicktime"
                : "video/mp4",
      fileSizeBytes: stat.size,
    };
  },
};
