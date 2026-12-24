import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { config } from "../server/config/env.js";
import { createApp } from "../server/index.js";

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
]);

const DEFAULT_PROXY_TIMEOUT_MS = 55_000;

export interface ProxyOverrides {
  workerUrl?: string;
  workerAuthToken?: string;
  isVercel?: boolean;
  proxyTimeoutMs?: number;
}

function tryRedirectSignedFile(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: string,
  workerUrl: string,
  workerAuthToken: string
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
  res.end();
  return true;
}

async function proxyToWorker(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { workerUrl: string; workerAuthToken: string; proxyTimeoutMs: number }
): Promise<void> {
  const reqUrl = req.url || "/api/health";
  if (!reqUrl.startsWith("/api")) {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }

  // Redirect binary file downloads & inline media playback directly to the worker
  // using a short-lived HMAC signature so large files bypass Vercel's 4.5 MB payload limit.
  if (tryRedirectSignedFile(req, res, reqUrl, opts.workerUrl, opts.workerAuthToken)) {
    return;
  }

  const targetUrl = `${opts.workerUrl}${reqUrl}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value || HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  if (opts.workerAuthToken) {
    headers.set("x-worker-token", opts.workerAuthToken);
  }

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const isSse = /^\/api\/downloads\/[^/]+\/events(?:\?|$)/.test(reqUrl);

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
  req.on("close", onClose);

  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as unknown as BodyInit) : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual",
      signal: controller.signal,
    } as RequestInit & { duplex?: "half" });

    if (timer) clearTimeout(timer);

    res.statusCode = upstream.status;
    const wasCompressed = upstream.headers.has("content-encoding");
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) return;
      if (wasCompressed && (lower === "content-encoding" || lower === "content-length")) return;
      res.setHeader(key, value);
    });

    if (!upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(
      upstream.body as unknown as import("node:stream/web").ReadableStream
    );
    nodeStream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (timer) clearTimeout(timer);
    if (timedOut) {
      res.statusCode = 504;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: false,
          code: "WORKER_TIMEOUT",
          message: "The media worker timed out while processing this request. Please try again.",
        })
      );
      return;
    }
    if (controller.signal.aborted) return;
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ok: false,
        code: "WORKER_UNREACHABLE",
        message:
          err instanceof Error
            ? `Could not reach media worker: ${err.message}`
            : "Could not reach media worker.",
      })
    );
  } finally {
    req.off("close", onClose);
  }
}

export async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  overrides?: ProxyOverrides
): Promise<void> {
  const workerUrl = (overrides?.workerUrl ?? config.workerUrl).trim().replace(/\/+$/, "");
  const workerAuthToken = (overrides?.workerAuthToken ?? config.workerAuthToken).trim();
  const isVercel =
    overrides?.isVercel ?? (process.env.VERCEL === "1" || process.env.VERCEL === "true");
  const proxyTimeoutMs = overrides?.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;

  if (workerUrl) {
    await proxyToWorker(req, res, { workerUrl, workerAuthToken, proxyTimeoutMs });
    return;
  }

  // On Vercel production, never fall back to local yt-dlp/gallery-dl binaries.
  if (isVercel) {
    const reqUrl = req.url || "/api/health";
    if (reqUrl.startsWith("/api/health")) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: false,
          status: "worker_not_configured",
          workerConfigured: false,
        })
      );
      return;
    }

    res.statusCode = 503;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ok: false,
        code: "WORKER_NOT_CONFIGURED",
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
