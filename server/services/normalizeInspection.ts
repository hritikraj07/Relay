import { z } from "zod";
import type {
  AudioFormatOption,
  MediaMetadata,
  NormalizedFormatItem,
  NormalizedMediaInspection,
  VideoFormatOption,
} from "../../shared/types.js";

export const normalizedFormatItemSchema = z.object({
  formatId: z.string().min(1),
  extension: z.string().min(1),
  formatType: z.enum(["video+audio", "video", "audio"]),
  resolution: z.string().nullable(),
  qualityLabel: z.string().min(1),
  videoCodec: z.string().nullable(),
  audioCodec: z.string().nullable(),
  bitrate: z.number().nullable(),
  exactSize: z.number().nullable(),
  approximateSize: z.number().nullable(),
  downloadCapability: z.enum(["direct", "ffmpeg_merge", "ffmpeg_transcode"]),
  requiresMerge: z.boolean(),
  fps: z.number().nullable(),
});

export const normalizedMediaInspectionSchema = z.object({
  success: z.literal(true),
  source: z.string().min(1),
  canonicalUrl: z.string().min(1),
  title: z.string().min(1),
  thumbnail: z.string().nullable(),
  uploader: z.string().nullable(),
  duration: z.number().nullable(),
  description: z.string().nullable(),
  availableFormats: z.array(normalizedFormatItemSchema),
  availableQualities: z.array(z.string()),
  videoFormats: z.array(normalizedFormatItemSchema),
  audioFormats: z.array(normalizedFormatItemSchema),
  selectedFormat: normalizedFormatItemSchema.nullable(),
  fileSize: z.number().nullable(),
  approximateFileSize: z.number().nullable(),
  resolution: z.string().nullable(),
  videoCodec: z.string().nullable(),
  audioCodec: z.string().nullable(),
  bitrate: z.number().nullable(),
  requiresMerge: z.boolean(),
});

function normalizeVideoFormatItem(fmt: VideoFormatOption): NormalizedFormatItem {
  const resolution =
    fmt.width && fmt.height
      ? `${fmt.width}x${fmt.height}`
      : fmt.resolutionHeight
        ? `${fmt.resolutionHeight}p`
        : null;
  const exactSize =
    !fmt.filesizeEstimated && typeof fmt.filesizeBytes === "number" && fmt.filesizeBytes > 0
      ? fmt.filesizeBytes
      : null;
  const approximateSize =
    fmt.filesizeEstimated && typeof fmt.filesizeBytes === "number" && fmt.filesizeBytes > 0
      ? fmt.filesizeBytes
      : null;

  return {
    formatId: fmt.id,
    extension: fmt.container === "unknown" ? "mp4" : fmt.container,
    formatType: fmt.hasAudio ? "video+audio" : "video",
    resolution,
    qualityLabel: fmt.label,
    videoCodec: fmt.videoCodec,
    audioCodec: fmt.audioCodec,
    bitrate: null,
    exactSize,
    approximateSize,
    downloadCapability: fmt.requiresMerge ? "ffmpeg_merge" : "direct",
    requiresMerge: fmt.requiresMerge,
    fps: fmt.fps,
  };
}

function normalizeAudioFormatItem(fmt: AudioFormatOption): NormalizedFormatItem {
  const exactSize =
    !fmt.filesizeEstimated && typeof fmt.filesizeBytes === "number" && fmt.filesizeBytes > 0
      ? fmt.filesizeBytes
      : null;
  const approximateSize =
    fmt.filesizeEstimated && typeof fmt.filesizeBytes === "number" && fmt.filesizeBytes > 0
      ? fmt.filesizeBytes
      : null;

  return {
    formatId: fmt.id,
    extension: fmt.container === "original" ? "m4a" : fmt.container,
    formatType: "audio",
    resolution: null,
    qualityLabel: fmt.label,
    videoCodec: null,
    audioCodec: fmt.codec,
    bitrate: fmt.bitrateKbps,
    exactSize,
    approximateSize,
    downloadCapability: fmt.isTranscoded ? "ffmpeg_transcode" : "direct",
    requiresMerge: false,
    fps: null,
  };
}

export function buildNormalizedInspection(
  media: MediaMetadata,
  canonicalUrl?: string
): NormalizedMediaInspection {
  const videoFormats = media.videoFormats.map(normalizeVideoFormatItem);
  const audioFormats = media.audioFormats.map(normalizeAudioFormatItem);
  const availableFormats = [...videoFormats, ...audioFormats];
  const availableQualities = Array.from(
    new Set(availableFormats.map((f) => f.qualityLabel).filter(Boolean))
  );
  const selectedFormat = videoFormats[0] ?? audioFormats[0] ?? null;

  return {
    success: true,
    source: media.providerId,
    canonicalUrl: canonicalUrl || media.normalizedUrl || media.sourceUrl,
    title: media.title,
    thumbnail: media.thumbnailUrl,
    uploader: media.creator,
    duration: media.durationSeconds,
    description: media.description ?? null,
    availableFormats,
    availableQualities,
    videoFormats,
    audioFormats,
    selectedFormat,
    fileSize: selectedFormat?.exactSize ?? null,
    approximateFileSize: selectedFormat?.approximateSize ?? null,
    resolution: selectedFormat?.resolution ?? null,
    videoCodec: selectedFormat?.videoCodec ?? null,
    audioCodec: selectedFormat?.audioCodec ?? null,
    bitrate: selectedFormat?.bitrate ?? null,
    requiresMerge: selectedFormat?.requiresMerge ?? false,
  };
}

export function validateNormalizedInspection(
  payload: unknown
): NormalizedMediaInspection {
  return normalizedMediaInspectionSchema.parse(payload) as NormalizedMediaInspection;
}
