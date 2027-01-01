import { Router } from "express";
import multer from "multer";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { config, setCleanupTtlMinutes } from "../config/env.js";
import { downloadRateLimiter, inspectRateLimiter } from "../middleware/rateLimit.js";
import { getAllProviderCapabilities, inspectMediaUrl } from "../providers/registry.js";
import { instagramProvider } from "../providers/instagram.js";
import { getStorageInfo, purgeIdleTempFiles } from "../services/cleanup.js";
import { buildNormalizedInspection } from "../services/normalizeInspection.js";
import {
  getProviderDiagnostics,
  getPublicHealthMetadata,
  getSystemHealthReport,
  testProviderConnection,
} from "../services/diagnostics.js";
import {
  cancelDownloadJob,
  retryDownloadJob,
  startDownloadJob,
  streamDownloadFile,
} from "../services/downloadManager.js";
import { importExportedMediaFile } from "../services/exportImport.js";
import { instagramAuth } from "../services/instagramAuth.js";
import { jobStore } from "../services/jobStore.js";
import { AppError, isAppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { ZodError } from "zod";
import type { ApiErrorResponse, InspectionStreamEvent } from "../../shared/types.js";

const inspectSchema = z.object({
  url: z.string().trim().min(1, "Please enter a media URL.").max(2048),
});

const startDownloadSchema = z.object({
  mediaId: z.string().optional(),
  sourceUrl: z.string().trim().min(1).max(2048),
  mediaKind: z.enum(["video", "audio"]),
  formatId: z.string().min(1).max(512),
  filenameConvention: z.enum(["title_quality", "title_creator", "title_only"]).default("title_quality"),
});

const storageSettingsSchema = z.object({
  cleanupTtlMinutes: z.number().int().min(5).max(1440),
});

const instagramTokenSchema = z.object({
  accessToken: z.string().trim().min(20, "Access token appears too short.").max(1024),
});

const uploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.tempDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().slice(0, 12);
      cb(null, `upload-${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: {
    fileSize: 512 * 1024 * 1024,
    files: 10,
  },
});

export const apiRouter = Router();

apiRouter.get("/health", async (_req, res, next) => {
  try {
    const health = await getPublicHealthMetadata();
    res.json(health);
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/system/health", async (_req, res, next) => {
  try {
    const system = await getSystemHealthReport();
    res.json({ ok: true, system });
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/providers", (_req, res) => {
  res.json({ ok: true, providers: getAllProviderCapabilities() });
});

apiRouter.get("/providers/diagnostics", async (_req, res, next) => {
  try {
    const diagnostics = await getProviderDiagnostics();
    res.json({ ok: true, providers: diagnostics });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/providers/:id/test", async (req, res, next) => {
  try {
    const controller = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const result = await testProviderConnection(String(req.params.id), controller.signal);
    res.json({ ok: true, result });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/inspect", inspectRateLimiter, async (req, res, next) => {
  const startedAt = Date.now();
  try {
    const body = inspectSchema.parse(req.body);
    const controller = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const result = await inspectMediaUrl(body.url, controller.signal);
    if (result.media) {
      jobStore.saveMediaMetadata(result.media);
    }
    const normalized = result.media
      ? buildNormalizedInspection(result.media, result.resolution.canonicalUrl)
      : undefined;
    const workerDurationMs = Date.now() - startedAt;
    logger.info("Media inspection completed", {
      requestId: req.header("x-request-id") || undefined,
      stage: "worker_inspect_complete",
      provider: result.capability.id,
      cached: result.cached,
      workerDurationMs,
      resolveUrlMs: result.resolveUrlMs,
      cacheCheckMs: result.cacheCheckMs,
      queueWaitMs: result.queueWaitMs,
      extractionMs: result.extractionMs,
      subprocessCount: result.subprocessCount,
    });
    res.setHeader("x-worker-duration-ms", String(workerDurationMs));
    res.json({
      ok: true,
      success: true,
      media: result.media,
      normalized,
      capability: result.capability,
      resolution: result.resolution,
      capabilityStatus: result.capabilityStatus,
      instagramState: result.instagramState,
      cached: result.cached,
      timings: {
        workerDurationMs,
        extractionMs: result.extractionMs,
        resolveUrlMs: result.resolveUrlMs,
        cacheCheckMs: result.cacheCheckMs,
        queueWaitMs: result.queueWaitMs,
        subprocessCount: result.subprocessCount,
        cached: result.cached,
      },
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/inspect/stream", inspectRateLimiter, async (req, res) => {
  const startedAt = Date.now();
  const requestId = req.header("x-request-id") || undefined;

  let body: { url: string };
  try {
    body = inspectSchema.parse(req.body);
  } catch (err) {
    const msg =
      err instanceof ZodError
        ? err.errors[0]?.message || "Please enter a valid media URL."
        : "Invalid request parameters.";
    res.status(400).json({
      ok: false,
      code: "INVALID_URL",
      message: msg,
      requestId,
      stage: "validating_url",
    } satisfies ApiErrorResponse);
    return;
  }

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const controller = new AbortController();
  let closed = false;
  req.on("close", () => {
    if (!res.writableEnded) {
      closed = true;
      controller.abort();
    }
  });

  const emit = (event: InspectionStreamEvent) => {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(": ping\n\n");
    }
  }, 10000);

  try {
    const result = await inspectMediaUrl(body.url, {
      signal: controller.signal,
      onStage: (stage, label, providerId, eta) => {
        emit({
          type: "stage",
          stage,
          label: label || stage,
          providerId,
          elapsedMs: Date.now() - startedAt,
          ...(eta ? { eta } : {}),
        });
      },
    });

    if (result.media) {
      jobStore.saveMediaMetadata(result.media);
    }
    const normalized = result.media
      ? buildNormalizedInspection(result.media, result.resolution.canonicalUrl)
      : undefined;
    const workerDurationMs = Date.now() - startedAt;
    logger.info("Media stream inspection completed", {
      requestId,
      stage: "worker_inspect_stream_complete",
      provider: result.capability.id,
      cached: result.cached,
      workerDurationMs,
      resolveUrlMs: result.resolveUrlMs,
      cacheCheckMs: result.cacheCheckMs,
      queueWaitMs: result.queueWaitMs,
      extractionMs: result.extractionMs,
      subprocessCount: result.subprocessCount,
    });

    emit({
      type: "complete",
      data: {
        ok: true,
        success: true,
        media: result.media,
        normalized,
        capability: result.capability,
        resolution: result.resolution,
        capabilityStatus: result.capabilityStatus,
        instagramState: result.instagramState,
        cached: result.cached,
        timings: {
          workerDurationMs,
          extractionMs: result.extractionMs,
          resolveUrlMs: result.resolveUrlMs,
          cacheCheckMs: result.cacheCheckMs,
          queueWaitMs: result.queueWaitMs,
          subprocessCount: result.subprocessCount,
          cached: result.cached,
        },
      },
    });
  } catch (err) {
    if (!controller.signal.aborted) {
      const workerDurationMs = Date.now() - startedAt;
      if (isAppError(err)) {
        emit({
          type: "error",
          status: err.statusCode,
          error: {
            ok: false,
            code: err.code,
            message: err.message,
            requestId,
            ...(err.stage ? { stage: err.stage } : {}),
            ...(err.diagnosticDetail ? { diagnosticDetail: err.diagnosticDetail } : {}),
            ...(typeof err.retryAfterSeconds === "number"
              ? { retryAfterSeconds: err.retryAfterSeconds }
              : {}),
            ...(err.retryAt ? { retryAt: err.retryAt } : {}),
            timings: { workerDurationMs },
            provider: err.provider,
            officialRoute: err.provider?.officialRoute,
            instagramState: err.instagramState,
            instagramAuth: err.instagramAuth,
            resolution: err.resolution,
            capabilityStatus: err.capabilityStatus,
          },
        });
      } else {
        emit({
          type: "error",
          status: 500,
          error: {
            ok: false,
            code: "EXTRACTION_FAILED",
            message: "An unexpected server error occurred while inspecting this URL.",
            requestId,
            stage: "worker_inspect_stream",
            timings: { workerDurationMs },
          },
        });
      }
    }
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) {
      res.end();
    }
  }
});

apiRouter.get("/downloads", (_req, res) => {
  res.json({ ok: true, jobs: jobStore.listPublicJobs() });
});

apiRouter.post("/downloads", downloadRateLimiter, async (req, res, next) => {
  try {
    const body = startDownloadSchema.parse(req.body);
    const job = await startDownloadJob(body);
    res.status(202).json({ ok: true, job });
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/downloads/:id/events", (req, res) => {
  const jobId = String(req.params.id);
  const initial = jobStore.getPublicJob(jobId);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  if (!initial) {
    res.write(`data: ${JSON.stringify({ type: "not_found" })}\n\n`);
    res.end();
    return;
  }

  res.write(`data: ${JSON.stringify({ type: "job", job: initial })}\n\n`);

  const onUpdate = (job: ReturnType<typeof jobStore.getPublicJob>) => {
    if (!job) return;
    res.write(`data: ${JSON.stringify({ type: "job", job })}\n\n`);
    if (
      job.status === "completed" ||
      job.status === "failed" ||
      job.status === "cancelled"
    ) {
      cleanup();
      res.end();
    }
  };

  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);

  const cleanup = () => {
    clearInterval(heartbeat);
    jobStore.off(`job:${jobId}`, onUpdate);
  };

  jobStore.on(`job:${jobId}`, onUpdate);
  req.on("close", cleanup);
});

apiRouter.post("/downloads/:id/cancel", async (req, res, next) => {
  try {
    const job = await cancelDownloadJob(String(req.params.id));
    res.json({ ok: true, job });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/downloads/:id/retry", downloadRateLimiter, async (req, res, next) => {
  try {
    const job = await retryDownloadJob(String(req.params.id));
    res.status(202).json({ ok: true, job });
  } catch (err) {
    next(err);
  }
});

apiRouter.delete("/downloads/:id", async (req, res, next) => {
  try {
    const removed = await jobStore.removeJob(String(req.params.id));
    if (!removed) {
      throw new AppError("NOT_FOUND", "Download entry not found.", 404);
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

apiRouter.delete("/downloads", async (_req, res, next) => {
  try {
    const removedCount = await jobStore.clearInactiveHistory();
    res.json({ ok: true, removedCount });
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/downloads/:id/file", async (req, res, next) => {
  try {
    await streamDownloadFile(String(req.params.id), req, res);
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/storage", async (_req, res, next) => {
  try {
    const info = await getStorageInfo();
    res.json({ ok: true, storage: info });
  } catch (err) {
    next(err);
  }
});

apiRouter.patch("/storage/settings", async (req, res, next) => {
  try {
    const body = storageSettingsSchema.parse(req.body);
    setCleanupTtlMinutes(body.cleanupTtlMinutes);
    const info = await getStorageInfo();
    res.json({ ok: true, storage: info });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/storage/purge", async (_req, res, next) => {
  try {
    const purgedCount = await purgeIdleTempFiles();
    const info = await getStorageInfo();
    res.json({ ok: true, purgedCount, storage: info });
  } catch (err) {
    next(err);
  }
});

// Instagram OAuth, account connection, and authorized media endpoints
apiRouter.get("/auth/instagram/status", (_req, res) => {
  res.json({ ok: true, auth: instagramAuth.getAuthStatus() });
});

apiRouter.get("/auth/instagram/start", (_req, res, next) => {
  try {
    const authorizeUrl = instagramAuth.createOAuthAuthorizeUrl();
    res.json({ ok: true, authorizeUrl });
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/auth/instagram/callback", async (req, res) => {
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const oauthError = typeof req.query.error_description === "string"
    ? req.query.error_description
    : typeof req.query.error === "string"
      ? req.query.error
      : "";

  if (oauthError) {
    res.redirect(`/settings?instagram_error=${encodeURIComponent(oauthError)}`);
    return;
  }

  if (!code || !state) {
    res.redirect("/settings?instagram_error=Missing+OAuth+authorization+code");
    return;
  }

  try {
    await instagramAuth.handleOAuthCallback(code, state);
    res.redirect("/settings?instagram=connected");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Instagram authentication failed";
    res.redirect(`/settings?instagram_error=${encodeURIComponent(msg)}`);
  }
});

apiRouter.post("/auth/instagram/token", async (req, res, next) => {
  try {
    const body = instagramTokenSchema.parse(req.body);
    const auth = await instagramAuth.connectWithAccessToken(body.accessToken);
    res.json({ ok: true, auth });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/auth/instagram/refresh", async (_req, res, next) => {
  try {
    const auth = await instagramAuth.refreshToken(instagramProvider.capability);
    res.json({ ok: true, auth });
  } catch (err) {
    next(err);
  }
});

apiRouter.post("/auth/instagram/disconnect", async (_req, res, next) => {
  try {
    await instagramAuth.disconnect();
    res.json({ ok: true, auth: instagramAuth.getAuthStatus() });
  } catch (err) {
    next(err);
  }
});

apiRouter.get("/instagram/media", async (req, res, next) => {
  try {
    const controller = new AbortController();
    req.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const items = await instagramAuth.listAccountMedia(
      controller.signal,
      instagramProvider.capability,
      3
    );
    res.json({ ok: true, items });
  } catch (err) {
    next(err);
  }
});

// Official exported media import endpoint
apiRouter.post(
  "/library/import",
  uploadMiddleware.array("files", 10),
  async (req, res, next) => {
    try {
      const files = req.files as Express.Multer.File[] | undefined;
      if (!files || files.length === 0) {
        throw new AppError("BAD_REQUEST", "Please choose at least one exported media file to import.", 400);
      }

      const sourceLabel =
        typeof req.body?.sourceLabel === "string" && req.body.sourceLabel.trim()
          ? req.body.sourceLabel.trim().slice(0, 48)
          : "Instagram Export";

      let sourceUrl: string | undefined;
      if (typeof req.body?.sourceUrl === "string" && req.body.sourceUrl.trim()) {
        const rawSource = req.body.sourceUrl.trim().slice(0, 2048);
        try {
          const parsedSource = new URL(rawSource);
          if (parsedSource.protocol === "http:" || parsedSource.protocol === "https:") {
            sourceUrl = parsedSource.toString();
          }
        } catch {
          // Ignore malformed optional link
        }
      }

      const imported = [];
      for (const file of files) {
        const job = await importExportedMediaFile({
          tempUploadPath: file.path,
          originalFilename: file.originalname,
          mimeType: file.mimetype,
          sizeBytes: file.size,
          sourceLabel,
          sourceUrl,
        });
        imported.push(job);
      }

      res.status(201).json({ ok: true, jobs: imported });
    } catch (err) {
      next(err);
    }
  }
);
