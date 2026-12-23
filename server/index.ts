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
  app.disable("x-powered-by");

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      contentSecurityPolicy: false,
    })
  );
  app.use(cors({ origin: true }));
  app.use(express.json({ limit: "64kb" }));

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
  app.listen(config.port, "127.0.0.1", () => {
    logger.info(`API server listening on http://127.0.0.1:${config.port}`);
  });
}
