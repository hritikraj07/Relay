import { describe, expect, it } from "vitest";
import { isPublicIpAddress, validateAndNormalizeExternalUrl } from "../server/security/ssrf.js";
import {
  assertSafeExtension,
  buildDownloadFilename,
  dedupeDownloadFilename,
  formatContentDisposition,
  sanitizeFilenameSegment,
} from "../server/utils/filename.js";

describe("SSRF and URL security validation", () => {
  it("blocks localhost and loopback addresses", async () => {
    await expect(validateAndNormalizeExternalUrl("http://localhost:3001/video.mp4")).rejects.toThrow();
    await expect(validateAndNormalizeExternalUrl("http://127.0.0.1/video.mp4")).rejects.toThrow();
    await expect(validateAndNormalizeExternalUrl("http://[::1]/video.mp4")).rejects.toThrow();
  });

  it("blocks private network ranges and metadata IPs", () => {
    expect(isPublicIpAddress("10.0.0.1")).toBe(false);
    expect(isPublicIpAddress("172.16.0.10")).toBe(false);
    expect(isPublicIpAddress("192.168.1.1")).toBe(false);
    expect(isPublicIpAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpAddress("::ffff:127.0.0.1")).toBe(false);
    expect(isPublicIpAddress("fc00::1")).toBe(false);
    expect(isPublicIpAddress("8.8.8.8")).toBe(true);
  });

  it("blocks unsupported URL schemes and embedded credentials", async () => {
    await expect(validateAndNormalizeExternalUrl("file:///etc/passwd")).rejects.toThrow();
    await expect(validateAndNormalizeExternalUrl("javascript:alert(1)")).rejects.toThrow();
    await expect(validateAndNormalizeExternalUrl("ftp://example.com/file.mp4")).rejects.toThrow();
    await expect(
      validateAndNormalizeExternalUrl("https://user:pass@example.com/video.mp4")
    ).rejects.toThrow();
  });

  it("blocks non-standard internal service ports", async () => {
    await expect(
      validateAndNormalizeExternalUrl("https://8.8.8.8:6379/video.mp4")
    ).rejects.toThrow();
    await expect(
      validateAndNormalizeExternalUrl("http://8.8.8.8:22/video.mp4")
    ).rejects.toThrow();
  });

  it("accepts valid public HTTP/HTTPS IP URLs", async () => {
    const u = await validateAndNormalizeExternalUrl("https://93.184.216.34/sample.mp4");
    expect(u.hostname).toBe("93.184.216.34");
  });
});

describe("Filename sanitization", () => {
  it("strips path traversal and unsafe characters", () => {
    expect(sanitizeFilenameSegment("../../etc/passwd?foo=1")).toBe("etc passwd foo=1");
    expect(sanitizeFilenameSegment("CON")).toBe("media");
    expect(assertSafeExtension(".MP4")).toBe("mp4");
    expect(() => assertSafeExtension("exe")).toThrow();
  });

  it("formats conventions and RFC 5987 Content-Disposition", () => {
    const name = buildDownloadFilename({
      title: "Sample: Video / Test",
      creator: "Creator",
      qualityLabel: "1080p Full HD",
      extension: "mp4",
      convention: "title_quality",
    });
    expect(name).toBe("Sample Video Test [1080p Full HD].mp4");
    const cd = formatContentDisposition(name);
    expect(cd).toContain("attachment;");
    expect(cd).toContain("filename*=UTF-8''");
  });

  it("deduplicates repeated filenames cleanly", () => {
    expect(
      dedupeDownloadFilename("Clip [720p].mp4", ["Clip [720p].mp4", "clip [720p] (2).mp4"])
    ).toBe("Clip [720p] (3).mp4");
  });
});
