import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/index.js";
import { classifyInstagramUrl, extractInstagramShortcode } from "../server/providers/instagram.js";
import { instagramAuth } from "../server/services/instagramAuth.js";
import * as mediaTools from "../server/utils/mediaTools.js";
import { runSafeBinary } from "../server/utils/mediaTools.js";
import { InstagramResolutionPanel } from "../src/features/home/InstagramResolutionPanel.js";

const app = createApp();

describe("Instagram URL classification", () => {
  it("distinguishes posts/reels, stories, profiles, and CDN URLs", () => {
    expect(classifyInstagramUrl(new URL("https://www.instagram.com/reel/Cabc12345/"))).toEqual({
      kind: "post_or_reel",
      shortcode: "Cabc12345",
    });
    expect(classifyInstagramUrl(new URL("https://www.instagram.com/user/p/Dxyz98765/"))).toEqual({
      kind: "post_or_reel",
      shortcode: "Dxyz98765",
    });
    expect(classifyInstagramUrl(new URL("https://www.instagram.com/stories/user/12345/"))).toEqual({
      kind: "story_or_highlight",
    });
    expect(classifyInstagramUrl(new URL("https://www.instagram.com/creator_name/"))).toEqual({
      kind: "profile_or_other",
    });
    expect(
      classifyInstagramUrl(new URL("https://scontent-iad3-1.cdninstagram.com/v/t50.2886-16/video.mp4"))
    ).toEqual({ kind: "cdn_url" });
    expect(extractInstagramShortcode("https://www.instagram.com/tv/B1234567/")).toBe("B1234567");
  });

  it("rejects story and profile URLs with unsupported_content state", async () => {
    const storyRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/stories/sampleuser/34567890/" });
    expect(storyRes.status).toBe(400);
    expect(storyRes.body.code).toBe("INSTAGRAM_UNSUPPORTED_TYPE");
    expect(storyRes.body.instagramState).toBe("unsupported_content");

    const profileRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/sampleuser/" });
    expect(profileRes.status).toBe(400);
    expect(profileRes.body.code).toBe("INSTAGRAM_UNSUPPORTED_TYPE");
    expect(profileRes.body.instagramState).toBe("unsupported_content");
  });
});

