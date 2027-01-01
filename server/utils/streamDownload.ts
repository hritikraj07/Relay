import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileTypeFromFile } from "file-type";
import type { ProviderCapability } from "../../shared/types.js";
import { config } from "../config/env.js";
import { safeFetch } from "../security/ssrf.js";
import type { DownloadProgressUpdate } from "../providers/types.js";
import { AppError } from "./errors.js";
import { runSafeBinary } from "./mediaTools.js";

const HTML_OR_JSON_ERROR_PREFIXES = ["<!doctype", "<html", "<?xml", '{"error"'];

export async function validateDownloadedMediaFile(
  filePath: string,
  capability?: ProviderCapability
): Promise<number> {
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw new AppError(
      "PROCESSING_FAILED",
      "Media download completed, but the output file was missing.",
      500,
      capability
    );
  }

  if (!stat.isFile() || stat.size <= 0) {
    await fsp.rm(filePath, { force: true }).catch(() => {});
    throw new AppError(
      "PROCESSING_FAILED",
      "Downloaded media file was empty.",
      500,
      capability
    );
  }

  if (stat.size > config.maxFileSizeBytes) {
    await fsp.rm(filePath, { force: true }).catch(() => {});
    throw new AppError(
      "FILE_TOO_LARGE",
      "Media exceeds the configured maximum file size.",
      413,
      capability
    );
  }

  const fd = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(256);
    const { bytesRead } = await fd.read(buf, 0, 256, 0);
    const headLower = buf.subarray(0, bytesRead).toString("utf8").trimStart().toLowerCase();
    if (HTML_OR_JSON_ERROR_PREFIXES.some((prefix) => headLower.startsWith(prefix))) {
      await fsp.rm(filePath, { force: true }).catch(() => {});
      throw new AppError(
        "MEDIA_UNAVAILABLE",
        "The upstream host returned an error page instead of playable media.",
        502,
        capability
      );
    }
  } finally {
    await fd.close();
  }

  try {
    const detected = await fileTypeFromFile(filePath);
    if (detected) {
      const mime = detected.mime.toLowerCase();
      const allowedNonAvContainers = new Set([
        "application/ogg",
        "application/mp4",
        "application/x-matroska",
        "application/octet-stream",
      ]);
      const isMedia =
        mime.startsWith("video/") ||
        mime.startsWith("audio/") ||
        allowedNonAvContainers.has(mime);
      if (!isMedia) {
        await fsp.rm(filePath, { force: true }).catch(() => {});
        throw new AppError(
          "MEDIA_UNAVAILABLE",
          `The upstream host returned a non-media file (${detected.mime}) instead of playable media.`,
          502,
          capability
        );
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
  }

  return stat.size;
}

export async function streamHttpMediaToFile(params: {
  url: string;
  destPath: string;
  capability: ProviderCapability;
  signal: AbortSignal;
  progressCapPercent?: number;
  onProgress: (update: DownloadProgressUpdate) => void;
}): Promise<{ bytesWritten: number; contentType: string }> {
  const { url, destPath, capability, signal, progressCapPercent = 99, onProgress } = params;

  const { response } = await safeFetch(url, {
    timeoutMs: config.processTimeoutMs,
    signal,
  });

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new AppError(
      "MEDIA_UNAVAILABLE",
      `Failed to stream media file from source (HTTP ${response.status}).`,
      response.status === 404 ? 404 : 502,
      capability
    );
  }

  const totalHeader = response.headers.get("content-length");
  const parsedTotal = totalHeader ? Number.parseInt(totalHeader, 10) : null;
  const totalBytes = parsedTotal && Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;

  if (totalBytes && totalBytes > config.maxFileSizeBytes) {
    await response.body.cancel().catch(() => {});
    throw new AppError(
      "FILE_TOO_LARGE",
      "Media exceeds the configured maximum file size.",
      413,
      capability
    );
  }

  const contentType = (response.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (contentType.startsWith("text/html") || contentType === "application/xhtml+xml") {
    await response.body.cancel().catch(() => {});
    throw new AppError(
      "MEDIA_UNAVAILABLE",
      "The upstream host returned a webpage instead of a media stream.",
      502,
      capability
    );
  }

  let downloadedBytes = 0;
  const startMs = Date.now();
  const webBody = response.body;
  const sourceStream = Readable.fromWeb(
    webBody as unknown as import("node:stream/web").ReadableStream
  );

  const tracker = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      downloadedBytes += chunk.byteLength;
      if (downloadedBytes > config.maxFileSizeBytes) {
        callback(
          new AppError("FILE_TOO_LARGE", "Media exceeds the maximum allowed file size.", 413, capability)
        );
        return;
      }

      const elapsedSec = Math.max(0.25, (Date.now() - startMs) / 1000);
      const speed = Math.round(downloadedBytes / elapsedSec);
      const pct = totalBytes
        ? Math.min(progressCapPercent, Math.round((downloadedBytes / totalBytes) * progressCapPercent))
        : null;
      const eta =
        totalBytes && speed > 0
          ? Math.max(0, Math.round((totalBytes - downloadedBytes) / speed))
          : null;

      onProgress({
        status: "processing",
        progressPercent: pct,
        downloadedBytes,
        totalBytes,
        speedBytesPerSec: speed,
        etaSeconds: eta,
      });

      callback(null, chunk);
    },
  });

  try {
    await pipeline(sourceStream, tracker, fs.createWriteStream(destPath), { signal });
  } catch (err) {
    await webBody.cancel().catch(() => {});
    await fsp.rm(destPath, { force: true }).catch(() => {});
    if (signal.aborted) {
      throw new AppError("CANCELLED", "Your download was cancelled.", 499, capability);
    }
    throw err;
  }

  const verifiedSize = await validateDownloadedMediaFile(destPath, capability);
  return { bytesWritten: verifiedSize, contentType };
}

export async function transcodeFileAudioWithFfmpeg(params: {
  sourcePath: string;
  destPath: string;
  targetExt: string;
  bitrateKbps?: string;
  capability: ProviderCapability;
  signal: AbortSignal;
}): Promise<number> {
  const { sourcePath, destPath, targetExt, bitrateKbps = "192k", capability, signal } = params;
  const args = ["-y", "-i", sourcePath, "-vn"];
  if (targetExt !== "wav" && bitrateKbps) {
    args.push("-b:a", bitrateKbps);
  }
  args.push(destPath);

  try {
    const ff = await runSafeBinary("ffmpeg", args, {
      timeoutMs: config.processTimeoutMs,
      signal,
    });
    if (ff.exitCode !== 0) {
      await fsp.rm(destPath, { force: true }).catch(() => {});
      throw new AppError("PROCESSING_FAILED", "Audio conversion failed.", 500, capability);
    }
    return await validateDownloadedMediaFile(destPath, capability);
  } finally {
    await fsp.rm(sourcePath, { force: true }).catch(() => {});
  }
}
