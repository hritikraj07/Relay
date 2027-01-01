import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import type { DownloadJob, FilenameConvention, MediaTypeKind } from "../../shared/types.js";
import { config } from "../config/env.js";
import { getProviderById, inspectMediaUrl } from "../providers/registry.js";
import { AppError, isAppError } from "../utils/errors.js";
import { buildDownloadFilename, dedupeDownloadFilename, formatContentDisposition } from "../utils/filename.js";
import { logger } from "../utils/logger.js";
import { jobStore } from "./jobStore.js";

export interface StartDownloadInput {
  mediaId?: string;
  sourceUrl: string;
  mediaKind: MediaTypeKind;
  formatId: string;
  filenameConvention: FilenameConvention;
}

export async function startDownloadJob(input: StartDownloadInput): Promise<DownloadJob> {
  let media = input.mediaId ? jobStore.getMediaMetadata(input.mediaId) : undefined;
  if (!media || media.sourceUrl !== input.sourceUrl) {
    const inspected = await inspectMediaUrl(input.sourceUrl);
    if (!inspected.media) {
      throw new AppError(
        "NO_AVAILABLE_FORMATS",
        inspected.capabilityStatus.reason || "No downloadable formats are available.",
        inspected.capabilityStatus.accessRestricted ? 403 : 400,
        inspected.capability
      );
    }
    media = inspected.media;
    jobStore.saveMediaMetadata(media);
  }

  const provider = getProviderById(media.providerId);
  if (!provider || !provider.capability.downloadPermitted) {
    throw new AppError(
      "DOWNLOAD_NOT_PERMITTED",
      "This media source does not permit downloading through this application.",
      403,
      provider?.capability
    );
  }

  if (media.videoFormats.length === 0 && media.audioFormats.length === 0) {
    throw new AppError(
      "NO_AVAILABLE_FORMATS",
      "Preview metadata was retrieved, but no downloadable formats are available from this source.",
      403,
      provider.capability
    );
  }

  const videoFormat =
    input.mediaKind === "video"
      ? media.videoFormats.find((f) => f.id === input.formatId)
      : undefined;
  const audioFormat =
    input.mediaKind === "audio"
      ? media.audioFormats.find((f) => f.id === input.formatId)
      : undefined;

  if (input.mediaKind === "video" && !videoFormat) {
    throw new AppError("FORMAT_UNAVAILABLE", "The selected quality is no longer available.", 400);
  }
  if (input.mediaKind === "audio" && !audioFormat) {
    throw new AppError("FORMAT_UNAVAILABLE", "The selected audio format is no longer available.", 400);
  }

  // Prevent duplicate active downloads for the same source/canonical URL + format
  const duplicate = jobStore.listAllInternalJobs().find((j) => {
    const existingNorm = jobStore.getMediaMetadata(j.mediaId)?.normalizedUrl;
    const sameTarget =
      j.sourceUrl === media!.sourceUrl ||
      (existingNorm !== undefined && existingNorm === media!.normalizedUrl);
    return (
      sameTarget &&
      j.mediaKind === input.mediaKind &&
      j.formatId === input.formatId &&
      (j.status === "queued" ||
        j.status === "preparing_media" ||
        j.status === "processing" ||
        j.status === "download_ready" ||
        j.status === "browser_saving" ||
        j.status === "downloading")
    );
  });
  if (duplicate) {
    return jobStore.toPublicJob(duplicate);
  }

  const activeCount = jobStore.listAllInternalJobs().filter(
    (j) =>
      j.status === "queued" ||
      j.status === "preparing_media" ||
      j.status === "processing" ||
      j.status === "browser_saving" ||
      j.status === "downloading"
  ).length;
  if (activeCount >= config.maxConcurrentDownloads) {
    throw new AppError(
      "RATE_LIMITED",
      `Maximum concurrent downloads (${config.maxConcurrentDownloads}) reached. Wait for an active download to finish or cancel one.`,
      429
    );
  }

  const container =
    input.mediaKind === "video"
      ? videoFormat!.container === "unknown"
        ? "mp4"
        : videoFormat!.container
      : audioFormat!.container === "original"
        ? "m4a"
        : audioFormat!.container;

  const qualityLabel =
    input.mediaKind === "video"
      ? videoFormat!.label
      : audioFormat!.bitrateKbps
        ? `${audioFormat!.bitrateKbps}kbps`
        : audioFormat!.container.toUpperCase();

  const existingFilenames = jobStore
    .listAllInternalJobs()
    .map((j) => j.outputFilename);

  const outputFilename = dedupeDownloadFilename(
    buildDownloadFilename({
      title: media.title,
      creator: media.creator,
      qualityLabel,
      extension: container,
      convention: input.filenameConvention,
    }),
    existingFilenames
  );

  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  const controller = new AbortController();

  const job = jobStore.createJob(
    {
      id: jobId,
      mediaId: media.id,
      providerId: media.providerId,
      providerName: media.providerName,
      sourceUrl: media.sourceUrl,
      title: media.title,
      creator: media.creator,
      thumbnailUrl: media.thumbnailUrl,
      durationSeconds: media.durationSeconds,
      mediaKind: input.mediaKind,
      formatId: input.formatId,
      formatLabel:
        input.mediaKind === "video"
          ? `${videoFormat!.label} · ${container.toUpperCase()}`
          : audioFormat!.label,
      container,
      qualityLabel,
      filenameConvention: input.filenameConvention,
      outputFilename,
      status: "queued",
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes:
        input.mediaKind === "video"
          ? videoFormat!.filesizeBytes
          : audioFormat!.filesizeBytes,
      speedBytesPerSec: null,
      etaSeconds: null,
      fileSizeBytes: null,
      fileAvailable: false,
      expiresAt: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      internalFilePath: null,
      mimeType: null,
    },
    controller
  );

  // Run worker in background without blocking the HTTP response
  void (async () => {
    const outputBasePath = path.join(config.tempDir, jobId);
    let lastEmit = 0;

    try {
      jobStore.updateJob(jobId, { status: "preparing_media" });
      const result = await provider.prepareDownload({
        sourceUrl: media!.sourceUrl,
        normalizedUrl: media!.normalizedUrl,
        mediaKind: input.mediaKind,
        formatId: input.formatId,
        videoFormat,
        audioFormat,
        outputBasePath,
        signal: controller.signal,
        onProgress: (update) => {
          const t = Date.now();
          if (t - lastEmit < 150 && update.progressPercent !== 99) return;
          lastEmit = t;
          jobStore.updateJob(jobId, {
            status: update.status,
            progressPercent: update.progressPercent,
            downloadedBytes: update.downloadedBytes,
            totalBytes: update.totalBytes,
            speedBytesPerSec: update.speedBytesPerSec,
            etaSeconds: update.etaSeconds,
          });
        },
      });

      const rawFinalFilename = buildDownloadFilename({
        title: media!.title,
        creator: media!.creator,
        qualityLabel,
        extension: result.extension,
        convention: input.filenameConvention,
      });
      const finalFilename = dedupeDownloadFilename(
        rawFinalFilename,
        jobStore
          .listAllInternalJobs()
          .filter((j) => j.id !== jobId)
          .map((j) => j.outputFilename)
      );

      const expiresAt = new Date(
        Date.now() + config.cleanupTtlMinutes * 60 * 1000
      ).toISOString();

      jobStore.updateJob(jobId, {
        status: "download_ready",
        progressPercent: 100,
        downloadedBytes: result.fileSizeBytes,
        totalBytes: result.fileSizeBytes,
        speedBytesPerSec: null,
        etaSeconds: 0,
        fileSizeBytes: result.fileSizeBytes,
        fileAvailable: true,
        expiresAt,
        container: result.extension,
        outputFilename: finalFilename,
        internalFilePath: result.filePath,
        mimeType: result.mimeType,
      });
    } catch (err) {
      // Clean up any partial temp files for this jobId
      try {
        const files = await fsp.readdir(config.tempDir);
        for (const f of files) {
          if (f.startsWith(jobId)) {
            await fsp.rm(path.join(config.tempDir, f), { force: true }).catch(() => {});
          }
        }
      } catch {
        // Ignore
      }

      if (controller.signal.aborted || (isAppError(err) && err.code === "CANCELLED")) {
        jobStore.updateJob(jobId, {
          status: "cancelled",
          speedBytesPerSec: null,
          etaSeconds: null,
          errorMessage: "Your download was cancelled.",
        });
      } else {
        const userMessage = isAppError(err)
          ? err.message
          : "Processing failed unexpectedly. Please try again.";
        logger.error("Download job failed", {
          jobId,
          providerId: media!.providerId,
          error: err instanceof Error ? err.message : "unknown",
        });
        jobStore.updateJob(jobId, {
          status: "failed",
          speedBytesPerSec: null,
          etaSeconds: null,
          errorMessage: userMessage,
        });
      }
    } finally {
      jobStore.clearController(jobId);
    }
  })();

  return job;
}