describe("Instagram OAuth, token lifecycle, and Graph API resolution", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await instagramAuth.disconnect();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await instagramAuth.disconnect();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("reports auth status with missingConfig diagnostics and disconnects cleanly", async () => {
    const statusRes = await request(app).get("/api/auth/instagram/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.auth.connected).toBe(false);
    expect(Array.isArray(statusRes.body.auth.missingConfig)).toBe(true);
    expect(statusRes.body.auth.requiredScopes).toContain("instagram_business_basic");

    const startRes = await request(app).get("/api/auth/instagram/start");
    expect(startRes.status).toBe(400);
    expect(startRes.body.message).toContain("INSTAGRAM_APP_ID");
  });

  it("extracts canonical URL from login ?next= redirects on instagr.am links", async () => {
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'401 Unauthorized'" }]]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "ERROR: Login required" };
    });

    globalThis.fetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://www.instagram.com/accounts/login/?next=%2Fp%2FCNEXT12345%2F",
        },
      });
    }) as unknown as typeof fetch;

    const res = await request(app)
      .post("/api/inspect")
      .send({ url: "https://instagr.am/p/CNEXT12345/" });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCESS_RESTRICTED");
    expect(res.body.instagramState).toBe("public_access_restricted");
    expect(res.body.resolution.platform).toBe("instagram");
    expect(res.body.resolution.canonicalUrl).toBe("https://www.instagram.com/p/CNEXT12345/");
    expect(res.body.capabilityStatus.urlRecognized).toBe(true);
    expect(res.body.capabilityStatus.urlResolved).toBe(true);
    expect(res.body.capabilityStatus.authenticationRequired).toBe(false);
    expect(res.body.capabilityStatus.accessRestricted).toBe(true);
    expect(res.body.capabilityStatus.downloadPermitted).toBe(false);
    expect(res.body.capabilityStatus.attemptedMethods.length).toBeGreaterThanOrEqual(3);
  });

  it("preserves resolution and separated capabilityStatus when share link hits login gate", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://www.instagram.com/accounts/login/" },
      });
    }) as unknown as typeof fetch;

    const res = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/share/reel/BA123456" });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe("AUTHENTICATION_REQUIRED");
    expect(res.body.resolution.platform).toBe("instagram");
    expect(res.body.resolution.urlCategory).toBe("share");
    expect(res.body.capabilityStatus.urlRecognized).toBe(true);
    expect(res.body.capabilityStatus.urlResolved).toBe(false);
    expect(res.body.capabilityStatus.authenticationRequired).toBe(true);
    expect(res.body.capabilityStatus.downloadPermitted).toBe(false);
  });

  it("connects via verified Professional token, resolves owned reel, and differentiates restricted/unowned/expired", async () => {
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "ffprobe") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            format: { duration: "15.2", size: "1048576" },
            streams: [
              { codec_type: "video", codec_name: "h264", width: 1080, height: 1920, avg_frame_rate: "30/1" },
              { codec_type: "audio", codec_name: "aac", bit_rate: "128000" },
            ],
          }),
        };
      }
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'401 Unauthorized'" }]]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "ERROR: Login required" };
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.startsWith("https://graph.instagram.com/v22.0/me?")) {
        return new Response(
          JSON.stringify({
            user_id: "90010177253934",
            username: "studio_demo",
            account_type: "BUSINESS",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr.startsWith("https://graph.instagram.com/v22.0/me/media")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "17890001",
                caption: "Studio test reel\nSecond line",
                media_type: "VIDEO",
                media_url: "https://93.184.216.34/authorized-reel.mp4",
                permalink: "https://www.instagram.com/reel/COWNED123/",
                thumbnail_url: "https://93.184.216.34/thumb.jpg",
                timestamp: "2026-12-20T10:00:00+0000",
              },
              {
                id: "17890002",
                caption: "Licensed audio reel",
                media_type: "VIDEO",
                permalink: "https://www.instagram.com/reel/CRESTRICT1/",
                timestamp: "2026-12-20T11:00:00+0000",
              },
              {
                id: "17890003",
                caption: "Photo post",
                media_type: "IMAGE",
                media_url: "https://93.184.216.34/photo.jpg",
                permalink: "https://www.instagram.com/p/CPHOTO123/",
                timestamp: "2026-12-20T12:00:00+0000",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr === "https://93.184.216.34/authorized-reel.mp4") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "1048576" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // 1. Connect with token
    const connectRes = await request(app)
      .post("/api/auth/instagram/token")
      .send({ accessToken: "IGAA_VALID_TEST_TOKEN_1234567890" });
    expect(connectRes.status).toBe(200);
    expect(connectRes.body.auth.connected).toBe(true);
    expect(connectRes.body.auth.account.username).toBe("studio_demo");

    // 2. Fetch connected account media list
    const mediaListRes = await request(app).get("/api/instagram/media");
    expect(mediaListRes.status).toBe(200);
    expect(mediaListRes.body.items).toHaveLength(3);

    // 3. Inspect owned authorized reel
    const ownedRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/COWNED123/" });
    expect(ownedRes.status).toBe(200);
    expect(ownedRes.body.media.title).toBe("Studio test reel");
    expect(ownedRes.body.media.creator).toBe("@studio_demo");
    expect(ownedRes.body.media.videoFormats[0].filesizeBytes).toBe(1048576);
    expect(ownedRes.body.capabilityStatus.urlRecognized).toBe(true);
    expect(ownedRes.body.capabilityStatus.urlResolved).toBe(true);
    expect(ownedRes.body.capabilityStatus.metadataAvailable).toBe(true);
    expect(ownedRes.body.capabilityStatus.formatsAvailable).toBe(true);
    expect(ownedRes.body.capabilityStatus.downloadPermitted).toBe(true);

    // 4. Inspect owned reel whose media_url was omitted by Meta -> returns preview metadata + ACCESS_RESTRICTED
    const restrictedRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/CRESTRICT1/" });
    expect(restrictedRes.status).toBe(200);
    expect(restrictedRes.body.instagramState).toBe("media_restricted");
    expect(restrictedRes.body.media.title).toBe("Licensed audio reel");
    expect(restrictedRes.body.media.videoFormats).toHaveLength(0);
    expect(restrictedRes.body.capabilityStatus.metadataAvailable).toBe(true);
    expect(restrictedRes.body.capabilityStatus.formatsAvailable).toBe(false);
    expect(restrictedRes.body.capabilityStatus.downloadPermitted).toBe(false);
    expect(restrictedRes.body.capabilityStatus.accessRestricted).toBe(true);
    expect(restrictedRes.body.capabilityStatus.stages).toEqual([
      "URL_RECOGNIZED",
      "URL_RESOLVED",
      "METADATA_RETRIEVED",
      "ACCESS_RESTRICTED",
    ]);

    // 5. Inspect owned image-only post -> returns photo preview metadata + UNSUPPORTED
    const imageRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/p/CPHOTO123/" });
    expect(imageRes.status).toBe(200);
    expect(imageRes.body.instagramState).toBe("unsupported_content");
    expect(imageRes.body.media.title).toBe("Photo post");
    expect(imageRes.body.media.thumbnailUrl).toBe("https://93.184.216.34/photo.jpg");
    expect(imageRes.body.capabilityStatus.metadataAvailable).toBe(true);
    expect(imageRes.body.capabilityStatus.unsupportedByProvider).toBe(true);
    expect(imageRes.body.capabilityStatus.stages).toEqual([
      "URL_RECOGNIZED",
      "URL_RESOLVED",
      "METADATA_RETRIEVED",
      "UNSUPPORTED",
    ]);

    // Reject download attempt on metadata-only preview
    const blockedDownloadRes = await request(app).post("/api/downloads").send({
      mediaId: imageRes.body.media.id,
      sourceUrl: "https://www.instagram.com/p/CPHOTO123/",
      mediaKind: "video",
      formatId: "fake",
    });
    expect(blockedDownloadRes.status).toBe(403);
    expect(blockedDownloadRes.body.code).toBe("NO_AVAILABLE_FORMATS");

    // 6. Inspect third-party / unowned post
    const unownedRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/COTHERUSER9/" });
    expect(unownedRes.status).toBe(403);
    expect(unownedRes.body.code).toBe("INSTAGRAM_NOT_OWNED");
    expect(unownedRes.body.instagramState).toBe("not_owned_public");
    expect(unownedRes.body.capabilityStatus.urlRecognized).toBe(true);
    expect(unownedRes.body.capabilityStatus.urlResolved).toBe(true);
    expect(unownedRes.body.capabilityStatus.accessRestricted).toBe(true);
    expect(unownedRes.body.capabilityStatus.authenticationRequired).toBe(false);
    expect(unownedRes.body.capabilityStatus.downloadPermitted).toBe(false);

    // 7. Expired token detection
    await instagramAuth.markExpired();
    const expiredRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/COWNED999/" });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.code).toBe("INSTAGRAM_TOKEN_EXPIRED");
    expect(expiredRes.body.instagramState).toBe("auth_expired");

    // 8. Disconnect clears account
    const discRes = await request(app).post("/api/auth/instagram/disconnect");
    expect(discRes.status).toBe(200);
    expect(discRes.body.auth.connected).toBe(false);
    expect(discRes.body.auth.account).toBeNull();
  });

  it("retrieves public preview metadata via Meta instagram_oembed when Meta app token is configured", async () => {
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'401 Unauthorized'" }]]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "ERROR: Login required" };
    });
    const { config } = await import("../server/config/env.js");
    const prevToken = config.metaAppAccessToken;
    config.metaAppAccessToken = "META_APP_ID|META_APP_SECRET";

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("https://graph.facebook.com/v22.0/instagram_oembed")) {
        return new Response(
          JSON.stringify({
            title: "Public demo clip caption",
            author_name: "public_creator",
            thumbnail_url: "https://93.184.216.34/oembed-thumb.jpg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    try {
      const res = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.instagram.com/reel/DhSYiydu1_R/?dmpr=MWx1aGJta3RyNmh0Mg%3D%3D" });

      expect(res.status).toBe(200);
      expect(res.body.media.title).toBe("Public demo clip caption");
      expect(res.body.media.creator).toBe("@public_creator");
      expect(res.body.media.thumbnailUrl).toBe("https://93.184.216.34/oembed-thumb.jpg");
      expect(res.body.media.videoFormats).toHaveLength(0);
      expect(res.body.capabilityStatus.metadataAvailable).toBe(true);
      expect(res.body.capabilityStatus.accessRestricted).toBe(true);
      expect(res.body.capabilityStatus.authenticationRequired).toBe(false);
      expect(res.body.capabilityStatus.downloadPermitted).toBe(false);
      expect(res.body.capabilityStatus.stages).toEqual([
        "URL_RECOGNIZED",
        "URL_RESOLVED",
        "METADATA_RETRIEVED",
        "ACCESS_RESTRICTED",
      ]);
    } finally {
      config.metaAppAccessToken = prevToken;
    }
  });
});

