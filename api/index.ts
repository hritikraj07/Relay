import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { config } from "../server/config/env.js";
import { createApp } from "../server/index.js";
import { logger } from "../server/utils/logger.js";

let localApp: ReturnType<typeof createApp> | null = null;

function getLocalApp() {
  if (!localApp) {
    localApp = createApp();
  }
  return localApp;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const DEFAULT_PROXY_TIMEOUT_MS = 55_000;
const MAX_BUFFERED_BODY_BYTES = 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;

function sendJsonError(
  res: ServerResponse,
  status: number,
  payload: {
    code: string;
    message: string;
    requestId: string;
    stage?: string;
    diagnosticDetail?: string;
  }
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("x-request-id", payload.requestId);
  res.end(
    JSON.stringify({
      ok: false,
      code: payload.code,
      message: payload.message,
      requestId: payload.requestId,
      ...(payload.stage ? { stage: payload.stage } : {}),
      ...(payload.diagnosticDetail ? { diagnosticDetail: payload.diagnosticDetail } : {}),
    })
  );
}

function isValidInspectSuccessPayload(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  if (obj.ok !== true) return false;
  if (!obj.capability || typeof obj.capability !== "object") return false;
  if (!obj.resolution || typeof obj.resolution !== "object") return false;
  if (obj.media !== undefined && obj.media !== null) {
    if (typeof obj.media !== "object") return false;
    const media = obj.media as Record<string, unknown>;
    if (
      typeof media.title !== "string" ||
      !Array.isArray(media.videoFormats) ||
      !Array.isArray(media.audioFormats)
    ) {
      return false;
    }
  }
  return true;
}

export interface ProxyOverrides {
  workerUrl?: string;
  workerAuthToken?: string;
  isVercel?: boolean;
  proxyTimeoutMs?: number;
}

function getRequestId(req: IncomingMessage): string {
  const headerId = req.headers["x-request-id"] || req.headers["x-vercel-id"];
  if (typeof headerId === "string" && headerId.trim()) {
    return headerId.trim().slice(0, 64);
  }
  return crypto.randomUUID();
}

async function resolveRequestBody(
  req: IncomingMessage,
  contentType: string
): Promise<{ body?: BodyInit; duplex?: "half" }> {
  const preParsed = (req as IncomingMessage & { body?: unknown }).body;
  if (preParsed !== undefined) {
    if (Buffer.isBuffer(preParsed)) return { body: new Uint8Array(preParsed) };
    if (typeof preParsed === "string") return { body: preParsed };
    return { body: JSON.stringify(preParsed) };
  }

  if (req.readableEnded) {
    return {};
  }

  if (contentType.toLowerCase().includes("multipart/form-data")) {
    return {
      body: Readable.toWeb(req) as unknown as BodyInit,
      duplex: "half",
    };
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BUFFERED_BODY_BYTES) {
      throw new Error("Request body exceeded 1 MB proxy buffer limit.");
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  return { body: new Uint8Array(Buffer.concat(chunks)) };
}

function tryRedirectSignedFile(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: string,
  workerUrl: string,
  workerAuthToken: string,
  requestId: string
): boolean {
  if ((req.method || "GET").toUpperCase() !== "GET") return false;
  let parsed: URL;
  try {
    parsed = new URL(reqUrl, "http://localhost");
  } catch {
    return false;
  }

  const match = parsed.pathname.match(/^\/api\/downloads\/([^/]+)\/file$/);
  if (!match) return false;

  const jobId = decodeURIComponent(match[1]);
  const target = new URL(`${workerUrl}/api/downloads/${encodeURIComponent(jobId)}/file`);
  const inline = parsed.searchParams.get("inline");
  if (inline) {
    target.searchParams.set("inline", inline);
  }

  if (workerAuthToken) {
    const expires = Date.now() + 5 * 60 * 1000;
    const sig = crypto
      .createHmac("sha256", workerAuthToken)
      .update(`${jobId}:${expires}`)
      .digest("hex");
    target.searchParams.set("expires", String(expires));
    target.searchParams.set("sig", sig);
  }

  res.statusCode = 302;
  res.setHeader("Location", target.toString());
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("x-request-id", requestId);
  res.end();
  logger.info("Signed file redirect", {
    requestId,
    stage: "vercel_proxy_file_redirect",
    status: 302,
    jobId,
  });
  return true;
}

async function proxyToWorker(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { workerUrl: string; workerAuthToken: string; proxyTimeoutMs: number },
  requestId: string
): Promise<void> {
  const startedAt = Date.now();
  const reqUrl = req.url || "/api/health";
  const pathOnly = reqUrl.split("?")[0];
  if (!reqUrl.startsWith("/api")) {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }

  // Redirect binary file downloads & inline media playback directly to the worker
  // using a short-lived HMAC signature so large files bypass Vercel's 4.5 MB payload limit.
  if (
    tryRedirectSignedFile(req, res, reqUrl, opts.workerUrl, opts.workerAuthToken, requestId)
  ) {
    return;
  }

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const isDownloadEventsSse = /^\/api\/downloads\/[^/]+\/events(?:\?|$)/.test(reqUrl);
  const isInspectStream = pathOnly === "/api/inspect/stream";

  logger.info("Proxy request started", {
    requestId,
    stage: "vercel_proxy_start",
    method,
    path: pathOnly,
  });

  const targetUrl = `${opts.workerUrl}${reqUrl}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value || HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  headers.set("x-request-id", requestId);
  if (opts.workerAuthToken) {
    headers.set("x-worker-token", opts.workerAuthToken);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = !isDownloadEventsSse
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, opts.proxyTimeoutMs)
    : null;

  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on("close", onClose);

  try {
    const contentType = headers.get("content-type") || "";
    const resolvedBody = hasBody ? await resolveRequestBody(req, contentType) : {};

    const upstream = await fetch(targetUrl, {
      method,
      headers,
      body: resolvedBody.body,
      duplex: resolvedBody.duplex,
      redirect: "manual",
      signal: controller.signal,
    } as RequestInit & { duplex?: "half" });

    if (timer) clearTimeout(timer);

    const upstreamContentType = (upstream.headers.get("content-type") || "").toLowerCase();
    const isSseStream =
      isDownloadEventsSse || (isInspectStream && upstream.ok && upstreamContentType.includes("text/event-stream"));
    const isRedirect = upstream.status >= 300 && upstream.status < 400;
    const isBinary =
      upstreamContentType.startsWith("video/") ||
      upstreamContentType.startsWith("audio/") ||
      upstreamContentType.includes("application/octet-stream");

    if (isSseStream || isRedirect || isBinary) {
      res.statusCode = upstream.status;
      res.setHeader("x-request-id", requestId);
      res.setHeader("x-vercel-duration-ms", String(Date.now() - startedAt));
      const wasCompressed = upstream.headers.has("content-encoding");
      upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP_HEADERS.has(lower)) return;
        if (wasCompressed && (lower === "content-encoding" || lower === "content-length")) return;
        res.setHeader(key, value);
      });

      if (!upstream.body) {
        res.end();
        logger.info("Proxy response complete", {
          requestId,
          stage: "vercel_proxy_complete",
          method,
          path: pathOnly,
          status: upstream.status,
          durationMs: Date.now() - startedAt,
        });
        return;
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import("node:stream/web").ReadableStream
      );

      await new Promise<void>((resolve) => {
        const done = () => {
          res.off("finish", done);
          res.off("close", done);
          resolve();
        };
        res.once("finish", done);
        res.once("close", done);
        nodeStream.on("error", (streamErr) => {
          logger.error("Proxy upstream stream error", {
            requestId,
            stage: "vercel_proxy_stream_error",
            method,
            path: pathOnly,
            durationMs: Date.now() - startedAt,
            error: streamErr instanceof Error ? streamErr.message : "stream error",
          });
          if (!res.writableEnded) res.end();
          done();
        });
        nodeStream.pipe(res);
      });

      logger.info("Proxy response complete", {
        requestId,
        stage: "vercel_proxy_complete",
        method,
        path: pathOnly,
        status: upstream.status,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const rawText = await upstream.text();
    if (rawText.length > MAX_JSON_RESPONSE_BYTES) {
      logger.error("Worker response exceeded size limit", {
        requestId,
        stage: "vercel_proxy_response_too_large",
        method,
        path: pathOnly,
        status: 502,
        durationMs: Date.now() - startedAt,
      });
      sendJsonError(res, 502, {
        code: "INVALID_WORKER_RESPONSE",
        requestId,
        stage: "vercel_proxy_response_too_large",
        message: "The media worker returned an unexpectedly large response.",
      });
      return;
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (!parsed || typeof parsed !== "object") {
      if (upstream.status === 504) {
        logger.error("Worker gateway timeout (non-JSON)", {
          requestId,
          stage: "vercel_proxy_upstream_timeout",
          method,
          path: pathOnly,
          status: 504,
          durationMs: Date.now() - startedAt,
        });
        sendJsonError(res, 504, {
          code: "EXTRACTION_TIMEOUT",
          requestId,
          stage: "vercel_proxy_upstream_timeout",
          message: "The source or extraction server took too long to respond. Please try again later.",
          diagnosticDetail: `Worker returned non-JSON HTTP ${upstream.status}.`,
        });
        return;
      }

      if (upstream.status === 502 || upstream.status === 503 || upstream.status === 500) {
        logger.error("Worker upstream unavailable (non-JSON)", {
          requestId,
          stage: "vercel_proxy_upstream_unavailable",
          method,
          path: pathOnly,
          upstreamStatus: upstream.status,
          durationMs: Date.now() - startedAt,
        });
        sendJsonError(res, 503, {
          code: "WORKER_UNAVAILABLE",
          requestId,
          stage: "vercel_proxy_upstream_unavailable",
          message: "The media worker service is temporarily unavailable. Please try again shortly.",
          diagnosticDetail: `Worker returned non-JSON HTTP ${upstream.status}.`,
        });
        return;
      }

      logger.error("Worker returned malformed JSON", {
        requestId,
        stage: "vercel_proxy_json_parse",
        method,
        path: pathOnly,
        upstreamStatus: upstream.status,
        durationMs: Date.now() - startedAt,
      });
      sendJsonError(res, 502, {
        code: "INVALID_WORKER_RESPONSE",
        requestId,
        stage: "vercel_proxy_json_parse",
        message: "The media worker returned a malformed or non-JSON response.",
        diagnosticDetail: `Upstream HTTP ${upstream.status} body could not be parsed as JSON.`,
      });
      return;
    }

    if (
      upstream.status === 401 &&
      (parsed.code === "UNAUTHORIZED" || parsed.code === "WORKER_AUTH_ERROR")
    ) {
      logger.error("Worker rejected authentication token", {
        requestId,
        stage: "vercel_proxy_auth",
        method,
        path: pathOnly,
        status: 401,
        durationMs: Date.now() - startedAt,
      });
      sendJsonError(res, 401, {
        code: "WORKER_AUTH_ERROR",
        requestId,
        stage: "vercel_proxy_auth",
        message: "Worker authentication failed. Verify WORKER_AUTH_TOKEN matches between Vercel and the Render worker.",
        diagnosticDetail: "Worker returned 401 for x-worker-token.",
      });
      return;
    }

    if (pathOnly === "/api/inspect" && upstream.ok && !isValidInspectSuccessPayload(parsed)) {
      logger.error("Worker /api/inspect response failed contract check", {
        requestId,
        stage: "vercel_proxy_contract_check",
        method,
        path: pathOnly,
        status: 502,
        durationMs: Date.now() - startedAt,
      });
      sendJsonError(res, 502, {
        code: "INVALID_WORKER_RESPONSE",
        requestId,
        stage: "vercel_proxy_contract_check",
        message: "The media worker returned an incomplete or malformed inspection response.",
      });
      return;
    }

    if (parsed.ok === false && typeof parsed.code !== "string") {
      sendJsonError(res, 502, {
        code: "INVALID_WORKER_RESPONSE",
        requestId,
        stage: "vercel_proxy_contract_check",
        message: "The media worker returned a malformed error response.",
      });
      return;
    }

    res.statusCode = upstream.status;
    res.setHeader("x-request-id", requestId);
    res.setHeader("x-vercel-duration-ms", String(Date.now() - startedAt));
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) return;
      if (lower === "content-encoding" || lower === "content-length") return;
      res.setHeader(key, value);
    });
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(rawText);

    logger.info("Proxy response complete", {
      requestId,
      stage: "vercel_proxy_complete",
      method,
      path: pathOnly,
      status: upstream.status,
      durationMs: Date.now() - startedAt,
    });
  } catch (err) {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      logger.error("Proxy request timed out", {
        requestId,
        stage: "vercel_proxy_timeout",
        method,
        path: pathOnly,
        status: 504,
        durationMs: Date.now() - startedAt,
        errorCode: "EXTRACTION_TIMEOUT",
      });
      sendJsonError(res, 504, {
        code: "EXTRACTION_TIMEOUT",
        requestId,
        stage: "vercel_proxy_timeout",
        message: "The source or extraction server took too long to respond. Please try again later.",
      });
      return;
    }
    if (controller.signal.aborted) return;

    const reason = err instanceof Error ? err.message : "Unknown upstream fetch error";
    logger.error("Proxy request failed", {
      requestId,
      stage: "vercel_proxy_error",
      method,
      path: pathOnly,
      status: 502,
      durationMs: Date.now() - startedAt,
      errorCode: "WORKER_UNAVAILABLE",
      error: reason,
    });
    sendJsonError(res, 502, {
      code: "WORKER_UNAVAILABLE",
      requestId,
      stage: "vercel_proxy_error",
      message: "The media worker is unavailable or unreachable right now.",
      diagnosticDetail: reason,
    });
  } finally {
    res.off("close", onClose);
  }
}

export async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  overrides?: ProxyOverrides
): Promise<void> {
  const requestId = getRequestId(req);
  const workerUrl = (overrides?.workerUrl ?? config.workerUrl).trim().replace(/\/+$/, "");
  const workerAuthToken = (overrides?.workerAuthToken ?? config.workerAuthToken).trim();
  const isVercel =
    overrides?.isVercel ?? (process.env.VERCEL === "1" || process.env.VERCEL === "true");
  const proxyTimeoutMs = overrides?.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;

  if (workerUrl) {
    await proxyToWorker(req, res, { workerUrl, workerAuthToken, proxyTimeoutMs }, requestId);
    return;
  }

  // On Vercel production, never fall back to local yt-dlp/gallery-dl binaries.
  if (isVercel) {
    const reqUrl = req.url || "/api/health";
    if (reqUrl.startsWith("/api/health")) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("x-request-id", requestId);
      res.end(
        JSON.stringify({
          ok: false,
          status: "worker_not_configured",
          workerConfigured: false,
          requestId,
        })
      );
      return;
    }

    logger.error("Worker URL not configured on Vercel", {
      requestId,
      stage: "vercel_proxy_config_error",
      status: 503,
      errorCode: "WORKER_UNAVAILABLE",
    });
    sendJsonError(res, 503, {
      code: "WORKER_UNAVAILABLE",
      requestId,
      stage: "vercel_proxy_config_error",
      message:
        "WORKER_URL is not configured in Vercel Production environment variables. Add WORKER_URL (your deployed Docker worker HTTPS URL) and WORKER_AUTH_TOKEN in Vercel Project Settings -> Environment Variables (Production), then redeploy.",
    });
    return;
  }

  const app = getLocalApp();
  app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleProxyRequest(req, res);
}
