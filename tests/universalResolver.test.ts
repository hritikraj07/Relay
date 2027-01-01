import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/index.js";
import { clearInspectionCache, inspectMediaUrl } from "../server/providers/registry.js";
import { detectPlatformAndUrlPattern } from "../server/url/patterns.js";
import { resolveHttpRedirects } from "../server/url/redirectResolver.js";
import { resolveUniversalUrl } from "../server/url/universalResolver.js";
import * as mediaTools from "../server/utils/mediaTools.js";

const app = createApp();

describe("Multi-platform URL pattern detection", () => {
  it("recognizes all YouTube formats and separates playlists from single videos", () => {
    const watch = detectPlatformAndUrlPattern(
      new URL("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42&si=abc")
    );
    expect(watch.platform).toBe("youtube");
    expect(watch.urlCategory).toBe("canonical");
    expect(watch.identifiers.videoId).toBe("dQw4w9WgXcQ");
    expect(watch.canonicalUrl).toContain("v=dQw4w9WgXcQ");
    expect(watch.canonicalUrl).toContain("t=42");

    const short = detectPlatformAndUrlPattern(new URL("https://youtu.be/dQw4w9WgXcQ?list=PL123"));
    expect(short.platform).toBe("youtube");
    expect(short.urlCategory).toBe("short");
    expect(short.identifiers.videoId).toBe("dQw4w9WgXcQ");
    expect(short.identifiers.playlistId).toBe("PL123");

    for (const urlStr of [
      "https://www.youtube.com/shorts/dQw4w9WgXcQ/",
      "https://www.youtube.com/embed/dQw4w9WgXcQ",
      "https://www.youtube.com/live/dQw4w9WgXcQ",
      "https://www.youtube.com/v/dQw4w9WgXcQ",
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    ]) {
      const res = detectPlatformAndUrlPattern(new URL(urlStr));
      expect(res.platform).toBe("youtube");
      expect(res.identifiers.videoId).toBe("dQw4w9WgXcQ");
      expect(res.canonicalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    }

    const clip = detectPlatformAndUrlPattern(new URL("https://www.youtube.com/clip/Ugkx1234567890"));
    expect(clip.platform).toBe("youtube");
    expect(clip.identifiers.clipId).toBe("Ugkx1234567890");

    const playlist = detectPlatformAndUrlPattern(
      new URL("https://www.youtube.com/playlist?list=PL999888777")
    );
    expect(playlist.platform).toBe("youtube");
    expect(playlist.urlCategory).toBe("playlist");
    expect(playlist.mediaKindHint).toBe("playlist");
    expect(playlist.identifiers.playlistId).toBe("PL999888777");
  });

  it("recognizes Instagram canonical, share, mobile, story, and instagr.am formats without fabricating shortcodes", () => {
    const reel = detectPlatformAndUrlPattern(
      new URL("https://www.instagram.com/reels/Cabc12345/?igsh=xyz")
    );
    expect(reel.platform).toBe("instagram");
    expect(reel.urlCategory).toBe("canonical");
    expect(reel.identifiers.shortcode).toBe("Cabc12345");
    expect(reel.canonicalUrl).toBe("https://www.instagram.com/reel/Cabc12345/");

    const share = detectPlatformAndUrlPattern(new URL("https://www.instagram.com/share/reel/BA123456"));
    expect(share.platform).toBe("instagram");
    expect(share.urlCategory).toBe("share");
    expect(share.identifiers.shareToken).toBe("BA123456");
    expect(share.identifiers.shortcode).toBeUndefined();
    expect(share.needsRedirectResolution).toBe(true);

    const shareShort = detectPlatformAndUrlPattern(new URL("https://www.instagram.com/share/TOKEN999"));
    expect(shareShort.urlCategory).toBe("share");
    expect(shareShort.needsRedirectResolution).toBe(true);

    const instagrAm = detectPlatformAndUrlPattern(new URL("https://instagr.am/p/Dxyz98765/"));
    expect(instagrAm.platform).toBe("instagram");
    expect(instagrAm.urlCategory).toBe("short");
    expect(instagrAm.needsRedirectResolution).toBe(true);
  });

  it("recognizes TikTok, Facebook, X, Reddit, Vimeo, SoundCloud, Archive.org, and Direct Media URLs", () => {
    expect(detectPlatformAndUrlPattern(new URL("https://vm.tiktok.com/ZM8abc123/"))).toMatchObject({
      platform: "tiktok",
      urlCategory: "short",
      needsRedirectResolution: true,
    });
    expect(
      detectPlatformAndUrlPattern(new URL("https://www.tiktok.com/@creator/video/7123456789012345678"))
    ).toMatchObject({ platform: "tiktok", urlCategory: "canonical" });

    expect(detectPlatformAndUrlPattern(new URL("https://fb.watch/abc123XYZ/"))).toMatchObject({
      platform: "facebook",
      urlCategory: "short",
      needsRedirectResolution: true,
    });
    expect(detectPlatformAndUrlPattern(new URL("https://www.facebook.com/share/r/token123/"))).toMatchObject({
      platform: "facebook",
      urlCategory: "share",
      needsRedirectResolution: true,
    });
    expect(detectPlatformAndUrlPattern(new URL("https://m.facebook.com/watch/?v=99887766"))).toMatchObject({
      platform: "facebook",
      urlCategory: "canonical",
    });

    expect(detectPlatformAndUrlPattern(new URL("https://t.co/abc123xyz"))).toMatchObject({
      platform: "shortener",
      urlCategory: "short",
      needsRedirectResolution: true,
    });
    expect(detectPlatformAndUrlPattern(new URL("https://mobile.twitter.com/user/status/123456789"))).toMatchObject({
      platform: "x",
      urlCategory: "redirect",
      canonicalUrl: "https://x.com/user/status/123456789",
    });

    expect(detectPlatformAndUrlPattern(new URL("https://www.reddit.com/r/videos/s/abc12345"))).toMatchObject({
      platform: "reddit",
      urlCategory: "share",
      needsRedirectResolution: true,
    });
    expect(detectPlatformAndUrlPattern(new URL("https://redd.it/1abcde"))).toMatchObject({
      platform: "reddit",
      urlCategory: "short",
      needsRedirectResolution: true,
    });
    expect(detectPlatformAndUrlPattern(new URL("https://v.redd.it/xyz123"))).toMatchObject({
      platform: "reddit",
      urlCategory: "canonical",
    });

    expect(detectPlatformAndUrlPattern(new URL("https://vimeo.com/channels/staffpicks/12345678"))).toMatchObject({
      platform: "vimeo",
      canonicalUrl: "https://vimeo.com/12345678",
    });
    expect(detectPlatformAndUrlPattern(new URL("https://vimeo.com/showcase/9876543"))).toMatchObject({
      platform: "vimeo",
      urlCategory: "collection",
    });

    expect(detectPlatformAndUrlPattern(new URL("https://on.soundcloud.com/AbCdEf"))).toMatchObject({
      platform: "soundcloud",
      urlCategory: "short",
      needsRedirectResolution: true,
    });
    expect(detectPlatformAndUrlPattern(new URL("https://soundcloud.com/artist/sets/album-1"))).toMatchObject({
      platform: "soundcloud",
      urlCategory: "playlist",
    });

    expect(detectPlatformAndUrlPattern(new URL("https://archive.org/details/BigBuckBunny_328"))).toMatchObject({
      platform: "archive-org",
      urlCategory: "canonical",
    });
    expect(detectPlatformAndUrlPattern(new URL("https://cdn.example.com/media/clip.mp4"))).toMatchObject({
      platform: "direct-media",
      urlCategory: "direct",
      mediaKindHint: "video",
    });
  });
});

describe("Redirect resolution and SSRF safety", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("resolves single and multi-hop redirects to canonical URLs", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === "https://93.184.216.34/share/abc") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://93.184.216.34/hop2" },
        });
      }
      if (u === "https://93.184.216.34/hop2") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://93.184.216.34/final.mp4" },
        });
      }
      return new Response(null, { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await resolveHttpRedirects("https://93.184.216.34/share/abc");
    expect(result.redirected).toBe(true);
    expect(result.hops).toHaveLength(2);
    expect(result.finalUrl).toBe("https://93.184.216.34/final.mp4");
  });

  it("detects redirect loops and enforces redirect depth limits", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      const next = u.endsWith("/a") ? "https://93.184.216.34/b" : "https://93.184.216.34/a";
      return new Response(null, { status: 302, headers: { location: next } });
    }) as unknown as typeof fetch;

    await expect(resolveHttpRedirects("https://93.184.216.34/a")).rejects.toMatchObject({
      code: "REDIRECT_LOOP",
    });

    let counter = 0;
    globalThis.fetch = vi.fn(async () => {
      counter++;
      return new Response(null, {
        status: 302,
        headers: { location: `https://93.184.216.34/step-${counter}` },
      });
    }) as unknown as typeof fetch;

    await expect(
      resolveHttpRedirects("https://93.184.216.34/step-0", { maxRedirects: 2 })
    ).rejects.toMatchObject({ code: "REDIRECT_FAILED" });
  });

  it("blocks unsafe private IP redirects and unexpected cross-domain redirects", async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:8080/internal" },
      });
    }) as unknown as typeof fetch;

    await expect(resolveHttpRedirects("https://93.184.216.34/start")).rejects.toMatchObject({
      code: "UNSAFE_REDIRECT",
    });

    globalThis.fetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://93.184.216.34/evil" },
      });
    }) as unknown as typeof fetch;

    await expect(
      resolveHttpRedirects("https://93.184.216.34/start", { allowedHosts: ["instagram.com"] })
    ).rejects.toMatchObject({ code: "UNSAFE_REDIRECT" });
  });

  it("handles missing Location headers and network timeouts cleanly", async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 302 })) as unknown as typeof fetch;
    await expect(resolveHttpRedirects("https://93.184.216.34/broken")).rejects.toMatchObject({
      code: "REDIRECT_FAILED",
    });

    globalThis.fetch = vi.fn(async () => {
      const err = new Error("TIMEOUT");
      err.name = "AbortError";
      throw err;
    }) as unknown as typeof fetch;
    await expect(resolveHttpRedirects("https://93.184.216.34/slow")).rejects.toMatchObject({
      code: "NETWORK_TIMEOUT",
    });
  });

  it("resolves Instagram share redirect to canonical reel or detects login gate", async () => {
    // Case 1: resolves cleanly to canonical reel
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/share/reel/")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://www.instagram.com/reel/CRESOLVED99/" },
        });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const resolved = await resolveUniversalUrl("https://www.instagram.com/share/reel/BA123456");
    expect(resolved.platform).toBe("instagram");
    expect(resolved.urlCategory).toBe("canonical");
    expect(resolved.identifiers.shortcode).toBe("CRESOLVED99");
    expect(resolved.redirected).toBe(true);

    // Case 2: redirects to Instagram login wall
    globalThis.fetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://www.instagram.com/accounts/login/?next=/reel/x/" },
      });
    }) as unknown as typeof fetch;

    const loginBlockedRef = await resolveUniversalUrl(
      "https://www.instagram.com/share/reel/BALOGIN99"
    );
    expect(loginBlockedRef).toMatchObject({
      platform: "instagram",
      urlCategory: "share",
      identifiers: {
        shareToken: "BALOGIN99",
        redirectBlockedByLogin: "true",
      },
    });

    await expect(
      inspectMediaUrl("https://www.instagram.com/share/reel/BALOGIN99")
    ).rejects.toMatchObject({
      code: "AUTHENTICATION_REQUIRED",
      instagramState: "connect_account",
      capabilityStatus: {
        urlRecognized: true,
        urlResolved: false,
        authenticationRequired: true,
        downloadPermitted: false,
      },
    });
  });
});