describe("Official Instagram Data Export import and matching", () => {
  it("validates, imports, matches an Instagram reel URL to the exported MP4, downloads it, and rejects spoofed files", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "relay-ig-import-"));
    const sampleMp4 = path.join(tmpDir, "DhSYiydu1_R.mp4");
    const spoofedMp4 = path.join(tmpDir, "fake-video.mp4");

    try {
      const gen = await runSafeBinary(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=320x240:d=1",
          "-f",
          "lavfi",
          "-i",
          "anullsrc=r=44100:cl=mono",
          "-t",
          "1",
          "-c:v",
          "libx264",
          "-c:a",
          "aac",
          sampleMp4,
        ],
        { timeoutMs: 15000 }
      );
      expect(gen.exitCode).toBe(0);

      const uploadRes = await request(app)
        .post("/api/library/import")
        .field("sourceLabel", "Instagram Export")
        .field("sourceUrl", "https://www.instagram.com/reel/DhSYiydu1_R/")
        .attach("files", sampleMp4);

      expect(uploadRes.status).toBe(201);
      expect(uploadRes.body.ok).toBe(true);
      expect(uploadRes.body.jobs).toHaveLength(1);
      const importedJob = uploadRes.body.jobs[0];
      expect(importedJob.providerId).toBe("instagram");
      expect(importedJob.mediaKind).toBe("video");
      expect(importedJob.durationSeconds).toBe(1);
      expect(importedJob.fileAvailable).toBe(true);

      // Inspecting the Instagram Reel URL WITHOUT Meta auth now resolves from the imported Data Export!
      const inspectExportRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.instagram.com/reel/DhSYiydu1_R/?dmpr=MWx1aGJta3RyNmh0Mg%3D%3D" });
      expect(inspectExportRes.status).toBe(200);
      expect(inspectExportRes.body.capabilityStatus.downloadPermitted).toBe(true);
      expect(inspectExportRes.body.capabilityStatus.stages).toEqual([
        "URL_RECOGNIZED",
        "URL_RESOLVED",
        "METADATA_RETRIEVED",
        "DOWNLOAD_PERMITTED",
      ]);
      expect(inspectExportRes.body.media.videoFormats.length).toBeGreaterThan(0);
      expect(inspectExportRes.body.media.audioFormats.length).toBeGreaterThan(0);

      // Start an actual download job backed by the matched exported reel and verify completion
      const videoFormatId = inspectExportRes.body.media.videoFormats[0].id;
      const startDlRes = await request(app).post("/api/downloads").send({
        mediaId: inspectExportRes.body.media.id,
        sourceUrl: "https://www.instagram.com/reel/DhSYiydu1_R/?dmpr=MWx1aGJta3RyNmh0Mg%3D%3D",
        mediaKind: "video",
        formatId: videoFormatId,
        filenameConvention: "title_quality",
      });
      expect(startDlRes.status).toBe(202);
      const dlJobId = startDlRes.body.job.id as string;
      let dlStatus = startDlRes.body.job.status as string;
      for (let i = 0; i < 20 && dlStatus !== "download_ready" && dlStatus !== "completed"; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const listRes = await request(app).get("/api/downloads");
        const found = listRes.body.jobs.find((j: { id: string }) => j.id === dlJobId);
        if (found) dlStatus = found.status;
      }
      expect(dlStatus === "download_ready" || dlStatus === "completed").toBe(true);
      await request(app).delete(`/api/downloads/${dlJobId}`);

      // Stream back the imported file
      const streamRes = await request(app).get(`/api/downloads/${importedJob.id}/file`);
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers["content-type"]).toContain("video/mp4");

      // Clean up test entry
      await request(app).delete(`/api/downloads/${importedJob.id}`);

      // Spoofed file rejection
      await fsp.writeFile(spoofedMp4, "not actually a video", "utf8");
      const badRes = await request(app)
        .post("/api/library/import")
        .attach("files", spoofedMp4);
      expect(badRes.status).toBe(400);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("matches shortcode-named exports without sourceUrl, follows /share/ redirects, and validates video + MP3 audio output via ffprobe", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "relay-ig-export-e2e-"));
    const sampleMp4 = path.join(tmpDir, "DhSYiydu1_R.mp4");
    const outVideo = path.join(tmpDir, "downloaded-reel.mp4");
    const originalFetch = globalThis.fetch;
    const createdJobIds: string[] = [];

    try {
      const gen = await runSafeBinary(
        "ffmpeg",
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=navy:s=320x240:d=1",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=1",
          "-t",
          "1",
          "-c:v",
          "libx264",
          "-c:a",
          "aac",
          sampleMp4,
        ],
        { timeoutMs: 15000 }
      );
      expect(gen.exitCode).toBe(0);

      // Import without providing sourceUrl: relies on shortcode token extraction from filename/title
      const uploadRes = await request(app)
        .post("/api/library/import")
        .field("sourceLabel", "Instagram Export")
        .attach("files", sampleMp4);
      expect(uploadRes.status).toBe(201);
      const importedJob = uploadRes.body.jobs[0];
      createdJobIds.push(importedJob.id);

      // Inspect canonical /reels/ variant and redirected /share/reel/ link
      const reelsRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.instagram.com/reels/DhSYiydu1_R/" });
      expect(reelsRes.status).toBe(200);
      expect(reelsRes.body.capabilityStatus.downloadPermitted).toBe(true);

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/share/")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://www.instagram.com/reel/DhSYiydu1_R/" },
          });
        }
        return new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }) as unknown as typeof fetch;

      const shareRes = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.instagram.com/share/reel/TOKEN98765" });
      expect(shareRes.status).toBe(200);
      expect(shareRes.body.resolution.canonicalUrl).toBe("https://www.instagram.com/reel/DhSYiydu1_R/");
      expect(shareRes.body.capabilityStatus.downloadPermitted).toBe(true);

      // Execute both video copy download and audio extraction download
      const videoFormatId = shareRes.body.media.videoFormats[0].id as string;
      const audioOptions = shareRes.body.media.audioFormats as Array<{
        id: string;
        container: string;
      }>;
      const selectedAudio = audioOptions.find((f) => f.container === "mp3") ?? audioOptions[0];
      expect(selectedAudio).toBeTruthy();

      const startAndWait = async (mediaKind: "video" | "audio", formatId: string) => {
        const startRes = await request(app).post("/api/downloads").send({
          mediaId: shareRes.body.media.id,
          sourceUrl: shareRes.body.resolution.canonicalUrl,
          mediaKind,
          formatId,
          filenameConvention: "title_quality",
        });
        expect(startRes.status).toBe(202);
        const jobId = startRes.body.job.id as string;
        createdJobIds.push(jobId);
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 75));
          const listRes = await request(app).get("/api/downloads");
          const found = listRes.body.jobs.find((j: { id: string }) => j.id === jobId);
          if (found && (found.status === "download_ready" || found.status === "completed")) {
            return jobId;
          }
          if (found && found.status === "failed") {
            throw new Error(`Export download job failed: ${found.errorMessage}`);
          }
        }
        throw new Error("Timed out waiting for export job completion");
      };

      const videoJobId = await startAndWait("video", videoFormatId);
      const audioJobId = await startAndWait("audio", selectedAudio.id);

      // Fetch binary payloads through Express download endpoint & validate with ffprobe
      const videoFileRes = await request(app)
        .get(`/api/downloads/${videoJobId}/file`)
        .responseType("blob");
      expect(videoFileRes.status).toBe(200);
      expect(videoFileRes.headers["content-type"]).toContain("video/mp4");
      await fsp.writeFile(outVideo, videoFileRes.body);

      const audioFileRes = await request(app)
        .get(`/api/downloads/${audioJobId}/file`)
        .responseType("blob");
      expect(audioFileRes.status).toBe(200);
      const expectedMime = selectedAudio.container === "mp3" ? "audio/mpeg" : "audio/mp4";
      expect(audioFileRes.headers["content-type"]).toContain(expectedMime);
      const extractedAudioPath = path.join(tmpDir, `extracted-audio.${selectedAudio.container}`);
      await fsp.writeFile(extractedAudioPath, audioFileRes.body);

      const probeVideo = await runSafeBinary(
        "ffprobe",
        ["-v", "quiet", "-print_format", "json", "-show_streams", outVideo],
        { timeoutMs: 10000 }
      );
      expect(probeVideo.exitCode).toBe(0);
      const vStreams = JSON.parse(probeVideo.stdout).streams as Array<{ codec_type: string }>;
      expect(vStreams.some((s) => s.codec_type === "video")).toBe(true);
      expect(vStreams.some((s) => s.codec_type === "audio")).toBe(true);

      const probeAudio = await runSafeBinary(
        "ffprobe",
        ["-v", "quiet", "-print_format", "json", "-show_streams", extractedAudioPath],
        { timeoutMs: 10000 }
      );
      expect(probeAudio.exitCode).toBe(0);
      const aStreams = JSON.parse(probeAudio.stdout).streams as Array<{
        codec_type: string;
        codec_name: string;
      }>;
      const expectedCodec = selectedAudio.container === "mp3" ? "mp3" : "aac";
      expect(aStreams.some((s) => s.codec_type === "audio" && s.codec_name === expectedCodec)).toBe(true);
    } finally {
      for (const jobId of createdJobIds) {
        await request(app).delete(`/api/downloads/${jobId}`);
      }
      globalThis.fetch = originalFetch;
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Instagram OAuth 2.0 callback & public ACCESS_RESTRICTED consistency", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await instagramAuth.disconnect();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await instagramAuth.disconnect();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("completes mocked OAuth start -> callback -> 60-day token exchange -> refresh without leaking tokens, and rejects invalid/reused state", async () => {
    const { config } = await import("../server/config/env.js");
    const prevId = config.instagramAppId;
    const prevSecret = config.instagramAppSecret;
    const prevUri = config.instagramRedirectUri;

    config.instagramAppId = "MOCK_IG_APP_ID";
    config.instagramAppSecret = "MOCK_IG_APP_SECRET";
    config.instagramRedirectUri = "http://localhost:5173/api/auth/instagram/callback";

    try {
      const startRes = await request(app).get("/api/auth/instagram/start");
      expect(startRes.status).toBe(200);
      const authorizeUrl = new URL(startRes.body.authorizeUrl as string);
      expect(authorizeUrl.origin).toBe("https://www.instagram.com");
      expect(authorizeUrl.pathname).toBe("/oauth/authorize");
      expect(authorizeUrl.searchParams.get("client_id")).toBe("MOCK_IG_APP_ID");
      expect(authorizeUrl.searchParams.get("scope")).toBe("instagram_business_basic");
      const validState = authorizeUrl.searchParams.get("state");
      expect(validState).toBeTruthy();

      // Invalid CSRF state must be rejected cleanly
      const badStateRes = await request(app).get(
        "/api/auth/instagram/callback?code=AUTH_CODE_1&state=forged_state"
      );
      expect(badStateRes.status).toBe(302);
      expect(badStateRes.headers.location).toContain("/settings?instagram_error=");

      // Mock short-lived token exchange, 60-day long-lived exchange, /me verification, and refresh
      const SHORT_TOKEN = "MOCK_SHORT_SECRET_SHOULD_NOT_LEAK";
      const LONG_TOKEN = "MOCK_LONG_SECRET_SHOULD_NOT_LEAK";
      const REFRESHED_TOKEN = "MOCK_REFRESHED_SECRET_SHOULD_NOT_LEAK";

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const urlStr = String(input);
        if (urlStr === "https://api.instagram.com/oauth/access_token") {
          return new Response(JSON.stringify({ access_token: SHORT_TOKEN, user_id: "555" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (urlStr.startsWith("https://graph.instagram.com/access_token")) {
          return new Response(
            JSON.stringify({ access_token: LONG_TOKEN, expires_in: 5184000 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (urlStr.startsWith("https://graph.instagram.com/v22.0/me")) {
          return new Response(
            JSON.stringify({ user_id: "555", username: "oauth_creator", account_type: "CREATOR" }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (urlStr.startsWith("https://graph.instagram.com/refresh_access_token")) {
          return new Response(
            JSON.stringify({ access_token: REFRESHED_TOKEN, expires_in: 5184000 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as unknown as typeof fetch;

      const cbRes = await request(app).get(
        `/api/auth/instagram/callback?code=AUTH_CODE_VALID&state=${encodeURIComponent(validState!)}`
      );
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.location).toBe("/settings?instagram=connected");

      // Replay of the same OAuth state must fail
      const replayRes = await request(app).get(
        `/api/auth/instagram/callback?code=AUTH_CODE_VALID&state=${encodeURIComponent(validState!)}`
      );
      expect(replayRes.status).toBe(302);
      expect(replayRes.headers.location).toContain("/settings?instagram_error=");

      // Verify auth status contains no secret tokens
      const statusRes = await request(app).get("/api/auth/instagram/status");
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.auth.connected).toBe(true);
      expect(statusRes.body.auth.account.username).toBe("oauth_creator");
      expect(JSON.stringify(statusRes.body)).not.toContain(SHORT_TOKEN);
      expect(JSON.stringify(statusRes.body)).not.toContain(LONG_TOKEN);

      // Refresh token without exposing new secret
      const refreshRes = await request(app).post("/api/auth/instagram/refresh");
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.body.auth.connected).toBe(true);
      expect(JSON.stringify(refreshRes.body)).not.toContain(REFRESHED_TOKEN);
    } finally {
      config.instagramAppId = prevId;
      config.instagramAppSecret = prevSecret;
      config.instagramRedirectUri = prevUri;
    }
  });

  it("handles OAuth token endpoint network failure gracefully via error redirect", async () => {
    const { config } = await import("../server/config/env.js");
    const prevId = config.instagramAppId;
    const prevSecret = config.instagramAppSecret;
    const prevUri = config.instagramRedirectUri;

    config.instagramAppId = "MOCK_IG_APP_ID";
    config.instagramAppSecret = "MOCK_IG_APP_SECRET";
    config.instagramRedirectUri = "http://localhost:5173/api/auth/instagram/callback";

    try {
      const startRes = await request(app).get("/api/auth/instagram/start");
      const validState = new URL(startRes.body.authorizeUrl as string).searchParams.get("state")!;
      globalThis.fetch = vi.fn(async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch;

      const cbRes = await request(app).get(
        `/api/auth/instagram/callback?code=AUTH_CODE_NET_ERR&state=${encodeURIComponent(validState)}`
      );
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.location).toContain("/settings?instagram_error=");
      expect(cbRes.headers.location).not.toContain("fetch%20failed");
    } finally {
      config.instagramAppId = prevId;
      config.instagramAppSecret = prevSecret;
      config.instagramRedirectUri = prevUri;
    }
  });

  it("consistently returns 403 ACCESS_RESTRICTED (never 500/502) across public Reel URL variants and failed oEmbed lookups", async () => {
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'401 Unauthorized'" }]]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "ERROR: Login required" };
    });

    const { config } = await import("../server/config/env.js");
    const prevToken = config.metaAppAccessToken;
    config.metaAppAccessToken = "META_APP_ID|META_APP_SECRET";

    // Even when Meta oEmbed fails with HTTP 500 and instagr.am redirect fails/times out,
    // public Reel URLs must consistently return 403 ACCESS_RESTRICTED.
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.startsWith("https://graph.facebook.com/")) {
        return new Response("Meta transient error", { status: 500 });
      }
      throw new Error("Network unreachable");
    }) as unknown as typeof fetch;

    const urls = [
      "https://www.instagram.com/reel/DhSYiydu1_R/?dmpr=MWx1aGJta3RyNmh0Mg%3D%3D",
      "https://www.instagram.com/reels/DhSYiydu1_R/",
      "https://m.instagram.com/reel/DhSYiydu1_R/",
      "https://www.instagram.com/tv/DhSYiydu1_R/",
      "https://instagr.am/reel/DhSYiydu1_R/",
    ];

    try {
      for (const url of urls) {
        const res = await request(app).post("/api/inspect").send({ url });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe("ACCESS_RESTRICTED");
        expect(res.body.instagramState).toBe("public_access_restricted");
        if (!url.includes("/tv/")) {
          expect(res.body.message).toBe(
            "This Instagram Reel isn't available for downloading through supported access methods."
          );
        }
        expect(res.body.capabilityStatus.urlRecognized).toBe(true);
        expect(res.body.capabilityStatus.accessRestricted).toBe(true);
        expect(res.body.capabilityStatus.downloadPermitted).toBe(false);
      }
    } finally {
      config.metaAppAccessToken = prevToken;
    }
  });

  it("renders clean restricted UI without credential clutter until Developer details is expanded", async () => {
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'401 Unauthorized'" }]]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "ERROR: Login required" };
    });

    const res = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/DhSYiydu1_R/?dmpr=MWx1aGJta3RyNmh0Mg%3D%3D" });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCESS_RESTRICTED");

    const html = renderToStaticMarkup(
      createElement(InstagramResolutionPanel, {
        state: res.body.instagramState,
        errorCode: res.body.code,
        message: res.body.message,
        authStatus: res.body.instagramAuth,
        resolution: res.body.resolution,
        capabilityStatus: res.body.capabilityStatus,
        officialRoute: res.body.officialRoute,
        onOpenConnect: () => {},
        onOpenBrowseMedia: () => {},
        onOpenImport: () => {},
        onRetryInspect: () => {},
      })
    );

    const decoded = html.replace(/&#x27;/g, "'");
    expect(decoded).toContain(
      "This Instagram Reel isn't available for downloading through supported access methods."
    );
    expect(decoded).toContain(
      "Connecting a Professional account only provides access to eligible media owned by that connected account."
    );
    expect(decoded).toContain("Import Own Media (Instagram Data Export)");
    expect(decoded).toContain("Canonical URL: https://www.instagram.com/reel/DhSYiydu1_R/");
    expect(decoded).toContain("Developer details");
    expect(decoded).not.toContain("INSTAGRAM_APP_ID");
    expect(decoded).not.toContain("INSTAGRAM_APP_SECRET");
    expect(decoded).not.toContain("META_APP_ACCESS_TOKEN");
    expect(decoded).not.toContain("instagram_business_basic");
    expect(decoded).not.toContain("Retrieval methods checked");
  });

  it("extracts public Instagram Reels via yt-dlp without cookies and supports gallery-dl video & image/carousel fallbacks", async () => {
    // 1. Successful yt-dlp extraction
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementationOnce(async (binary) => {
      expect(binary).toBe("yt-dlp");
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          id: "DhSYiydu1_R",
          title: "Video by travelwdan",
          uploader: "Daniel Parkinson",
          duration: 11,
          thumbnail: "https://93.184.216.34/thumb.jpg",
          formats: [
            { format_id: "dash-a1", ext: "m4a", acodec: "mp4a.40.5", vcodec: "none", abr: 72 },
            {
              format_id: "dash-v1",
              ext: "mp4",
              vcodec: "vp09.00.40.08",
              acodec: "none",
              width: 1080,
              height: 1920,
              protocol: "https",
            },
          ],
        }),
      };
    });

    const ytRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/DhSYiydu1_R/" });
    expect(ytRes.status).toBe(200);
    expect(ytRes.body.media.title).toBe("Video by travelwdan");
    expect(ytRes.body.media.creator).toBe("Daniel Parkinson");
    expect(ytRes.body.media.videoFormats[0].id).toBe("dash-v1+dash-a1");
    expect(ytRes.body.capabilityStatus.downloadPermitted).toBe(true);
    expect(ytRes.body.capabilityStatus.attemptedMethods).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "yt_dlp_web", status: "succeeded" }),
      ])
    );

    // 2. Fallback to gallery-dl when yt-dlp fails on a video carousel
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "yt-dlp") {
        return { exitCode: 1, stdout: "", stderr: "ERROR: Unsupported media" };
      }
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            [
              2,
              "https://93.184.216.34/carousel-1.mp4",
              { extension: "mp4", username: "carousel_owner", description: "Mixed carousel caption", count: 2 },
            ],
            [
              2,
              "https://93.184.216.34/carousel-2.jpg",
              { extension: "jpg", username: "carousel_owner", count: 2 },
            ],
          ]),
        };
      }
      if (binary === "ffprobe") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            format: { duration: "8", size: "524288" },
            streams: [
              { codec_type: "video", codec_name: "h264", width: 1080, height: 1350, avg_frame_rate: "30/1" },
              { codec_type: "audio", codec_name: "aac", bit_rate: "128000" },
            ],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "https://93.184.216.34/carousel-1.mp4") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "video/mp4", "content-length": "524288" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const carouselRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/p/CCAROUSEL1/" });
    expect(carouselRes.status).toBe(200);
    expect(carouselRes.body.media.title).toBe("Mixed carousel caption");
    expect(carouselRes.body.media.creator).toBe("@carousel_owner");
    expect(carouselRes.body.media.videoFormats[0].id).toBe(
      "igurl:https://93.184.216.34/carousel-1.mp4"
    );
    expect(carouselRes.body.capabilityStatus.contentTypeLabel).toBe("Instagram Video Carousel");

    // 3. Fallback to gallery-dl on photo-only carousel -> unsupported_content without fake formats
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "yt-dlp") {
        return { exitCode: 1, stdout: "", stderr: "ERROR: No video formats found" };
      }
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            [2, "https://93.184.216.34/photo-1.jpg", { extension: "jpg", username: "photo_user", count: 3 }],
            [2, "https://93.184.216.34/photo-2.jpg", { extension: "jpg", username: "photo_user", count: 3 }],
          ]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    const photoRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/p/CPHOTOCAR1/" });
    expect(photoRes.status).toBe(200);
    expect(photoRes.body.instagramState).toBe("unsupported_content");
    expect(photoRes.body.media.videoFormats).toHaveLength(0);
    expect(photoRes.body.capabilityStatus.unsupportedByProvider).toBe(true);
    expect(photoRes.body.capabilityStatus.downloadPermitted).toBe(false);
    expect(photoRes.body.capabilityStatus.contentTypeLabel).toBe("Instagram Photo Carousel");
  });

  it("differentiates rate limits, removed 404 media, and expired CDN URLs from ACCESS_RESTRICTED", async () => {
    // 1. Rate limit (429) -> RATE_LIMITED
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'429 Too Many Requests'" }]]),
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: Please wait a few minutes before you try again.",
      };
    });

    const rateRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/CRATELIM1/" });
    expect(rateRes.status).toBe(429);
    expect(rateRes.body.code).toBe("RATE_LIMITED");

    // 2. Removed / unavailable media (404) -> MEDIA_UNAVAILABLE
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'404 Not Found'" }]]),
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: HTTP Error 404: Not Found",
      };
    });

    const missingRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.instagram.com/reel/CREMOVED1/" });
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.code).toBe("MEDIA_UNAVAILABLE");

    // 3. Expired CDN URL (410) during prepareDownload -> INSTAGRAM_URL_EXPIRED
    const { instagramProvider } = await import("../server/providers/instagram.js");
    globalThis.fetch = vi.fn(async () => new Response("Gone", { status: 410 })) as unknown as typeof fetch;
    await expect(
      instagramProvider.prepareDownload({
        jobId: "test-expired",
        sourceUrl: "https://www.instagram.com/reel/CEXP1/",
        mediaKind: "video",
        formatId: "igurl:https://93.184.216.34/expired.mp4",
        outputBasePath: path.join(os.tmpdir(), "relay-exp"),
        signal: new AbortController().signal,
        onProgress: () => {},
      })
    ).rejects.toMatchObject({ code: "INSTAGRAM_URL_EXPIRED", statusCode: 410 });
  });
});
