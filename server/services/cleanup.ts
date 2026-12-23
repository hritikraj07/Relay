import fsp from "node:fs/promises";
import path from "node:path";
import type { ServerStorageInfo } from "../../shared/types.js";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { jobStore } from "./jobStore.js";

let cleanupInterval: NodeJS.Timeout | null = null;

export async function runExpiredCleanup(): Promise<number> {
  const now = Date.now();
  let deletedCount = 0;

  for (const job of jobStore.listAllInternalJobs()) {
    const isActive =
      job.status === "queued" ||
      job.status === "preparing_media" ||
      job.status === "processing" ||
      job.status === "browser_saving" ||
      job.status === "downloading";
    if (isActive) continue;

    if (job.internalFilePath && job.expiresAt) {
      const expMs = new Date(job.expiresAt).getTime();
      if (Number.isFinite(expMs) && expMs <= now) {
        await fsp.rm(job.internalFilePath, { force: true }).catch(() => {});
        jobStore.updateJob(job.id, {
          fileAvailable: false,
          internalFilePath: null,
        });
        deletedCount++;
      }
    }
  }

  // Clean up orphan files left in tempDir that do not belong to any tracked job
  const activePaths = new Set(
    jobStore
      .listAllInternalJobs()
      .map((j) => j.internalFilePath)
      .filter((p): p is string => Boolean(p))
  );

  try {
    const entries = await fsp.readdir(config.tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(config.tempDir, entry.name);
      if (activePaths.has(fullPath)) continue;
      const stat = await fsp.stat(fullPath).catch(() => null);
      if (!stat) continue;
      const ageMs = now - stat.mtimeMs;
      if (ageMs > config.cleanupTtlMinutes * 60 * 1000) {
        await fsp.rm(fullPath, { force: true }).catch(() => {});
        deletedCount++;
      }
    }
  } catch {
    // Ignore if tempDir is not yet created
  }

  if (deletedCount > 0) {
    logger.info("Cleaned expired temporary media files", { deletedCount });
  }
  return deletedCount;
}

export async function purgeIdleTempFiles(): Promise<number> {
  let deletedCount = 0;
  const activePrefixes = new Set(
    jobStore
      .listAllInternalJobs()
      .filter(
        (j) =>
          j.status === "queued" ||
          j.status === "preparing_media" ||
          j.status === "processing" ||
          j.status === "browser_saving" ||
          j.status === "downloading"
      )
      .map((j) => j.id)
  );

  for (const job of jobStore.listAllInternalJobs()) {
    if (activePrefixes.has(job.id)) continue;
    if (job.internalFilePath) {
      await fsp.rm(job.internalFilePath, { force: true }).catch(() => {});
      jobStore.updateJob(job.id, {
        fileAvailable: false,
        internalFilePath: null,
      });
      deletedCount++;
    }
  }

  try {
    const entries = await fsp.readdir(config.tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const belongsToActive = Array.from(activePrefixes).some((id) =>
        entry.name.startsWith(id)
      );
      if (belongsToActive) continue;
      await fsp.rm(path.join(config.tempDir, entry.name), { force: true }).catch(() => {});
    }
  } catch {
    // Ignore
  }

  return deletedCount;
}

export async function getStorageInfo(): Promise<ServerStorageInfo> {
  let tempFileCount = 0;
  let totalTempBytes = 0;
  try {
    const entries = await fsp.readdir(config.tempDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const stat = await fsp.stat(path.join(config.tempDir, entry.name)).catch(() => null);
      if (stat) {
        tempFileCount++;
        totalTempBytes += stat.size;
      }
    }
  } catch {
    // Ignore
  }

  return {
    tempFileCount,
    totalTempBytes,
    cleanupTtlMinutes: config.cleanupTtlMinutes,
    maxFileSizeBytes: config.maxFileSizeBytes,
    maxDurationSeconds: config.maxDurationSeconds,
  };
}

export function startCleanupScheduler(): void {
  if (cleanupInterval) return;
  cleanupInterval = setInterval(() => {
    runExpiredCleanup().catch(() => {});
  }, 60 * 1000);
  cleanupInterval.unref();
}
