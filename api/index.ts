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
  const isSse = /^\/api\/downloads\/[^/]+\/events(?:\?|$)/.test(reqUrl);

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
  const timer = !isSse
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

    res.statusCode = upstream.status;
    res.setHeader("x-request-id", requestId);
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
        errorCode: "WORKER_TIMEOUT",
      });
      res.statusCode = 504;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("x-request-id", requestId);
      res.end(
        JSON.stringify({
          ok: false,
          code: "WORKER_TIMEOUT",
          requestId,
          message: "The media worker timed out while processing this request. Please try again.",
        })
      );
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
      errorCode: "WORKER_UNREACHABLE",
      error: reason,
    });
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("x-request-id", requestId);
    res.end(
      JSON.stringify({
        ok: false,
        code: "WORKER_UNREACHABLE",
        requestId,
        message: `Could not reach media worker: ${reason}`,
      })
    );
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
      errorCode: "WORKER_NOT_CONFIGURED",
    });
    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("x-request-id", requestId);
    res.end(
      JSON.stringify({
        ok: false,
        code: "WORKER_NOT_CONFIGURED",
        requestId,
        message:
          "WORKER_URL is not configured in Vercel Production environment variables. Add WORKER_URL (your deployed Docker worker HTTPS URL) and WORKER_AUTH_TOKEN in Vercel Project Settings -> Environment Variables (Production), then redeploy.",
      })
    );
    return;
  }

  const app = getLocalApp();
  app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await handleProxyRequest(req, res);
}