describe("End-to-end provider integration and regression checks", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("distinguishes YouTube playlists, Vimeo collections, and SoundCloud sets cleanly", async () => {
    const ytPlaylist = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.youtube.com/playlist?list=PL1234567890" });
    expect(ytPlaylist.status).toBe(400);
    expect(ytPlaylist.body.code).toBe("UNSUPPORTED_URL_FORMAT");

    const vimeoShowcase = await request(app)
      .post("/api/inspect")
      .send({ url: "https://vimeo.com/showcase/1234567" });
    expect(vimeoShowcase.status).toBe(400);
    expect(vimeoShowcase.body.code).toBe("UNSUPPORTED_URL_FORMAT");

    const scPlaylist = await request(app)
      .post("/api/inspect")
      .send({ url: "https://soundcloud.com/artist/sets/my-playlist" });
    expect(scPlaylist.status).toBe(400);
    expect(scPlaylist.body.code).toBe("UNSUPPORTED_URL_FORMAT");
  });

  it("processes short/share URLs through universal resolution into deterministic provider adapters", async () => {
    vi.spyOn(mediaTools, "runSafeBinary").mockImplementation(async (binary) => {
      if (binary === "yt-dlp") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            id: "dQw4w9WgXcQ",
            title: "Deterministic Test Video",
            uploader: "Test Channel",
            duration: 120,
            formats: [
              { format_id: "140", ext: "m4a", acodec: "mp4a.40.2", abr: 128, filesize: 1920000 },
              {
                format_id: "137",
                ext: "mp4",
                vcodec: "avc1.640028",
                width: 1920,
                height: 1080,
                fps: 30,
                filesize: 15000000,
                protocol: "https",
              },
            ],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    const ytShortRes = await request(app)
      .post("/api/inspect")
      .send({ url: "  https://youtu.be/dQw4w9WgXcQ?t=15  " });
    expect(ytShortRes.status).toBe(200);
    expect(ytShortRes.body.ok).toBe(true);
    expect(ytShortRes.body.resolution.platform).toBe("youtube");
    expect(ytShortRes.body.resolution.urlCategory).toBe("short");
    expect(ytShortRes.body.resolution.canonicalUrl).toBe(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=15"
    );
    expect(ytShortRes.body.media.title).toBe("Deterministic Test Video");
    expect(ytShortRes.body.media.videoFormats[0].label).toBe("1080p Full HD");

    // Mock SoundCloud on.soundcloud.com redirect -> canonical track -> yt-dlp
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("on.soundcloud.com")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://soundcloud.com/test-artist/test-track" },
        });
      }
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const scRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://on.soundcloud.com/AbCdEf" });
    expect(scRes.status).toBe(200);
    expect(scRes.body.resolution.platform).toBe("soundcloud");
    expect(scRes.body.resolution.redirected).toBe(true);
    expect(scRes.body.resolution.canonicalUrl).toBe("https://soundcloud.com/test-artist/test-track");
    expect(scRes.body.media.audioFormats.length).toBeGreaterThan(0);
  });

  it("strips tracking parameters while keeping originalUrl and functional params intact", async () => {
    const ytRef = await resolveUniversalUrl(
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42&si=track123&utm_source=share&fbclid=fb999",
      { skipRemoteRedirectResolution: true }
    );
    expect(ytRef.originalUrl).toContain("si=track123");
    expect(ytRef.normalizedUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42");
    expect(ytRef.canonicalUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42");

    const xRef = await resolveUniversalUrl(
      "https://twitter.com/example/status/1234567890?s=20&t=abcxyz&utm_medium=social",
      { skipRemoteRedirectResolution: true }
    );
    expect(xRef.normalizedUrl).toBe("https://twitter.com/example/status/1234567890");
    expect(xRef.canonicalUrl).toBe("https://x.com/example/status/1234567890");
  });

  it("retrieves official oEmbed previews for TikTok and X without exposing fake downloads", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith("https://www.tiktok.com/oembed")) {
        return new Response(
          JSON.stringify({
            title: "Morning coffee pour",
            author_unique_id: "barista_demo",
            thumbnail_url: "https://93.184.216.34/tt-thumb.jpg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.startsWith("https://publish.twitter.com/oembed")) {
        return new Response(
          JSON.stringify({
            author_name: "Studio Demo",
            author_url: "https://x.com/studio_demo",
            html: "<blockquote class=\"twitter-tweet\"><p>Launch clip preview</p></blockquote>",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const tiktokRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.tiktok.com/@barista_demo/video/7123456789012345678" });
    expect(tiktokRes.status).toBe(200);
    expect(tiktokRes.body.media.title).toBe("Morning coffee pour");
    expect(tiktokRes.body.media.creator).toBe("@barista_demo");
    expect(tiktokRes.body.media.videoFormats).toHaveLength(0);
    expect(tiktokRes.body.capabilityStatus.metadataAvailable).toBe(true);
    expect(tiktokRes.body.capabilityStatus.downloadPermitted).toBe(false);
    expect(tiktokRes.body.capabilityStatus.attemptedMethods[0].method).toBe("tiktok_oembed");

    const xRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://x.com/studio_demo/status/1899999999999999999" });
    expect(xRes.status).toBe(200);
    expect(xRes.body.media.title).toContain("Launch clip preview");
    expect(xRes.body.media.creator).toBe("@studio_demo");
    expect(xRes.body.media.videoFormats).toHaveLength(0);
    expect(xRes.body.capabilityStatus.downloadPermitted).toBe(false);
    expect(xRes.body.capabilityStatus.attemptedMethods[0].method).toBe("x_oembed");

    const fbProfileRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.facebook.com/zuck" });
    expect(fbProfileRes.status).toBe(400);
    expect(fbProfileRes.body.code).toBe("UNSUPPORTED_URL_FORMAT");
    expect(fbProfileRes.body.capabilityStatus.contentTypeLabel).toBe("Facebook Profile / Page");
  });

  it("classifies all Facebook URL categories and extracts public Facebook videos/Reels", async () => {
    const cases = [
      { url: "https://www.facebook.com/", facebookKind: "homepage", category: "profile" },
      { url: "https://www.facebook.com/watch/", facebookKind: "homepage", category: "profile" },
      { url: "https://www.facebook.com/profile.php?id=1000001234", facebookKind: "profile_or_page", category: "profile" },
      { url: "https://www.facebook.com/Meta", facebookKind: "profile_or_page", category: "profile" },
      { url: "https://www.facebook.com/photo/?fbid=987654321", facebookKind: "image_post", category: "story" },
      { url: "https://www.facebook.com/watch/?v=10153231379946729", facebookKind: "video", category: "canonical" },
      { url: "https://www.facebook.com/video.php?v=10153231379946729", facebookKind: "video", category: "canonical" },
      { url: "https://www.facebook.com/facebook/videos/10153231379946729/", facebookKind: "video", category: "canonical" },
      { url: "https://www.facebook.com/reel/123456789012345/", facebookKind: "reel", category: "canonical" },
      { url: "https://www.facebook.com/reels/123456789012345/", facebookKind: "reel", category: "canonical" },
      { url: "https://www.facebook.com/permalink.php?story_fbid=111222&id=333444", facebookKind: "post", category: "canonical" },
      { url: "https://www.facebook.com/Meta/posts/pfbid02abc123", facebookKind: "post", category: "canonical" },
      { url: "https://www.facebook.com/share/v/1AbCdEfGh/", facebookKind: "share", category: "share" },
      { url: "https://www.facebook.com/share/1AbCdEfGh/", facebookKind: "share", category: "share" },
      { url: "https://www.facebook.com/events/123456789/", facebookKind: "unsupported", category: "profile" },
    ];

    for (const c of cases) {
      const classified = detectPlatformAndUrlPattern(new URL(c.url));
      expect(classified.platform).toBe("facebook");
      expect(classified.urlCategory).toBe(c.category);
      expect(classified.identifiers.facebookKind).toBe(c.facebookKind);
    }

    // Rejects homepage, profile, image-only post, and invalid/unsupported Facebook URLs
    const homeRes = await request(app).post("/api/inspect").send({ url: "https://www.facebook.com/" });
    expect(homeRes.status).toBe(400);
    expect(homeRes.body.code).toBe("UNSUPPORTED_URL_FORMAT");

    const imgRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.facebook.com/photo/?fbid=987654321" });
    expect(imgRes.status).toBe(404);
    expect(imgRes.body.code).toBe("NO_DOWNLOADABLE_MEDIA");

    const eventsRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.facebook.com/events/123456789/" });
    expect(eventsRes.status).toBe(400);
    expect(eventsRes.body.code).toBe("UNSUPPORTED_URL_FORMAT");

    // Text-only post where yt-dlp returns No video found -> NO_DOWNLOADABLE_MEDIA
    const postSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "ERROR: [facebook] pfbid02abc123: No video found. Check if this post is accessible in your browser without being logged-in.",
    });
    const textPostRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.facebook.com/Meta/posts/pfbid02abc123" });
    expect(textPostRes.status).toBe(404);
    expect(textPostRes.body.code).toBe("NO_DOWNLOADABLE_MEDIA");
    postSpy.mockRestore();

    // Public Facebook video extraction via yt-dlp -> 200 with formats
    const fbVideoSpy = vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        id: "10153231379946729",
        title: "How to Share With Just Friends",
        uploader: "Facebook",
        duration: 45,
        formats: [
          {
            format_id: "hd",
            ext: "mp4",
            vcodec: "avc1",
            acodec: "mp4a.40.2",
            width: 1280,
            height: 720,
            filesize: 5_200_000,
          },
        ],
      }),
    });
    const fbOkRes = await request(app)
      .post("/api/inspect")
      .send({ url: "https://www.facebook.com/watch/?v=10153231379946729" });
    expect(fbOkRes.status).toBe(200);
    expect(fbOkRes.body.ok).toBe(true);
    expect(fbOkRes.body.media.providerId).toBe("facebook");
    expect(fbOkRes.body.media.videoFormats).toHaveLength(1);
    fbVideoSpy.mockRestore();
  });

  it("differentiates private content, region restriction, auth required, network error, and temporary provider failure", async () => {
    const scenarios = [
      { stderr: "ERROR: Private video. Sign in if you've been granted access", expectedCode: "PRIVATE_CONTENT", expectedStatus: 403 },
      { stderr: "ERROR: [youtube] Video unavailable. The uploader has not made this video available in your country", expectedCode: "REGION_RESTRICTED", expectedStatus: 403 },
      { stderr: "ERROR: Sign in to confirm your age", expectedCode: "AUTH_REQUIRED", expectedStatus: 401 },
      { stderr: "ERROR: HTTP Error 503: Service Unavailable", expectedCode: "PROVIDER_UNAVAILABLE", expectedStatus: 503 },
      { stderr: "ERROR: Unable to download webpage: <urlopen error [Errno 11001] getaddrinfo failed>", expectedCode: "NETWORK_ERROR", expectedStatus: 502 },
    ];

    for (const s of scenarios) {
      clearInspectionCache();
      vi.spyOn(mediaTools, "runSafeBinary").mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: s.stderr,
      });

      const res = await request(app)
        .post("/api/inspect")
        .send({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
      expect(res.status).toBe(s.expectedStatus);
      expect(res.body.code).toBe(s.expectedCode);
    }
  });
});
