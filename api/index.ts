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

function tryRedirectSignedFile(req: IncomingMessage, res: ServerResponse, reqUrl: string): boolean {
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
  const target = new URL(`${config.workerUrl}/api/downloads/${encodeURIComponent(jobId)}/file`);
  const inline = parsed.searchParams.get("inline");
  if (inline) {
    target.searchParams.set("inline", inline);
  }

  if (config.workerAuthToken) {
    const expires = Date.now() + 5 * 60 * 1000;
    const sig = crypto
      .createHmac("sha256", config.workerAuthToken)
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

async function proxyToWorker(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reqUrl = req.url || "/api/health";
  if (!reqUrl.startsWith("/api")) {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }

  // Redirect binary file downloads & inline media playback directly to the worker
  // using a short-lived HMAC signature so large files bypass Vercel's 4.5 MB payload limit.
  if (tryRedirectSignedFile(req, res, reqUrl)) {
    return;
  }

  const targetUrl = `${config.workerUrl}${reqUrl}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value || HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  if (config.workerAuthToken) {
    headers.set("x-worker-token", config.workerAuthToken);
  }

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  const controller = new AbortController();
  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as unknown as BodyInit) : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual",
      signal: controller.signal,
    } as RequestInit & { duplex?: "half" });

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
    if (controller.signal.aborted) return;
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        ok: false,
        error: {
          code: "WORKER_UNREACHABLE",
          message:
            err instanceof Error
              ? `Could not reach media worker: ${err.message}`
              : "Could not reach media worker.",
        },
      })
    );
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (config.workerUrl) {
    await proxyToWorker(req, res);
    return;
  }

  // On Vercel production, never fall back to local yt-dlp/gallery-dl binaries.
  if (process.env.VERCEL === "1" || process.env.VERCEL === "true") {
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
