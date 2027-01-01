import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { config, ensureRuntimeDirs } from "./config/env.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { apiRouter } from "./routes/api.js";
import { startCleanupScheduler } from "./services/cleanup.js";
import { jobStore } from "./services/jobStore.js";
import { logger } from "./utils/logger.js";

export function createApp() {
  ensureRuntimeDirs();
  jobStore.init();

  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      contentSecurityPolicy: false,
    })
  );
  app.use(
    cors({
      origin: true,
      exposedHeaders: [
        "Content-Disposition",
        "Content-Length",
        "Content-Range",
        "Accept-Ranges",
      ],
    })
  );
  app.use(express.json({ limit: "64kb" }));

  app.use("/api", (req, res, next) => {
    const requestId = req.header("x-request-id") || crypto.randomUUID();
    res.setHeader("x-request-id", requestId);
    const startedAt = Date.now();
    res.on("finish", () => {
      if (req.path === "/health") return;
      logger.info("Worker API request", {
        requestId,
        stage: "worker_http_complete",
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
      });
    });
    next();
  });

  if (config.workerAuthToken) {
    const expectedToken = Buffer.from(config.workerAuthToken, "utf8");
    app.use("/api", (req, res, next) => {
      if (req.path === "/health") {
        next();
        return;
      }

      // Allow short-lived HMAC-signed file download/playback requests from the browser
      const fileMatch = req.method === "GET" && req.path.match(/^\/downloads\/([^/]+)\/file$/);
      if (fileMatch) {
        const sig = typeof req.query.sig === "string" ? req.query.sig : "";
        const expiresRaw = typeof req.query.expires === "string" ? req.query.expires : "";
        const expires = Number.parseInt(expiresRaw, 10);
        if (sig && Number.isFinite(expires) && expires > Date.now()) {
          const jobId = decodeURIComponent(fileMatch[1]);
          const expectedSig = crypto
            .createHmac("sha256", config.workerAuthToken)
            .update(`${jobId}:${expires}`)
            .digest("hex");
          const sigBuf = Buffer.from(sig, "utf8");
          const expectedSigBuf = Buffer.from(expectedSig, "utf8");
          if (
            sigBuf.length === expectedSigBuf.length &&
            crypto.timingSafeEqual(sigBuf, expectedSigBuf)
          ) {
            next();
            return;
          }
        }
      }

      const provided = req.header("x-worker-token") || "";
      const providedBuf = Buffer.from(provided, "utf8");
      if (
        providedBuf.length !== expectedToken.length ||
        !crypto.timingSafeEqual(providedBuf, expectedToken)
      ) {
        res.status(401).json({
          ok: false,
          code: "WORKER_AUTH_ERROR",
          message: "Missing or invalid worker authentication token.",
          stage: "worker_auth",
          error: {
            code: "WORKER_AUTH_ERROR",
            message: "Missing or invalid worker authentication token.",
          },
        });
        return;
      }
      next();
    });
  }

  app.use("/api", apiRouter);

  const distDir = path.resolve(process.cwd(), "dist");
  if (config.nodeEnv === "production" && fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.use(errorHandler);
  return app;
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const app = createApp();
  startCleanupScheduler();
  app.listen(config.port, config.host, () => {
    logger.info(`API server listening on http://${config.host}:${config.port}`);
  });
}
