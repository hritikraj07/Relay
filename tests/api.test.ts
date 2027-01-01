import request from "supertest";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/index.js";
import { instagramAuth } from "../server/services/instagramAuth.js";
import * as mediaTools from "../server/utils/mediaTools.js";
import { filterValidMethodAttempts } from "../src/components/TechnicalDetailsDisclosure.js";

const app = createApp();

describe("API endpoints and provider capability registry", () => {
  beforeAll(async () => {
    await instagramAuth.disconnect();
  });
  it("returns healthy status with safe non-secret runtime version metadata", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      status: "healthy",
      appVersion: "1.0.0",
    });
    expect(
      res.body.commitSha === null || typeof res.body.commitSha === "string"
    ).toBe(true);
    expect(
      res.body.ytDlpVersion === null || typeof res.body.ytDlpVersion === "string"
    ).toBe(true);
    expect(typeof res.body.ffmpegAvailable).toBe("boolean");
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("WORKER_AUTH_TOKEN");
    expect(serialized).not.toContain("AUTH_ENCRYPTION_KEY");
  });

  it("exposes explicit provider capability registry", async () => {
    const res = await request(app).get("/api/providers");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const ids = res.body.providers.map((p: { id: string }) => p.id);
    expect(ids).toContain("youtube");
    expect(ids).toContain("direct-media");
    expect(ids).toContain("instagram");

    for (const p of res.body.providers as Array<{ downloadMethods: string[] }>) {
      expect(Array.isArray(p.downloadMethods)).toBe(true);
      expect(p.downloadMethods.length).toBeGreaterThan(0);
    }

    const ig = res.body.providers.find((p: { id: string }) => p.id === "instagram");
    expect(ig.downloadPermitted).toBe(true);
    expect(ig.authRequired).toBe("optional_api_key");
    expect(ig.officialRoute?.url).toContain("instagram.com");
  });

  it("rejects empty, malformed, and SSRF URLs on /api/inspect", async () => {
    const emptyRes = await request(app).post("/api/inspect").send({ url: "" });
    expect(emptyRes.status).toBe(400);

    const badRes = await request(app).post("/api/inspect").send({ url: "not a url" });
    expect(badRes.status).toBe(400);
    expect(badRes.body.code).toBe("INVALID_URL");

    const ssrfRes = await request(app)
      .post("/api/inspect")
      .send({ url: "http://127.0.0.1:8080/secret.mp4" });
    expect(ssrfRes.status).toBe(400);
    expect(ssrfRes.body.code).toBe("SSRF_BLOCKED");
  });

  it("returns structured public_access_restricted state when Instagram extractors hit login wall without export", async () => {
    const spy = vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "gallery-dl") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([[-1, { error: "HttpError", message: "'401 Unauthorized'" }]]),
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: [Instagram] DhSYiydu1_R: Requested content is not available, rate-limit reached or login required.",
      };
    });

    try {
      const res = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.instagram.com/reel/DhSYiydu1_R/?dmpr=MWx1aGJta3RyNmh0Mg%3D%3D" });
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.code).toBe("ACCESS_RESTRICTED");
      expect(res.body.instagramState).toBe("public_access_restricted");
      expect(res.body.resolution.canonicalUrl).toBe("https://www.instagram.com/reel/DhSYiydu1_R/");
      expect(res.body.capabilityStatus.urlRecognized).toBe(true);
      expect(res.body.capabilityStatus.urlResolved).toBe(true);
      expect(res.body.capabilityStatus.authenticationRequired).toBe(false);
      expect(res.body.capabilityStatus.accessRestricted).toBe(true);
      expect(res.body.capabilityStatus.downloadPermitted).toBe(false);
      expect(res.body.capabilityStatus.stages).toEqual([
        "URL_RECOGNIZED",
        "URL_RESOLVED",
        "ACCESS_RESTRICTED",
      ]);
      expect(res.body.officialRoute?.url).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });

  it("returns storage info and supports cleanup TTL update", async () => {
    const getRes = await request(app).get("/api/storage");
    expect(getRes.status).toBe(200);
    expect(getRes.body.storage.cleanupTtlMinutes).toBeGreaterThan(0);

    const patchRes = await request(app)
      .patch("/api/storage/settings")
      .send({ cleanupTtlMinutes: 30 });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.storage.cleanupTtlMinutes).toBe(30);
  });

  it("filters out empty or incomplete retrieval method entries before rendering", () => {
    const cleaned = filterValidMethodAttempts([
      { method: "direct_cdn", label: "", detail: "missing label", status: "not_found" },
      { method: "meta_oembed", label: "Meta oEmbed", detail: "   ", status: "missing_credentials" },
      {
        method: "data_export_library",
        label: "Imported Data Export",
        detail: "No matching file found.",
        status: "not_found",
      },
    ]);
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0].label).toBe("Imported Data Export");
  });

  it("reports real system health, provider diagnostics, and tests provider connections without exposing secrets", { timeout: 15000 }, async () => {
    const { config } = await import("../server/config/env.js");
    const prevRedditSecret = config.redditClientSecret;
    const prevVimeoToken = config.vimeoAccessToken;
    config.redditClientSecret = "SUPER_SECRET_REDDIT_VALUE";
    config.vimeoAccessToken = "SUPER_SECRET_VIMEO_TOKEN";

    try {
      const sysRes = await request(app).get("/api/system/health");
      expect(sysRes.status).toBe(200);
      expect(sysRes.body.ok).toBe(true);
      expect(sysRes.body.system.backend.ok).toBe(true);
      expect(sysRes.body.system.storage.tempDirWritable).toBe(true);
      expect(sysRes.body.system.storage.dataDirWritable).toBe(true);
      expect(sysRes.body.system.tools.ytDlp.available).toBe(true);
      expect(sysRes.body.system.tools.ffmpeg.available).toBe(true);
      expect(sysRes.body.system.tools.ffprobe.available).toBe(true);

      const diagRes = await request(app).get("/api/providers/diagnostics");
      expect(diagRes.status).toBe(200);
      const rawJson = JSON.stringify(diagRes.body);
      expect(rawJson).not.toContain("SUPER_SECRET_REDDIT_VALUE");
      expect(rawJson).not.toContain("SUPER_SECRET_VIMEO_TOKEN");

      const ids = (diagRes.body.providers as Array<{ id: string }>).map((p) => p.id);
      expect(ids).toEqual(
        expect.arrayContaining([
          "youtube",
          "vimeo",
          "soundcloud",
          "reddit",
          "archive-org",
          "direct-media",
          "instagram",
        ])
      );

      const vimeoDiag = diagRes.body.providers.find((p: { id: string }) => p.id === "vimeo");
      expect(vimeoDiag.requiredEnvVars[0].configured).toBe(true);

      const testYtRes = await request(app).post("/api/providers/youtube/test");
      expect(testYtRes.status).toBe(200);
      expect(testYtRes.body.result.ok).toBe(true);

      const testUnknownRes = await request(app).post("/api/providers/does-not-exist/test");
      expect(testUnknownRes.status).toBe(404);
    } finally {
      config.redditClientSecret = prevRedditSecret;
      config.vimeoAccessToken = prevVimeoToken;
    }
  });
});
