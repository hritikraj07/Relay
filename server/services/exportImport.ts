import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DownloadJob } from "../../shared/types.js";
import { config } from "../config/env.js";
import { AppError } from "../utils/errors.js";
import { assertSafeExtension, buildDownloadFilename, sanitizeFilenameSegment } from "../utils/filename.js";
import { runSafeBinary } from "../utils/mediaTools.js";
import { jobStore } from "./jobStore.js";

const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "m4a", "wav", "aac", "ogg", "opus", "flac"]);

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

interface ProbeData {
  format?: {
    duration?: string;
  };
  streams?: ProbeStream[];
}

export async function importExportedMediaFile(params: {
  tempUploadPath: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sourceLabel?: string;
  sourceUrl?: string;
}): Promise<DownloadJob> {
  const { tempUploadPath, originalFilename, sizeBytes, sourceLabel, sourceUrl } = params;

  const rawExt = path.extname(originalFilename).replace(/^\./, "").toLowerCase();
  if (!VIDEO_EXTS.has(rawExt) && !AUDIO_EXTS.has(rawExt)) {
    await fsp.rm(tempUploadPath, { force: true }).catch(() => {});
    throw new AppError(
      "UNSUPPORTED_PLATFORM",
      `Unsupported file format (${rawExt || "unknown"}). Supported exported formats: MP4, MOV, WebM, MP3, M4A, WAV, AAC, OGG, FLAC.`,
      400
    );
  }

  const safeExt = assertSafeExtension(rawExt);

  // Verify the uploaded file is genuinely a readable media container using ffprobe
  let durationSeconds: number | null = null;
  let videoStream: ProbeStream | undefined;
  let audioStream: ProbeStream | undefined;

  try {
    const probe = await runSafeBinary(
      "ffprobe",
      ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", tempUploadPath],
      { timeoutMs: 12000 }
    );
    if (probe.exitCode !== 0 || !probe.stdout.trim()) {
      throw new Error("ffprobe failed");
    }
    const data = JSON.parse(probe.stdout) as ProbeData;
    videoStream = data.streams?.find((s) => s.codec_type === "video");
    audioStream = data.streams?.find((s) => s.codec_type === "audio");
    if (!videoStream && !audioStream) {
      throw new Error("No media streams");
    }
    if (data.format?.duration) {
      const d = Math.round(Number.parseFloat(data.format.duration));
      if (Number.isFinite(d) && d > 0) durationSeconds = d;
    }
  } catch {
    await fsp.rm(tempUploadPath, { force: true }).catch(() => {});
    throw new AppError(
      "PROCESSING_FAILED",
      `The file "${sanitizeFilenameSegment(originalFilename, 48)}" could not be verified as valid video or audio media.`,
      400
    );
  }

  const mediaKind = videoStream && !AUDIO_EXTS.has(safeExt) ? "video" : "audio";
  const jobId = crypto.randomUUID();
  const storedPath = path.join(config.tempDir, `${jobId}.${safeExt}`);
  await fsp.rename(tempUploadPath, storedPath);

  const baseTitle = sanitizeFilenameSegment(
    path.basename(originalFilename, path.extname(originalFilename)),
    76
  );
  const qualityLabel =
    mediaKind === "video"
      ? videoStream?.height
        ? `${videoStream.height}p`
        : safeExt.toUpperCase()
      : safeExt.toUpperCase();

  const outputFilename = buildDownloadFilename({
    title: baseTitle,
    creator: sourceLabel || "Instagram Export",
    qualityLabel,
    extension: safeExt,
    convention: "title_quality",
  });

  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + config.cleanupTtlMinutes * 60 * 1000).toISOString();

  const resolvedMime =
    safeExt === "mp4" || safeExt === "m4v"
      ? "video/mp4"
      : safeExt === "mov"
        ? "video/quicktime"
        : safeExt === "webm"
          ? "video/webm"
          : safeExt === "mp3"
            ? "audio/mpeg"
            : safeExt === "m4a"
              ? "audio/mp4"
              : safeExt === "wav"
                ? "audio/wav"
                : "application/octet-stream";

  const controller = new AbortController();
  const job = jobStore.createJob(
    {
      id: jobId,
      mediaId: jobId,
      providerId: "instagram",
      providerName: sourceLabel || "Instagram Export",
      sourceUrl:
        sourceUrl && /^https?:\/\//i.test(sourceUrl)
          ? sourceUrl
          : "https://accountscenter.instagram.com/info_and_permissions/",
      title: baseTitle,
      creator: "Official Export",
      thumbnailUrl: null,
      durationSeconds,
      mediaKind,
      formatId: `import:${safeExt}`,
      formatLabel: `${qualityLabel} · ${safeExt.toUpperCase()}`,
      container: safeExt,
      qualityLabel,
      filenameConvention: "title_quality",
      outputFilename,
      status: "completed",
      progressPercent: 100,
      downloadedBytes: sizeBytes,
      totalBytes: sizeBytes,
      speedBytesPerSec: null,
      etaSeconds: 0,
      fileSizeBytes: sizeBytes,
      fileAvailable: true,
      expiresAt,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
      internalFilePath: storedPath,
      mimeType: resolvedMime,
    },
    controller
  );
  jobStore.clearController(jobId);

  return job;
}
