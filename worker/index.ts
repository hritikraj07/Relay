import { config } from "../server/config/env.js";
import { createApp } from "../server/index.js";
import { startCleanupScheduler } from "../server/services/cleanup.js";
import { logger } from "../server/utils/logger.js";

if (config.nodeEnv === "production" && !config.workerAuthToken) {
  logger.warn("WORKER_AUTH_TOKEN is not set; worker /api/* endpoints are unauthenticated.");
}

const app = createApp();
startCleanupScheduler();

const server = app.listen(config.port, config.host, () => {
  logger.info(`Relay worker listening on http://${config.host}:${config.port}`);
});

function shutdown(signal: string): void {
  logger.info(`Received ${signal}; shutting down Relay worker`);
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
