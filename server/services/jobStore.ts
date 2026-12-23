import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { DownloadJob, MediaMetadata } from "../../shared/types.js";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";

export interface StoredJobRecord extends DownloadJob {
  internalFilePath: string | null;
  mimeType: string | null;
}

class JobStore extends EventEmitter {
  private jobs = new Map<string, StoredJobRecord>();
  private controllers = new Map<string, AbortController>();
  private mediaCache = new Map<string, MediaMetadata>();
  private persistTimer: NodeJS.Timeout | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private initialized = false;

  private get dbPath(): string {
    return path.join(config.dataDir, "jobs.json");
  }

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      if (fs.existsSync(this.dbPath)) {
        const raw = fs.readFileSync(this.dbPath, "utf8");
        const parsed = JSON.parse(raw) as StoredJobRecord[];
        for (const item of parsed) {
          const isInFlight =
            item.status === "queued" ||
            item.status === "preparing_media" ||
            item.status === "processing" ||
            item.status === "browser_saving" ||
            item.status === "downloading";

          const fileStillExists = Boolean(
            item.internalFilePath && fs.existsSync(item.internalFilePath)
          );

          const normalized: StoredJobRecord = {
            ...item,
            status: isInFlight ? "failed" : item.status,
            errorMessage: isInFlight
              ? "Processing was interrupted when the server stopped."
              : item.errorMessage,
            fileAvailable: fileStillExists,
            internalFilePath: fileStillExists ? item.internalFilePath : null,
          };
          this.jobs.set(normalized.id, normalized);
        }
      }
    } catch (err) {
      logger.warn("Could not load persisted job history; starting fresh", {
        reason: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow().catch(() => {});
    }, 250);
  }

  async persistNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const list = Array.from(this.jobs.values()).slice(0, 300);
    const snapshot = JSON.stringify(list, null, 2);
    this.persistChain = this.persistChain.then(async () => {
      await fsp.mkdir(config.dataDir, { recursive: true });
      await fsp.writeFile(this.dbPath, snapshot, "utf8");
    });
    return this.persistChain;
  }

  toPublicJob(record: StoredJobRecord): DownloadJob {
    const { internalFilePath: _p, mimeType: _m, ...publicFields } = record;
    return publicFields;
  }

  saveMediaMetadata(media: MediaMetadata): void {
    this.mediaCache.set(media.id, media);
    if (this.mediaCache.size > 150) {
      const oldest = this.mediaCache.keys().next().value;
      if (oldest) this.mediaCache.delete(oldest);
    }
  }

  getMediaMetadata(mediaId: string): MediaMetadata | undefined {
    return this.mediaCache.get(mediaId);
  }

  createJob(record: StoredJobRecord, controller: AbortController): DownloadJob {
    this.jobs.set(record.id, record);
    this.controllers.set(record.id, controller);
    this.schedulePersist();
    const pub = this.toPublicJob(record);
    this.emit(`job:${record.id}`, pub);
    this.emit("jobs:changed", pub);
    return pub;
  }

  updateJob(id: string, patch: Partial<StoredJobRecord>): DownloadJob | null {
    const existing = this.jobs.get(id);
    if (!existing) return null;
    const updated: StoredJobRecord = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.jobs.set(id, updated);
    if (
      patch.status === "download_ready" ||
      patch.status === "completed" ||
      patch.status === "failed" ||
      patch.status === "cancelled" ||
      patch.fileAvailable === false
    ) {
      void this.persistNow().catch(() => {});
    } else {
      this.schedulePersist();
    }
    const pub = this.toPublicJob(updated);
    this.emit(`job:${id}`, pub);
    this.emit("jobs:changed", pub);
    return pub;
  }

  getInternalJob(id: string): StoredJobRecord | undefined {
    return this.jobs.get(id);
  }

  getPublicJob(id: string): DownloadJob | null {
    const rec = this.jobs.get(id);
    return rec ? this.toPublicJob(rec) : null;
  }

  listPublicJobs(): DownloadJob[] {
    return Array.from(this.jobs.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((r) => this.toPublicJob(r));
  }

  listAllInternalJobs(): StoredJobRecord[] {
    return Array.from(this.jobs.values());
  }

  getController(id: string): AbortController | undefined {
    return this.controllers.get(id);
  }

  clearController(id: string): void {
    this.controllers.delete(id);
  }

  async removeJob(id: string): Promise<boolean> {
    const rec = this.jobs.get(id);
    if (!rec) return false;
    const ctrl = this.controllers.get(id);
    if (ctrl) {
      ctrl.abort();
      this.controllers.delete(id);
    }
    if (rec.internalFilePath) {
      await fsp.rm(rec.internalFilePath, { force: true }).catch(() => {});
    }
    this.jobs.delete(id);
    await this.persistNow().catch(() => {});
    return true;
  }

  async clearInactiveHistory(): Promise<number> {
    let removed = 0;
    for (const [id, rec] of this.jobs.entries()) {
      const isActive =
        rec.status === "queued" ||
        rec.status === "preparing_media" ||
        rec.status === "processing" ||
        rec.status === "browser_saving" ||
        rec.status === "downloading";
      if (isActive) continue;
      if (rec.internalFilePath) {
        await fsp.rm(rec.internalFilePath, { force: true }).catch(() => {});
      }
      this.jobs.delete(id);
      removed++;
    }
    await this.persistNow().catch(() => {});
    return removed;
  }
}

export const jobStore = new JobStore();