export async function cancelDownloadJob(jobId: string): Promise<DownloadJob> {
  const rec = jobStore.getInternalJob(jobId);
  if (!rec) {
    throw new AppError("NOT_FOUND", "Download job was not found.", 404);
  }

  const ctrl = jobStore.getController(jobId);
  if (ctrl) {
    ctrl.abort();
  }

  const updated = jobStore.updateJob(jobId, {
    status: "cancelled",
    speedBytesPerSec: null,
    etaSeconds: null,
    errorMessage: "Your download was cancelled.",
  });

  return updated!;
}

export async function retryDownloadJob(jobId: string): Promise<DownloadJob> {
  const rec = jobStore.getInternalJob(jobId);
  if (!rec) {
    throw new AppError("NOT_FOUND", "Download job was not found.", 404);
  }

  return startDownloadJob({
    mediaId: rec.mediaId,
    sourceUrl: rec.sourceUrl,
    mediaKind: rec.mediaKind,
    formatId: rec.formatId,
    filenameConvention: rec.filenameConvention,
  });
}

export async function streamDownloadFile(
  jobId: string,
  req: Request,
  res: Response
): Promise<void> {
  const rec = jobStore.getInternalJob(jobId);
  if (!rec) {
    throw new AppError("NOT_FOUND", "Download job was not found.", 404);
  }

  if (!rec.fileAvailable || !rec.internalFilePath) {
    throw new AppError(
      "FILE_EXPIRED",
      "The temporary media file has expired and was cleaned up. You can retry the download.",
      410
    );
  }

  const resolvedTemp = path.resolve(config.tempDir);
  const resolvedFile = path.resolve(rec.internalFilePath);
  if (!resolvedFile.startsWith(resolvedTemp + path.sep)) {
    throw new AppError("NOT_FOUND", "Download file path is invalid.", 404);
  }

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(resolvedFile);
  } catch {
    jobStore.updateJob(jobId, { fileAvailable: false, internalFilePath: null });
    throw new AppError(
      "FILE_EXPIRED",
      "The temporary media file is no longer available. Please retry.",
      410
    );
  }

  const totalSize = stat.size;
  const mimeType = rec.mimeType || "application/octet-stream";
  const isInline = req.query.inline === "1" || req.query.inline === "true";

  if (!isInline && rec.status === "download_ready") {
    jobStore.updateJob(jobId, { status: "browser_saving" });
  }

  const disposition = formatContentDisposition(rec.outputFilename);
  res.setHeader("Content-Type", mimeType);
  res.setHeader(
    "Content-Disposition",
    isInline ? disposition.replace(/^attachment;/, "inline;") : disposition
  );
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");

  const rangeHeader = req.headers.range;
  let start = 0;
  let end = totalSize - 1;
  let isPartial = false;

  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
    const parsedStart = startStr ? Number.parseInt(startStr, 10) : 0;
    const parsedEnd = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
    if (
      Number.isFinite(parsedStart) &&
      Number.isFinite(parsedEnd) &&
      parsedStart >= 0 &&
      parsedEnd >= parsedStart &&
      parsedEnd < totalSize
    ) {
      start = parsedStart;
      end = parsedEnd;
      isPartial = true;
    }
  }

  const chunkLength = end - start + 1;
  res.setHeader("Content-Length", String(chunkLength));
  if (isPartial) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
  } else {
    res.status(200);
  }

  const stream = fs.createReadStream(resolvedFile, { start, end });

  res.on("close", () => {
    if (!stream.destroyed) stream.destroy();
  });

  stream.on("end", () => {
    if (isInline) return;
    const current = jobStore.getInternalJob(jobId);
    if (
      current &&
      (current.status === "browser_saving" ||
        current.status === "downloading" ||
        current.status === "download_ready")
    ) {
      jobStore.updateJob(jobId, {
        status: "completed",
        completedAt: current.completedAt || new Date().toISOString(),
        progressPercent: 100,
      });
    }
  });

  stream.on("error", () => {
    if (!res.headersSent) {
      res.status(500).json({
        ok: false,
        code: "PROCESSING_FAILED",
        message: "Failed while streaming the media file.",
      });
    } else {
      res.end();
    }
  });

  stream.pipe(res);
}
