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
import { clearInspectionCache } from "../server/providers/registry.js";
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
      expect(unauthRes.body.code).toBe("WORKER_AUTH_ERROR");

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
        if (req.url === "/api/html-503") {
          res.statusCode = 503;
          res.setHeader("Content-Type", "text/html");
          res.end("<html><body>Service Unavailable</body></html>");
          return;
        }
        if (req.url === "/api/bad-json") {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end("{truncated-json");
          return;
        }
        if (req.url === "/api/auth-fail") {
          res.statusCode = 401;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, code: "UNAUTHORIZED", message: "Invalid token" }));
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
            if (req.headers["x-bad-inspect"] === "1") {
              res.end(JSON.stringify({ ok: true, missingFields: true }));
              return;
            }
            res.end(
              JSON.stringify({
                ok: true,
                proxiedPath: req.url,
                echoed: body,
                capability: { id: "youtube", name: "YouTube" },
                resolution: { canonicalUrl: "https://www.youtube.com/watch?v=jNQXAC9IVRw" },
              })
            );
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
      expect(missingRes.body.code).toBe("WORKER_UNAVAILABLE");

      const timeoutRes = await request(proxyApp)
        .get("/api/slow")
        .set("x-test-mode", "timeout");
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.body.code).toBe("EXTRACTION_TIMEOUT");

      const unreachableRes = await request(proxyApp)
        .get("/api/providers")
        .set("x-test-mode", "unreachable");
      expect(unreachableRes.status).toBe(502);
      expect(unreachableRes.body.code).toBe("WORKER_UNAVAILABLE");

      const html503Res = await request(proxyApp).get("/api/html-503");
      expect(html503Res.status).toBe(503);
      expect(html503Res.body.code).toBe("WORKER_UNAVAILABLE");

      const badJsonRes = await request(proxyApp).get("/api/bad-json");
      expect(badJsonRes.status).toBe(502);
      expect(badJsonRes.body.code).toBe("INVALID_WORKER_RESPONSE");

      const authFailRes = await request(proxyApp).get("/api/auth-fail");
      expect(authFailRes.status).toBe(401);
      expect(authFailRes.body.code).toBe("WORKER_AUTH_ERROR");

      const badInspectRes = await request(proxyApp)
        .post("/api/inspect")
        .set("x-bad-inspect", "1")
        .send({ url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" });
      expect(badInspectRes.status).toBe(502);
      expect(badInspectRes.body.code).toBe("INVALID_WORKER_RESPONSE");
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

  it("21. classifies yt-dlp extraction errors accurately in a single subprocess without stacking retries or inventing formats", async () => {
    // a) Metadata-only / storyboard-only result must NOT invent audio formats
    const storyboardMeta = buildYtDlpMetadata({
      info: {
        id: "storyboard-only",
        title: "Storyboard Only",
        duration: 60,
        formats: [
          {
            format_id: "sb0",
            ext: "mhtml",
            protocol: "mhtml",
            format_note: "storyboard",
          },
        ],
      },
      providerId: "youtube",
      providerName: "YouTube",
      sourceUrl: "https://www.youtube.com/watch?v=sb000000001",
      normalizedUrl: "https://www.youtube.com/watch?v=sb000000001",
      allowVideo: true,
      allowAudio: true,
    });
    expect(storyboardMeta.videoFormats).toHaveLength(0);
    expect(storyboardMeta.audioFormats).toHaveLength(0);

    // b) Successful inspection uses a single android_vr + --force-ipv4 subprocess and reports phase timings
    clearInspectionCache();
    const okSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        id: "jNQXAC9IVRw",
        title: "Me at the zoo",
        duration: 19,
        formats: [
          {
            format_id: "18",
            ext: "mp4",
            vcodec: "avc1.42001E",
            acodec: "mp4a.40.2",
            width: 640,
            height: 360,
            filesize: 900_000,
          },
        ],
      }),
    });
    try {
      const okRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" });
      expect(okRes.status).toBe(200);
      expect(okRes.body.media.title).toBe("Me at the zoo");
      expect(okRes.body.media.videoFormats).toHaveLength(1);
      expect(okSpy).toHaveBeenCalledTimes(1);
      const args = okSpy.mock.calls[0][1];
      expect(args).toContain("--force-ipv4");
      expect(args).toContain("youtube:player_client=android_vr");
      expect(args).not.toContain("--js-runtimes");
      expect(typeof okRes.body.timings?.resolveUrlMs).toBe("number");
      expect(typeof okRes.body.timings?.cacheCheckMs).toBe("number");
      expect(typeof okRes.body.timings?.queueWaitMs).toBe("number");
      expect(typeof okRes.body.timings?.extractionMs).toBe("number");
      expect(typeof okRes.body.timings?.workerDurationMs).toBe("number");
      expect(typeof okRes.body.timings?.subprocessCount).toBe("number");
    } finally {
      okSpy.mockRestore();
    }

    // c) Extraction error fails cleanly in 1 subprocess with EXTRACTION_FAILED (not NO_DOWNLOADABLE_MEDIA)
    clearInspectionCache();
    const failSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: [youtube] 9bZkp7q19f0: No video formats found!",
    });
    try {
      const extractFailRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=9bZkp7q19f0" });
      expect(extractFailRes.status).toBe(502);
      expect(extractFailRes.body.code).toBe("EXTRACTION_FAILED");
      expect(extractFailRes.body.diagnosticDetail).toContain("No video formats found");
      expect(failSpy).toHaveBeenCalledTimes(1);
    } finally {
      failSpy.mockRestore();
    }

    // d) Genuine removed media -> VIDEO_UNAVAILABLE (404), NOT NO_DOWNLOADABLE_MEDIA
    clearInspectionCache();
    const removedSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: [youtube] kJQP7kiw5Fk: Video unavailable. This video has been removed by the uploader",
    });
    try {
      const removedRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=kJQP7kiw5Fk" });
      expect(removedRes.status).toBe(404);
      expect(removedRes.body.code).toBe("VIDEO_UNAVAILABLE");
      expect(removedSpy).toHaveBeenCalledTimes(1);
    } finally {
      removedSpy.mockRestore();
    }

    // e) Curly apostrophe "This content isn’t available" -> VIDEO_UNAVAILABLE (404) in a single call
    clearInspectionCache();
    const contentUnavailableFailSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: [youtube] M7lc1UVf-VE: Video unavailable. This content isn\u2019t available.",
    });
    try {
      const unavailRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=M7lc1UVf-VE" });
      expect(unavailRes.status).toBe(404);
      expect(unavailRes.body.code).toBe("VIDEO_UNAVAILABLE");
      expect(contentUnavailableFailSpy).toHaveBeenCalledTimes(1);
    } finally {
      contentUnavailableFailSpy.mockRestore();
    }

    clearInspectionCache();
    const thisVideoUnavailSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: [youtube] AAAAAAAAAAA: This video is unavailable",
    });
    try {
      const unavailRes2 = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=AAAAAAAAAAA" });
      expect(unavailRes2.status).toBe(404);
      expect(unavailRes2.body.code).toBe("VIDEO_UNAVAILABLE");
      expect(thisVideoUnavailSpy).toHaveBeenCalledTimes(1);
    } finally {
      thisVideoUnavailSpy.mockRestore();
    }

    // f) Genuine streamless / image-only media -> NO_DOWNLOADABLE_MEDIA (404)
    clearInspectionCache();
    const imageOnlySpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: [youtube] L_jWHffIx5E: Only images are available for download.",
    });
    try {
      const imgRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=L_jWHffIx5E" });
      expect(imgRes.status).toBe(404);
      expect(imgRes.body.code).toBe("NO_DOWNLOADABLE_MEDIA");
      expect(imageOnlySpy).toHaveBeenCalledTimes(1);
    } finally {
      imageOnlySpy.mockRestore();
    }

    // g) yt-dlp timeout returns EXTRACTION_TIMEOUT (504) immediately without launching a second subprocess
    clearInspectionCache();
    const { AppError } = await import("../server/utils/errors.js");
    const timeoutSpy = vi
      .spyOn(mediaTools, "runSafeBinary")
      .mockRejectedValue(new AppError("TIMEOUT", "Processing timed out.", 504));
    try {
      const timeoutRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=3JZ_D3ELwOQ" });
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.body.code).toBe("EXTRACTION_TIMEOUT");
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("22. caches repeated inspections, deduplicates concurrent in-flight requests, and streams real SSE stages", async () => {
    clearInspectionCache();
    let binaryCalls = 0;
    const spy = vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async () => {
      binaryCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          id: "cacheTest123",
          title: "Cached Stream Video",
          duration: 30,
          formats: [
            {
              format_id: "18",
              ext: "mp4",
              vcodec: "avc1.42001E",
              acodec: "mp4a.40.2",
              width: 640,
              height: 360,
              filesize: 800_000,
            },
          ],
        }),
      };
    });

    try {
      const testUrl = "https://www.youtube.com/watch?v=cacheTest12";
      // Two concurrent calls must share a single yt-dlp invocation
      const [r1, r2] = await Promise.all([
        request(app).post("/api/inspect").send({ url: testUrl }),
        request(app).post("/api/inspect").send({ url: testUrl }),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(binaryCalls).toBe(1);
      expect(r1.body.timings.workerDurationMs).toBeTypeOf("number");

      // Subsequent call hits cache without invoking yt-dlp
      const r3 = await request(app).post("/api/inspect").send({ url: testUrl });
      expect(r3.status).toBe(200);
      expect(r3.body.cached).toBe(true);
      expect(binaryCalls).toBe(1);

      // /api/inspect/stream emits real stage + complete SSE frames
      clearInspectionCache();
      const streamRes = await request(app)
        .post("/api/inspect/stream")
        .send({ url: testUrl });
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers["content-type"]).toContain("text/event-stream");
      expect(streamRes.text).toContain('"type":"stage"');
      expect(streamRes.text).toContain('"type":"complete"');
      expect(binaryCalls).toBe(2);
    } finally {
      spy.mockRestore();
      clearInspectionCache();
    }
  });

  it("23. fails fast on YouTube 429 / bot-check without fallback retry, enforces cooldown without blocking other providers, and builds real ETA history", { timeout: 15000 }, async () => {
    clearInspectionCache();
    let binaryCalls = 0;
    let lastBinaryArgs: string[] = [];

    const spy = vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (_bin, args) => {
      binaryCalls += 1;
      lastBinaryArgs = args;
      return {
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: [youtube] 6ySoSwzF-7o: Sign in to confirm you're not a bot.",
      };
    });

    try {
      // First YouTube request hits bot check: returns BOT_CHALLENGE without spawning fallback yt-dlp
      const r1 = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=6ySoSwzF-7o" });
      expect(r1.status).toBe(429);
      expect(r1.body.code).toBe("BOT_CHALLENGE");
      expect(r1.body.message).toBe(
        "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link."
      );
      expect(r1.body.officialRoute?.url).toBe("https://takeout.google.com/");
      expect(r1.body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r1.body.retryAt).toBeTruthy();
      expect(r1.headers["retry-after"]).toBeTruthy();
      expect(binaryCalls).toBe(1);
      expect(lastBinaryArgs).not.toContain("--remote-components");

      // Immediate second uncached YouTube URL must fail fast from cooldown without spawning yt-dlp
      const r2 = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=AnotherVid1" });
      expect(r2.status).toBe(429);
      expect(r2.body.code).toBe("BOT_CHALLENGE");
      expect(r2.body.stage).toBe("youtube_rate_limit_cooldown");
      expect(binaryCalls).toBe(1);

      // Unrelated providers must NOT be blocked by YouTube's cooldown
      spy.mockImplementationOnce(async () => {
        binaryCalls += 1;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            id: "flickermood",
            title: "Flickermood",
            uploader: "Forss",
            duration: 190,
            formats: [
              { format_id: "mp3_128", ext: "mp3", acodec: "mp3", abr: 128, vcodec: "none" },
            ],
          }),
        };
      });
      const scRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://soundcloud.com/forss/flickermood" });
      expect(scRes.status).toBe(200);
      expect(scRes.body.media.title).toBe("Flickermood");
      expect(binaryCalls).toBe(2);

      // Simultaneous different YouTube URLs serialize via slot queue (maxConcurrent=1) and allow abort cancellation
      clearInspectionCache();
      let releaseYtHold!: () => void;
      const ytHold = new Promise<void>((resolve) => {
        releaseYtHold = resolve;
      });
      spy
        .mockImplementationOnce(async () => {
          binaryCalls += 1;
          await ytHold;
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: "queueFirst1",
              title: "Queue First Video",
              duration: 20,
              formats: [{ format_id: "18", ext: "mp4", vcodec: "avc1", acodec: "mp4a.40.2", width: 640, height: 360 }],
            }),
          };
        });

      const { inspectMediaUrl } = await import("../server/providers/registry.js");
      const firstPromise = inspectMediaUrl("https://www.youtube.com/watch?v=queueFirst1");
      await new Promise((r) => setTimeout(r, 30));

      const secondAbort = new AbortController();
      let queuedSeen = false;
      const secondPromise = inspectMediaUrl("https://www.youtube.com/watch?v=queueSecnd2", {
        signal: secondAbort.signal,
        onStage: (stage) => {
          if (stage === "queued") queuedSeen = true;
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(queuedSeen).toBe(true);
      secondAbort.abort();
      await expect(secondPromise).rejects.toMatchObject({ code: "CANCELLED" });

      releaseYtHold();
      const firstDone = await firstPromise;
      expect(firstDone.media?.title).toBe("Queue First Video");
      expect(binaryCalls).toBe(3);

      // Cached YouTube inspection STILL succeeds even if YouTube later enters rate-limit cooldown
      spy.mockImplementationOnce(async () => {
        binaryCalls += 1;
        return {
          exitCode: 1,
          stdout: "",
          stderr: "ERROR: [youtube] triggr429xx: Sign in to confirm you're not a bot.",
        };
      });
      const triggerRate = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=triggr429xx" });
      expect(triggerRate.status).toBe(429);
      const cachedDuringCooldown = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=queueFirst1" });
      expect(cachedDuringCooldown.status).toBe(200);
      expect(cachedDuringCooldown.body.cached).toBe(true);

      // SSE stream builds history ETA after repeated successful non-cached SoundCloud inspections
      clearInspectionCache();
      spy.mockImplementation(async () => {
        binaryCalls += 1;
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            id: "histTrack",
            title: "History Track",
            duration: 120,
            formats: [{ format_id: "mp3", ext: "mp3", acodec: "mp3", abr: 128, vcodec: "none" }],
          }),
        };
      });

      const s1 = await request(app)
        .post("/api/inspect/stream")
        .send({ url: "https://soundcloud.com/artist/track-one" });
      expect(s1.status).toBe(200);
      expect(s1.text).toContain('"source":"conservative"');

      // Run a second uncached track so history has >= 2 samples
      await request(app)
        .post("/api/inspect/stream")
        .send({ url: "https://soundcloud.com/artist/track-two" });

      const s3 = await request(app)
        .post("/api/inspect/stream")
        .send({ url: "https://soundcloud.com/artist/track-three" });
      expect(s3.status).toBe(200);
      expect(s3.text).toContain('"source":"history"');
    } finally {
      spy.mockRestore();
      clearInspectionCache();
    }
  });

  it("24. surfaces BOT_CHALLENGE cleanly, enables Vimeo public embed fallback, preserves Facebook HD/SD, and rejects HTML and non-media magic bytes", async () => {
    clearInspectionCache();
    const { validateDownloadedMediaFile } = await import("../server/utils/streamDownload.js");

    // 1. BOT_CHALLENGE surfaces 429 BOT_CHALLENGE cleanly in a single subprocess call
    //    and strips cookie-related CLI suggestions from user-visible diagnostics
    const botSpy = vi
      .spyOn(mediaTools, "runSafeBinary")
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr:
          "ERROR: [youtube] zzzzzzzzzz1: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp for how to manually pass cookies",
      });
    try {
      const res = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=zzzzzzzzzz1" });
      expect(res.status).toBe(429);
      expect(res.body.code).toBe("BOT_CHALLENGE");
      expect(res.body.diagnosticDetail).toContain("Sign in to confirm you're not a bot");
      expect(res.body.diagnosticDetail).not.toContain("--cookies");
      expect(res.body.diagnosticDetail).not.toContain("manually pass cookies");
      expect(botSpy).toHaveBeenCalledTimes(1);
    } finally {
      botSpy.mockRestore();
      clearInspectionCache();
    }

    // 2. Vimeo web AUTH_REQUIRED automatically tries public embed player.vimeo.com/video/<id>
    const vimeoSpy = vi
      .spyOn(mediaTools, "runSafeBinary")
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: [vimeo] 76979871: The web client only works when logged-in.",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          id: "76979871",
          title: "The New Vimeo Player",
          duration: 62,
          formats: [
            {
              format_id: "hls-720",
              ext: "mp4",
              vcodec: "avc1.4D401F",
              acodec: "mp4a.40.2",
              width: 1280,
              height: 720,
              protocol: "https",
            },
          ],
        }),
      });
    try {
      const vRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://vimeo.com/76979871" });
      expect(vRes.status).toBe(200);
      expect(vRes.body.capabilityStatus.downloadPermitted).toBe(true);
      expect(vRes.body.media.normalizedUrl).toBe("https://player.vimeo.com/video/76979871");
      expect(vRes.body.media.videoFormats).toHaveLength(1);
    } finally {
      vimeoSpy.mockRestore();
      clearInspectionCache();
    }

    // 3. Facebook progressive HD & SD without height/codec fields remain separate formats + audio extraction enabled
    const fbMeta = buildYtDlpMetadata({
      info: {
        id: "10153231379946729",
        title: "Facebook Public Video",
        duration: 45,
        formats: [
          { format_id: "sd", ext: "mp4", protocol: "https" },
          { format_id: "hd", ext: "mp4", protocol: "https" },
        ],
      },
      providerId: "facebook",
      providerName: "Facebook",
      sourceUrl: "https://www.facebook.com/watch/?v=10153231379946729",
      normalizedUrl: "https://www.facebook.com/watch/?v=10153231379946729",
      allowVideo: true,
      allowAudio: true,
    });
    expect(fbMeta.videoFormats).toHaveLength(2);
    expect(fbMeta.videoFormats.map((v) => v.label)).toEqual(["HD Quality", "SD Quality"]);
    expect(fbMeta.audioFormats.length).toBeGreaterThan(0);

    // 4. Downloaded file integrity guard rejects HTML error payloads AND disguised non-media magic bytes
    await fsp.mkdir(config.tempDir, { recursive: true });
    const badHtmlPath = path.join(config.tempDir, "fake-video-page.mp4");
    await fsp.writeFile(badHtmlPath, "<!DOCTYPE html><html><body>403 Forbidden</body></html>", "utf8");
    await expect(validateDownloadedMediaFile(badHtmlPath)).rejects.toMatchObject({
      code: "MEDIA_UNAVAILABLE",
    });
    expect(fs.existsSync(badHtmlPath)).toBe(false);

    const badPngPath = path.join(config.tempDir, "disguised-image.mp4");
    await fsp.writeFile(
      badPngPath,
      Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      ])
    );
    await expect(validateDownloadedMediaFile(badPngPath)).rejects.toMatchObject({
      code: "MEDIA_UNAVAILABLE",
    });
    expect(fs.existsSync(badPngPath)).toBe(false);

    const validMp4Path = path.join(config.tempDir, "valid-header.mp4");
    await fsp.writeFile(
      validMp4Path,
      Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
        0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
        0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
      ])
    );
    await expect(validateDownloadedMediaFile(validMp4Path)).resolves.toBe(24);
    await fsp.rm(validMp4Path, { force: true });
  });

  it("25. distinguishes underlying timeout, 429, bot-challenge, and network errors from generic player-response failures", async () => {
    const cases: Array<{
      id: string;
      stderr: string;
      expectedStatus: number;
      expectedCode: string;
      expectDiagnosticSubstring: string;
    }> = [
      {
        id: "EH00Ert_Xq1",
        stderr: [
          "WARNING: [youtube] EH00Ert_Xq1: Failed to download API page: The read operation timed out",
          "ERROR: [youtube] EH00Ert_Xq1: Failed to extract any player response.",
        ].join("\n"),
        expectedStatus: 504,
        expectedCode: "EXTRACTION_TIMEOUT",
        expectDiagnosticSubstring: "timed out",
      },
      {
        id: "EH00Ert_Xq2",
        stderr: [
          "WARNING: [youtube] EH00Ert_Xq2: Failed to download API page: HTTP Error 429: Too Many Requests",
          "ERROR: [youtube] EH00Ert_Xq2: Failed to extract any player response.",
        ].join("\n"),
        expectedStatus: 429,
        expectedCode: "RATE_LIMITED",
        expectDiagnosticSubstring: "HTTP Error 429",
      },
      {
        id: "EH00Ert_Xq3",
        stderr: [
          "WARNING: [youtube] EH00Ert_Xq3: Sign in to confirm you're not a bot",
          "ERROR: [youtube] EH00Ert_Xq3: Failed to extract any player response.",
        ].join("\n"),
        expectedStatus: 429,
        expectedCode: "BOT_CHALLENGE",
        expectDiagnosticSubstring: "not a bot",
      },
      {
        id: "EH00Ert_Xq4",
        stderr: [
          "WARNING: [youtube] EH00Ert_Xq4: Unable to download API page: ECONNRESET",
          "ERROR: [youtube] EH00Ert_Xq4: Failed to extract any player response.",
        ].join("\n"),
        expectedStatus: 502,
        expectedCode: "NETWORK_ERROR",
        expectDiagnosticSubstring: "ECONNRESET",
      },
      {
        id: "EH00Ert_Xq0",
        stderr: "ERROR: [youtube] EH00Ert_Xq0: Failed to extract any player response.",
        expectedStatus: 502,
        expectedCode: "EXTRACTION_FAILED",
        expectDiagnosticSubstring: "Failed to extract any player response",
      },
    ];

    for (const tc of cases) {
      clearInspectionCache();
      const spy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: tc.stderr,
      });
      try {
        const res = await request(app)
          .post("/api/inspect")
          .set("X-Forwarded-For", "198.51.100.25")
          .send({ url: `https://www.youtube.com/watch?v=${tc.id}` });
        expect(res.status).toBe(tc.expectedStatus);
        expect(res.body.code).toBe(tc.expectedCode);
        expect(res.body.diagnosticDetail).toContain(tc.expectDiagnosticSubstring);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
        clearInspectionCache();
      }
    }
  });
});
