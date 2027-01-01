import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";
import type { ApiErrorResponse } from "../../shared/types.js";
import { isAppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = req.header("x-request-id") || undefined;

  if (
    err instanceof SyntaxError &&
    "status" in err &&
    (err as { status?: number }).status === 400
  ) {
    logger.warn("Malformed JSON request body", {
      requestId,
      stage: "worker_body_parse",
      status: 400,
      errorCode: "BAD_REQUEST",
    });
    res.status(400).json({
      ok: false,
      code: "BAD_REQUEST",
      message: "Invalid JSON request body.",
    } satisfies ApiErrorResponse);
    return;
  }

  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Uploaded file exceeds the 512 MB import limit."
        : err.code === "LIMIT_FILE_COUNT"
          ? "You can import up to 10 files at once."
          : "Could not read the uploaded media file.";
    res.status(400).json({ ok: false, code: "BAD_REQUEST", message } satisfies ApiErrorResponse);
    return;
  }

  if (err instanceof ZodError) {
    const payload: ApiErrorResponse = {
      ok: false,
      code: "BAD_REQUEST",
      message: err.errors[0]?.message || "Invalid request parameters.",
    };
    res.status(400).json(payload);
    return;
  }

  if (isAppError(err)) {
    if (typeof err.retryAfterSeconds === "number" && err.retryAfterSeconds > 0) {
      res.setHeader("Retry-After", String(err.retryAfterSeconds));
    }
    const payload: ApiErrorResponse = {
      ok: false,
      code: err.code,
      message: err.message,
      ...(err.stage ? { stage: err.stage } : {}),
      ...(err.diagnosticDetail ? { diagnosticDetail: err.diagnosticDetail } : {}),
      ...(typeof err.retryAfterSeconds === "number"
        ? { retryAfterSeconds: err.retryAfterSeconds }
        : {}),
      ...(err.retryAt ? { retryAt: err.retryAt } : {}),
      provider: err.provider,
      officialRoute: err.provider?.officialRoute,
      instagramState: err.instagramState,
      instagramAuth: err.instagramAuth,
      resolution: err.resolution,
      capabilityStatus: err.capabilityStatus,
    };
    res.status(err.statusCode).json(payload);
    return;
  }

  logger.error("Unhandled server error", {
    error: err instanceof Error ? err.message : "unknown",
  });

  const payload: ApiErrorResponse = {
    ok: false,
    code: "PROCESSING_FAILED",
    message: "An unexpected server error occurred. Please try again.",
  };
  res.status(500).json(payload);
}
