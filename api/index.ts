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

async function proxyToWorker(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reqUrl = req.url || "/api/health";
  if (!reqUrl.startsWith("/api")) {
    res.statusCode = 404;
    res.end("Not found");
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
    upstream.headers.forEach((value, key) => {
      if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });

    if (!upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body as unknown as import("node:stream/web").ReadableStream);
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
  const app = getLocalApp();
  app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}
