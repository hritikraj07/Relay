import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleProxyRequest } from "../api/index.js";
import { config } from "../server/config/env.js";
import { createApp } from "../server/index.js";
import { toUnifiedAdapter } from "../server/providers/adapter.js";
import { youtubeProvider } from "../server/providers/youtube.js";
import { buildYtDlpMetadata, type YtDlpInfoJson } from "../server/providers/ytdlpHelper.js";
import { jobStore } from "../server/services/jobStore.js";
import {
  buildNormalizedInspection,
  validateNormalizedInspection,
} from "../server/services/normalizeInspection.js";
import { resolveUniversalUrl } from "../server/url/universalResolver.js";
import { parseDurationSeconds } from "../server/utils/duration.js";
import * as mediaTools from "../server/utils/mediaTools.js";

describe("Relay comprehensive regression suite", () => {
  const app = createApp();

  it("1-3. validates URLs, identifies providers, and canonicalizes short/tracking links", async () => {
    const emptyRes = await request(app).post("/api/inspect").send({ url: "   " });
    expect(emptyRes.status).toBe(400);

    const ssrfRes = await request(app)
      .post("/api/inspect")
      .send({ url: "http://169.254.169.254/latest/meta-data/" });
    expect(ssrfRes.status).toBe(400);
    expect(ssrfRes.body.code).toBe("SSRF_BLOCKED");

    const ytRef = await resolveUniversalUrl(
      "https://youtu.be/jNQXAC9IVRw?si=abc123&t=5"
    );
    expect(ytRef.platform).toBe("youtube");
    expect(ytRef.canonicalUrl).toBe("https://www.youtube.com/watch?v=jNQXAC9IVRw&t=5");

    const vimeoRef = await resolveUniversalUrl("https://vimeo.com/76979871");
    expect(vimeoRef.platform).toBe("vimeo");

    const scRef = await resolveUniversalUrl("https://soundcloud.com/artist/track");
    expect(scRef.platform).toBe("soundcloud");

    const archiveRef = await resolveUniversalUrl("https://archive.org/details/BigBuckBunny_124");
    expect(archiveRef.platform).toBe("archive-org");

    const directRef = await resolveUniversalUrl("https://example.com/clip.mp4");
    expect(directRef.platform).toBe("direct-media");
  });

  it("4. enforces worker x-worker-token auth while permitting /api/health and valid HMAC-signed file downloads", async () => {
    const prevToken = config.workerAuthToken;
    config.workerAuthToken = "test-worker-secret-123456";
    const authApp = createApp();

    try {
      const healthRes = await request(authApp).get("/api/health");
      expect(healthRes.status).toBe(200);

      const unauthRes = await request(authApp).get("/api/system/health");
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.body.code).toBe("UNAUTHORIZED");

      const authRes = await request(authApp)
        .get("/api/providers")
        .set("x-worker-token", "test-worker-secret-123456");
      expect(authRes.status).toBe(200);

      const jobId = "signed-test-job";
      const expires = Date.now() + 60_000;
      const sig = crypto
        .createHmac("sha256", config.workerAuthToken)
        .update(`${jobId}:${expires}`)
        .digest("hex");

      // Passes auth middleware (reaches handler -> 404 job not found rather than 401)
      const validSigRes = await request(authApp).get(
        `/api/downloads/${jobId}/file?expires=${expires}&sig=${sig}`
      );
      expect(validSigRes.status).toBe(404);

      const expiredSigRes = await request(authApp).get(
        `/api/downloads/${jobId}/file?expires=${Date.now() - 1000}&sig=${sig}`
      );
      expect(expiredSigRes.status).toBe(401);

      const badSigRes = await request(authApp).get(
        `/api/downloads/${jobId}/file?expires=${expires}&sig=tampered`
      );
      expect(badSigRes.status).toBe(401);
    } finally {
      config.workerAuthToken = prevToken;
    }
  });

  describe("5 & 19. Vercel proxy worker connectivity, signed redirect, missing config, and timeout", () => {
    let mockWorkerServer: http.Server;
    let mockWorkerUrl: string;
    let receivedToken: string | undefined;

    beforeAll(async () => {
      mockWorkerServer = http.createServer((req, res) => {
        receivedToken = req.headers["x-worker-token"] as string | undefined;
        if (req.url === "/api/slow") {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.statusCode = 200;
              res.end(JSON.stringify({ ok: true }));
            }
          }, 250);
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST") {
          let body = "";
          req.on("data", (c) => {
            body += c.toString();
          });
          req.on("end", () => {
            res.end(JSON.stringify({ ok: true, proxiedPath: req.url, echoed: body }));
          });
          return;
        }
        res.end(JSON.stringify({ ok: true, proxiedPath: req.url }));
      });
      await new Promise<void>((resolve) => {
        mockWorkerServer.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = mockWorkerServer.address() as { port: number };
      mockWorkerUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => mockWorkerServer.close(() => resolve()));
    });

    it("forwards requests to worker with x-worker-token, redirects signed file downloads, and handles missing config/timeouts", async () => {
      const proxyApp = http.createServer((req, res) => {
        const mode = req.headers["x-test-mode"];
        if (mode === "missing-vercel") {
          void handleProxyRequest(req, res, { workerUrl: "", isVercel: true });
          return;
        }
        if (mode === "timeout") {
          void handleProxyRequest(req, res, {
            workerUrl: mockWorkerUrl,
            workerAuthToken: "proxy-secret",
            proxyTimeoutMs: 50,
          });
          return;
        }
        if (mode === "unreachable") {
          void handleProxyRequest(req, res, {
            workerUrl: "http://127.0.0.1:1",
            workerAuthToken: "proxy-secret",
            proxyTimeoutMs: 500,
          });
          return;
        }
        void handleProxyRequest(req, res, {
          workerUrl: mockWorkerUrl,
          workerAuthToken: "proxy-secret",
        });
      });

      const okRes = await request(proxyApp).get("/api/providers");
      expect(okRes.status).toBe(200);
      expect(okRes.body.proxiedPath).toBe("/api/providers");
      expect(receivedToken).toBe("proxy-secret");

      const postRes = await request(proxyApp)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" });
      expect(postRes.status).toBe(200);
      expect(postRes.body.proxiedPath).toBe("/api/inspect");
      expect(JSON.parse(postRes.body.echoed)).toEqual({
        url: "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      });

      const redirectRes = await request(proxyApp).get("/api/downloads/job-42/file?inline=1");
      expect(redirectRes.status).toBe(302);
      const loc = new URL(redirectRes.headers.location);
      expect(loc.origin).toBe(mockWorkerUrl);
      expect(loc.pathname).toBe("/api/downloads/job-42/file");
      expect(loc.searchParams.get("inline")).toBe("1");
      expect(loc.searchParams.get("sig")).toBeTruthy();
      expect(loc.searchParams.get("expires")).toBeTruthy();

      const missingRes = await request(proxyApp)
        .get("/api/providers")
        .set("x-test-mode", "missing-vercel");
      expect(missingRes.status).toBe(503);
      expect(missingRes.body.code).toBe("WORKER_NOT_CONFIGURED");

      const timeoutRes = await request(proxyApp)
        .get("/api/slow")
        .set("x-test-mode", "timeout");
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.body.code).toBe("WORKER_TIMEOUT");

      const unreachableRes = await request(proxyApp)
        .get("/api/providers")
        .set("x-test-mode", "unreachable");
      expect(unreachableRes.status).toBe(502);
      expect(unreachableRes.body.code).toBe("WORKER_UNREACHABLE");
    });
  });

  it("6-12. normalizes metadata, handles missing duration/filesize, and discovers video-only, audio-only, combined, and merged formats", () => {
    expect(parseDurationSeconds("03:42")).toBe(222);
    expect(parseDurationSeconds("1:02:03")).toBe(3723);
    expect(parseDurationSeconds(0)).toBeNull();
    expect(parseDurationSeconds(null)).toBeNull();

    // 7 & 8: Missing duration and missing filesize must NOT fail format discovery
    const missingMetaInfo: YtDlpInfoJson = {
      id: "no-dur-no-size",
      title: "Stream Without Duration Or Size",
      uploader: "Creator",
      duration: null,
      formats: [
        {
          format_id: "137",
          ext: "mp4",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
          fps: 30,
          filesize: null,
          filesize_approx: null,
        },
      ],
    };
    const videoOnlyMeta = buildYtDlpMetadata({
      info: missingMetaInfo,
      providerId: "youtube",
      providerName: "YouTube",
      sourceUrl: "https://www.youtube.com/watch?v=no-dur-no-size",
      normalizedUrl: "https://www.youtube.com/watch?v=no-dur-no-size",
      allowVideo: true,
      allowAudio: true,
    });
    expect(videoOnlyMeta.durationSeconds).toBeNull();
    expect(videoOnlyMeta.videoFormats).toHaveLength(1);
    expect(videoOnlyMeta.videoFormats[0].hasAudio).toBe(false);
    expect(videoOnlyMeta.videoFormats[0].filesizeBytes).toBeNull();
    const normalizedVideoOnly = validateNormalizedInspection(
      buildNormalizedInspection(videoOnlyMeta)
    );
    expect(normalizedVideoOnly.videoFormats[0].formatType).toBe("video");
    expect(normalizedVideoOnly.fileSize).toBeNull();

    // 10: Audio-only source
    const audioOnlyInfo: YtDlpInfoJson = {
      id: "audio-only",
      title: "Audio Track",
      duration_string: "02:30",
      formats: [
        {
          format_id: "251",
          ext: "webm",
          vcodec: "none",
          acodec: "opus",
          abr: 160,
          filesize: 3_000_000,
        },
      ],
    };
    const audioMeta = buildYtDlpMetadata({
      info: audioOnlyInfo,
      providerId: "soundcloud",
      providerName: "SoundCloud",
      sourceUrl: "https://soundcloud.com/a/b",
      normalizedUrl: "https://soundcloud.com/a/b",
      allowVideo: false,
      allowAudio: true,
    });
    expect(audioMeta.durationSeconds).toBe(150);
    expect(audioMeta.videoFormats).toHaveLength(0);
    expect(audioMeta.audioFormats.length).toBeGreaterThanOrEqual(2);

    // 11 & 12: Combined format vs separate-stream FFmpeg merge with combined size
    const mixedInfo: YtDlpInfoJson = {
      id: "mixed-1",
      title: "Mixed Streams",
      duration: 120,
      formats: [
        {
          format_id: "137",
          ext: "mp4",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
          filesize: 20_000_000,
        },
        {
          format_id: "22",
          ext: "mp4",
          vcodec: "avc1.64001F",
          acodec: "mp4a.40.2",
          width: 1280,
          height: 720,
          filesize: 12_000_000,
        },
        {
          format_id: "140",
          ext: "m4a",
          vcodec: "none",
          acodec: "mp4a.40.2",
          abr: 128,
          filesize: 2_000_000,
        },
      ],
    };
    const mixedMeta = buildYtDlpMetadata({
      info: mixedInfo,
      providerId: "youtube",
      providerName: "YouTube",
      sourceUrl: "https://www.youtube.com/watch?v=mixed-1",
      normalizedUrl: "https://www.youtube.com/watch?v=mixed-1",
      allowVideo: true,
      allowAudio: true,
    });
    const f1080 = mixedMeta.videoFormats.find((v) => v.resolutionHeight === 1080)!;
    const f720 = mixedMeta.videoFormats.find((v) => v.resolutionHeight === 720)!;
    expect(f1080.id).toBe("137+140");
    expect(f1080.requiresMerge).toBe(true);
    expect(f1080.filesizeBytes).toBe(22_000_000);
    expect(f1080.filesizeEstimated).toBe(false);
    expect(f720.id).toBe("22");
    expect(f720.requiresMerge).toBe(false);
    expect(f720.filesizeBytes).toBe(12_000_000);

    const normalizedMixed = validateNormalizedInspection(buildNormalizedInspection(mixedMeta));
    expect(normalizedMixed.selectedFormat?.downloadCapability).toBe("ffmpeg_merge");
    expect(normalizedMixed.availableQualities).toContain("1080p Full HD");
    expect(normalizedMixed.availableQualities).toContain("720p HD");
  });

  it("13-16. handles invalid format selection, file range streaming, cancellation, and retry", async () => {
    const spy = vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary, args) => {
      if (binary === "yt-dlp" && args.includes("--dump-single-json")) {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            id: "ytMock12345",
            title: "Mock YouTube Video",
            uploader: "Test Channel",
            duration: 42,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                filesize: 1_024_000,
              },
            ],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "mock stop" };
    });

    try {
      const inspectRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=ytMock12345" });
      expect(inspectRes.status).toBe(200);
      expect(inspectRes.body.success).toBe(true);
      expect(inspectRes.body.normalized.duration).toBe(42);
      expect(inspectRes.body.normalized.fileSize).toBe(1_024_000);

      const badFormatRes = await request(app)
        .post("/api/downloads")
        .send({
          mediaId: inspectRes.body.media.id,
          sourceUrl: "https://www.youtube.com/watch?v=ytMock12345",
          mediaKind: "video",
          formatId: "nonexistent-format",
        });
      expect(badFormatRes.status).toBe(400);
      expect(badFormatRes.body.code).toBe("FORMAT_UNAVAILABLE");

      // Create a completed job pointing to a real file in config.tempDir and test streaming + range
      await fsp.mkdir(config.tempDir, { recursive: true });
      const sampleFile = path.join(config.tempDir, "stream-test.mp4");
      await fsp.writeFile(sampleFile, Buffer.from("0123456789abcdef"));

      const now = new Date().toISOString();
      const job = jobStore.createJob(
        {
          id: "stream-job-1",
          mediaId: inspectRes.body.media.id,
          providerId: "youtube",
          providerName: "YouTube",
          sourceUrl: "https://www.youtube.com/watch?v=ytMock12345",
          title: "Mock YouTube Video",
          creator: "Test Channel",
          thumbnailUrl: null,
          durationSeconds: 42,
          mediaKind: "video",
          formatId: "18",
          formatLabel: "360p · MP4",
          container: "mp4",
          qualityLabel: "360p",
          filenameConvention: "title_quality",
          outputFilename: "Mock YouTube Video [360p].mp4",
          status: "download_ready",
          progressPercent: 100,
          downloadedBytes: 16,
          totalBytes: 16,
          speedBytesPerSec: null,
          etaSeconds: null,
          fileSizeBytes: 16,
          fileAvailable: true,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          errorMessage: null,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
          internalFilePath: sampleFile,
          mimeType: "video/mp4",
        },
        new AbortController()
      );

      const streamRes = await request(app).get(`/api/downloads/${job.id}/file`);
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers["content-type"]).toContain("video/mp4");
      expect(streamRes.headers["content-disposition"]).toContain("attachment;");
      expect(streamRes.headers["content-length"]).toBe("16");

      const rangeRes = await request(app)
        .get(`/api/downloads/${job.id}/file?inline=1`)
        .set("Range", "bytes=0-3");
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers["content-range"]).toBe("bytes 0-3/16");

      // Test cancel & retry
      const queuedController = new AbortController();
      const cancelJob = jobStore.createJob(
        {
          ...job,
          id: "cancel-job-1",
          status: "processing",
          fileAvailable: false,
          internalFilePath: null,
        },
        queuedController
      );

      const cancelRes = await request(app).post(`/api/downloads/${cancelJob.id}/cancel`);
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.job.status).toBe("cancelled");
      expect(queuedController.signal.aborted).toBe(true);

      const retryRes = await request(app).post(`/api/downloads/${cancelJob.id}/retry`);
      expect(retryRes.status).toBe(202);
      expect(retryRes.body.job.id).not.toBe(cancelJob.id);

      if (fs.existsSync(sampleFile)) await fsp.rm(sampleFile, { force: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("17, 18 & 20. rejects unsupported/restricted sources, exposes unified adapter, and rejects malformed responses", async () => {
    const unknownRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://example.com/random-article" });
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body.code).toBe("UNKNOWN_PLATFORM");

    const tiktokRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.tiktok.com/@user/video/1234567890" });
    expect(tiktokRes.status).toBe(403);
    expect(tiktokRes.body.code).toBe("DOWNLOAD_NOT_PERMITTED");

    expect(() => validateNormalizedInspection({ success: true })).toThrow();

    const ytAdapter = toUnifiedAdapter(youtubeProvider);
    expect(ytAdapter.canHandle(new URL("https://www.youtube.com/watch?v=jNQXAC9IVRw"))).toBe(true);
    expect(ytAdapter.getErrorDetails().providerId).toBe("youtube");
  });
});
