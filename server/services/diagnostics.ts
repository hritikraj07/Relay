import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  BinaryToolHealth,
  CredentialStatusItem,
  ProviderDiagnosticReport,
  ProviderId,
  ProviderTestResult,
  SystemHealthReport,
} from "../../shared/types.js";
import { config } from "../config/env.js";
import { getAllProviderCapabilities, getProviderById } from "../providers/registry.js";
import {
  getProviderAvailabilitySnapshot,
  getProviderCooldownState,
  recordProviderFailure,
  recordProviderRateLimit,
  recordProviderSuccess,
} from "../providers/requestManager.js";
import { inspectWithYtDlp } from "../providers/ytdlpHelper.js";
import { safeFetch } from "../security/ssrf.js";
import { AppError, isAppError } from "../utils/errors.js";
import { resolveBinaryPath, runSafeBinary, type MediaBinaryName } from "../utils/mediaTools.js";
import { getStorageInfo } from "./cleanup.js";
import { instagramAuth } from "./instagramAuth.js";

async function checkBinary(name: MediaBinaryName): Promise<BinaryToolHealth> {
  const { resolvedPath } = resolveBinaryPath(name);
  try {
    const args = [name === "yt-dlp" || name === "gallery-dl" ? "--version" : "-version"];
    const res = await runSafeBinary(name, args, { timeoutMs: 5000 });
    const firstLine = res.stdout.split(/\r?\n/)[0]?.trim() || null;
    if (res.exitCode === 0 && firstLine) {
      return { name, available: true, version: firstLine, resolvedPath, error: null };
    }
    return {
      name,
      available: false,
      version: null,
      resolvedPath,
      error: res.stderr.trim() || `${name} exited with status ${res.exitCode}`,
    };
  } catch (err) {
    return {
      name,
      available: false,
      version: null,
      resolvedPath,
      error: err instanceof Error ? err.message : `Could not execute ${name}`,
    };
  }
}

async function checkDirWritable(dirPath: string): Promise<boolean> {
  const probe = path.join(dirPath, `.health-${crypto.randomUUID()}.tmp`);
  try {
    await fsp.mkdir(dirPath, { recursive: true });
    await fsp.writeFile(probe, "ok", "utf8");
    await fsp.rm(probe, { force: true });
    return true;
  } catch {
    await fsp.rm(probe, { force: true }).catch(() => {});
    return false;
  }
}

export interface PublicHealthMetadata {
  ok: true;
  status: "healthy";
  appVersion: string;
  commitSha: string | null;
  ytDlpVersion: string | null;
  ffmpegAvailable: boolean;
}

const APP_VERSION: string = (() => {
  try {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const HEALTH_TOOL_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedHealthTools: {
  expiresAt: number;
  ytDlpVersion: string | null;
  ffmpegAvailable: boolean;
} | null = null;
let pendingHealthTools: Promise<{ ytDlpVersion: string | null; ffmpegAvailable: boolean }> | null = null;

async function getCachedHealthTools(): Promise<{
  ytDlpVersion: string | null;
  ffmpegAvailable: boolean;
}> {
  if (cachedHealthTools && cachedHealthTools.expiresAt > Date.now()) {
    return {
      ytDlpVersion: cachedHealthTools.ytDlpVersion,
      ffmpegAvailable: cachedHealthTools.ffmpegAvailable,
    };
  }
  if (!pendingHealthTools) {
    pendingHealthTools = Promise.all([checkBinary("yt-dlp"), checkBinary("ffmpeg")])
      .then(([ytDlp, ffmpeg]) => {
        const result = {
          ytDlpVersion: ytDlp.version,
          ffmpegAvailable: ffmpeg.available,
        };
        cachedHealthTools = {
          ...result,
          expiresAt: Date.now() + HEALTH_TOOL_CACHE_TTL_MS,
        };
        return result;
      })
      .finally(() => {
        pendingHealthTools = null;
      });
  }
  return pendingHealthTools;
}

export async function getPublicHealthMetadata(): Promise<PublicHealthMetadata> {
  const tools = await getCachedHealthTools();
  const rawCommit =
    process.env.RENDER_GIT_COMMIT ||
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.SOURCE_VERSION ||
    "";
  const commitSha = rawCommit.trim() ? rawCommit.trim().slice(0, 12) : null;
  return {
    ok: true,
    status: "healthy",
    appVersion: APP_VERSION,
    commitSha,
    ytDlpVersion: tools.ytDlpVersion,
    ffmpegAvailable: tools.ffmpegAvailable,
  };
}

export async function getSystemHealthReport(): Promise<SystemHealthReport> {
  const [ytDlp, galleryDl, ffmpeg, ffprobe, tempDirWritable, dataDirWritable, storageInfo] = await Promise.all([
    checkBinary("yt-dlp"),
    checkBinary("gallery-dl"),
    checkBinary("ffmpeg"),
    checkBinary("ffprobe"),
    checkDirWritable(config.tempDir),
    checkDirWritable(config.dataDir),
    getStorageInfo(),
  ]);

  const capabilities = getAllProviderCapabilities();
  const permittedProviders = capabilities.filter((p) => p.downloadPermitted).length;
  const restrictedProviders = capabilities.length - permittedProviders;

  return {
    ok: tempDirWritable && dataDirWritable && ytDlp.available && galleryDl.available && ffmpeg.available && ffprobe.available,
    checkedAt: new Date().toISOString(),
    backend: {
      ok: true,
      nodeVersion: process.version,
      uptimeSeconds: Math.max(0, Math.round(process.uptime())),
    },
    tools: { ytDlp, galleryDl, ffmpeg, ffprobe },
    storage: {
      tempDirWritable,
      dataDirWritable,
      tempFileCount: storageInfo.tempFileCount,
      totalTempBytes: storageInfo.totalTempBytes,
    },
    downloads: {
      permittedProviders,
      restrictedProviders,
      totalProviders: capabilities.length,
    },
    endpoints: {
      health: true,
      providers: capabilities.length > 0,
      inspect: capabilities.length > 0,
      downloads: tempDirWritable && dataDirWritable,
    },
  };
}

export async function getProviderDiagnostics(): Promise<ProviderDiagnosticReport[]> {
  const [ytDlp, galleryDl, ffmpeg, ffprobe] = await Promise.all([
    checkBinary("yt-dlp"),
    checkBinary("gallery-dl"),
    checkBinary("ffmpeg"),
    checkBinary("ffprobe"),
  ]);

  const igStatus = instagramAuth.getAuthStatus();
  const hasRedditCreds = Boolean(config.redditClientId && config.redditClientSecret);
  const hasVimeoToken = Boolean(config.vimeoAccessToken);
  const hasYoutubeKey = Boolean(config.youtubeApiKey);
  const hasSoundCloudId = Boolean(config.soundcloudClientId);

  const ytSnapshot = getProviderAvailabilitySnapshot("youtube");
  const ytBlocked =
    ytSnapshot.cooldown.active ||
    ytSnapshot.lastFailureCode === "BOT_CHALLENGE" ||
    ytSnapshot.lastFailureCode === "RATE_LIMITED";
  const ytVerified = ytDlp.available && !ytBlocked && ytSnapshot.lastSuccessAt !== null;
  const ytStatus: ProviderDiagnosticReport["status"] = !ytDlp.available
    ? "missing_dependency"
    : ytVerified
      ? "ready"
      : "temporarily_unavailable";

  const reports: ProviderDiagnosticReport[] = [
    {
      id: "youtube",
      name: "YouTube",
      urlDetectionSupported: true,
      backendAvailable: ytVerified,
      status: ytStatus,
      requiredDependencies: [
        { name: "yt-dlp", available: ytDlp.available },
        { name: "FFmpeg (adaptive merge & MP3 extraction)", available: ffmpeg.available },
      ],
      requiredEnvVars: [
        {
          envVar: "YOUTUBE_API_KEY",
          requiredFor: "Optional official Data API v3 snippet metadata only (does not provide streams)",
          configured: hasYoutubeKey,
          required: false,
        },
      ],
      capabilities: {
        metadata: ytVerified || hasYoutubeKey,
        formats: ytVerified,
        download: ytVerified,
        audioExtraction: ytVerified && ffmpeg.available,
      },
      unavailableReasons: [
        ...(!ytDlp.available ? ["yt-dlp binary is not available on the server PATH."] : []),
        ...(ytDlp.available && ytBlocked
          ? ["YouTube is temporarily limiting automated requests from this extraction server IP; Google Takeout import remains available for your own uploads."]
          : ytDlp.available && !ytVerified
            ? ["Live YouTube extraction has not passed a permitted check on this running worker yet; binaries alone do not indicate YouTube availability."]
            : []),
        ...(!ffmpeg.available ? ["FFmpeg is missing; adaptive 1080p+ merging and MP3 conversion are unavailable."] : []),
        "Private, members-only, paywalled, DRM-protected, and active livestream URLs are not permitted.",
      ],
      setupInstructions:
        "Requires yt-dlp and FFmpeg on an unblocked server IP for public streams. Optional YOUTUBE_API_KEY enriches metadata snippets only and cannot download video streams; use Google Takeout for your own uploads.",
      testable: true,
      connectionSummary: !ytDlp.available
        ? "Missing yt-dlp dependency"
        : ytBlocked
          ? "Temporarily unavailable on this server (YouTube bot/rate limit); Google Takeout available"
          : ytVerified
            ? `Verified (${ytDlp.version})${hasYoutubeKey ? " + Data API metadata key configured" : ""}`
            : `Unverified on this server (run Test connection; ${hasYoutubeKey ? "Data API metadata key configured" : "Google Takeout available"})`,
    },
    {
      id: "vimeo",
      name: "Vimeo",
      urlDetectionSupported: true,
      backendAvailable: true,
      status: hasVimeoToken ? "ready" : "partial_needs_config",
      requiredDependencies: [
        { name: "FFmpeg (audio extraction)", available: ffmpeg.available },
        { name: "yt-dlp (fallback public web probe)", available: ytDlp.available },
      ],
      requiredEnvVars: [
        {
          envVar: "VIMEO_ACCESS_TOKEN",
          requiredFor: "Official Vimeo API progressive MP4 download links",
          configured: hasVimeoToken,
          required: true,
        },
      ],
      capabilities: {
        metadata: true,
        formats: hasVimeoToken,
        download: hasVimeoToken,
        audioExtraction: hasVimeoToken && ffmpeg.available,
      },
      unavailableReasons: hasVimeoToken
        ? ["Downloads are limited to videos your Vimeo token is authorized to access."]
        : [
            "Vimeo blocks unauthenticated web downloads (`login required`). Official oEmbed still retrieves metadata previews, while downloading requires VIMEO_ACCESS_TOKEN.",
          ],
      setupInstructions:
        "Create a personal access token at developer.vimeo.com with `video_files` scope and set VIMEO_ACCESS_TOKEN in .env.",
      testable: true,
      connectionSummary: hasVimeoToken
        ? "VIMEO_ACCESS_TOKEN configured"
        : "Metadata preview via oEmbed only; VIMEO_ACCESS_TOKEN not set",
    },
    {
      id: "soundcloud",
      name: "SoundCloud",
      urlDetectionSupported: true,
      backendAvailable: ytDlp.available && ffmpeg.available,
      status: ytDlp.available && ffmpeg.available ? "ready" : "missing_dependency",
      requiredDependencies: [
        { name: "yt-dlp", available: ytDlp.available },
        { name: "FFmpeg (HLS & MP3 transcode)", available: ffmpeg.available },
      ],
      requiredEnvVars: [
        {
          envVar: "SOUNDCLOUD_CLIENT_ID",
          requiredFor: "Optional client ID override",
          configured: hasSoundCloudId,
          required: false,
        },
      ],
      capabilities: {
        metadata: ytDlp.available,
        formats: ytDlp.available,
        download: ytDlp.available && ffmpeg.available,
        audioExtraction: ytDlp.available && ffmpeg.available,
      },
      unavailableReasons: [
        ...(!ytDlp.available || !ffmpeg.available ? ["Requires both yt-dlp and FFmpeg for HLS audio tracks."] : []),
        "Playlists (/sets/), private tracks, and Go+ subscription streams are excluded.",
      ],
      setupInstructions:
        "Works without credentials on public non-Go+ tracks using yt-dlp + FFmpeg.",
      testable: true,
      connectionSummary: ytDlp.available && ffmpeg.available
        ? "Ready for public non-Go+ tracks"
        : "Missing yt-dlp or FFmpeg",
    },
    {
      id: "reddit",
      name: "Reddit",
      urlDetectionSupported: true,
      backendAvailable: true,
      status: hasRedditCreds ? (ffmpeg.available ? "ready" : "missing_dependency") : "partial_needs_config",
      requiredDependencies: [
        { name: "FFmpeg (v.redd.it video + audio muxing)", available: ffmpeg.available },
        { name: "yt-dlp (fallback probe)", available: ytDlp.available },
      ],
      requiredEnvVars: [
        {
          envVar: "REDDIT_CLIENT_ID",
          requiredFor: "Official Reddit OAuth API authentication",
          configured: Boolean(config.redditClientId),
          required: true,
        },
        {
          envVar: "REDDIT_CLIENT_SECRET",
          requiredFor: "Official Reddit OAuth API authentication",
          configured: Boolean(config.redditClientSecret),
          required: true,
        },
      ],
      capabilities: {
        metadata: hasRedditCreds,
        formats: hasRedditCreds,
        download: hasRedditCreds && ffmpeg.available,
        audioExtraction: hasRedditCreds && ffmpeg.available,
      },
      unavailableReasons: hasRedditCreds
        ? ["Only Reddit-hosted video posts (`v.redd.it`) in accessible communities can be downloaded."]
        : [
            "Reddit blocks unauthenticated automated requests with HTTP 403. Configure REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env to use official Reddit OAuth.",
          ],
      setupInstructions:
        "Create a script app at reddit.com/prefs/apps and set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET in .env.",
      testable: true,
      connectionSummary: hasRedditCreds
        ? "Reddit OAuth credentials configured"
        : "Blocked anonymously (HTTP 403); OAuth credentials not set",
    },
    {
      id: "archive-org",
      name: "Internet Archive",
      urlDetectionSupported: true,
      backendAvailable: true,
      status: "ready",
      requiredDependencies: [
        { name: "Node HTTP client (SSRF-validated)", available: true },
        { name: "FFmpeg (optional audio extraction)", available: ffmpeg.available },
      ],
      requiredEnvVars: [],
      capabilities: {
        metadata: true,
        formats: true,
        download: true,
        audioExtraction: ffmpeg.available,
      },
      unavailableReasons: ffmpeg.available
        ? []
        : ["FFmpeg is missing; extracting audio from video-only Archive items is disabled."],
      setupInstructions: "No credentials required. Uses Internet Archive's official metadata API.",
      testable: true,
      connectionSummary: "Ready (no credentials needed)",
    },
    {
      id: "direct-media",
      name: "Direct Media URL",
      urlDetectionSupported: true,
      backendAvailable: true,
      status: ffprobe.available && ffmpeg.available ? "ready" : "partial_needs_config",
      requiredDependencies: [
        { name: "FFprobe (codec & duration probing)", available: ffprobe.available },
        { name: "FFmpeg (audio extraction & transcoding)", available: ffmpeg.available },
      ],
      requiredEnvVars: [],
      capabilities: {
        metadata: true,
        formats: true,
        download: true,
        audioExtraction: ffmpeg.available,
      },
      unavailableReasons: [
        ...(!ffprobe.available ? ["FFprobe is unavailable; codec and resolution details will not be detected."] : []),
        ...(!ffmpeg.available ? ["FFmpeg is unavailable; MP3/M4A/WAV transcoding is disabled."] : []),
      ],
      setupInstructions: "No credentials required. Streams direct HTTP/HTTPS audio and video links safely.",
      testable: true,
      connectionSummary: ffprobe.available && ffmpeg.available
        ? "Ready (streaming + FFprobe/FFmpeg active)"
        : "Direct file save ready; probing or transcoding limited",
    },
    {
      id: "instagram",
      name: "Instagram",
      urlDetectionSupported: true,
      backendAvailable: true,
      status: igStatus.connected || igStatus.metaOembedConfigured ? "partial_needs_config" : "partial_needs_config",
      requiredDependencies: [
        { name: "yt-dlp (Public Instagram Extractor)", available: ytDlp.available },
        { name: "gallery-dl (Fallback Carousel/Photo Extractor)", available: galleryDl.available },
        { name: "FFprobe (Data Export & CDN probing)", available: ffprobe.available },
        { name: "FFmpeg (audio extraction)", available: ffmpeg.available },
      ],
      requiredEnvVars: [
        {
          envVar: "INSTAGRAM_APP_ID",
          requiredFor: "Professional account OAuth login",
          configured: Boolean(config.instagramAppId),
          required: false,
        },
        {
          envVar: "INSTAGRAM_APP_SECRET",
          requiredFor: "Professional account OAuth login",
          configured: Boolean(config.instagramAppSecret),
          required: false,
        },
        {
          envVar: "INSTAGRAM_REDIRECT_URI",
          requiredFor: "OAuth callback URL",
          configured: Boolean(config.instagramRedirectUri),
          required: false,
        },
        {
          envVar: "META_APP_ACCESS_TOKEN",
          requiredFor: "Official instagram_oembed public preview metadata",
          configured: igStatus.metaOembedConfigured,
          required: false,
        },
      ] satisfies CredentialStatusItem[],
      capabilities: {
        metadata: igStatus.connected || igStatus.metaOembedConfigured,
        formats: igStatus.connected || ffprobe.available,
        download: igStatus.connected || ffprobe.available,
        audioExtraction: ffmpeg.available,
      },
      unavailableReasons: [
        ...(!ytDlp.available ? ["yt-dlp binary is not installed in this runtime environment."] : []),
        ...(!galleryDl.available ? ["gallery-dl binary is not installed in this runtime environment."] : []),
        "Arbitrary third-party public Instagram URLs may be restricted by Meta if unauthenticated extraction is blocked or rate-limited.",
        "API downloading applies only to connected Business/Creator accounts for their own media, direct authorized CDN URLs, and imported Data Export files.",
      ],
      setupInstructions:
        "Connect an Instagram Business/Creator account in Settings, import your official Instagram Data Export in Library, or optionally set Meta OAuth/oEmbed keys in .env.",
      testable: true,
      connectionSummary: igStatus.connected && igStatus.account
        ? `Connected @${igStatus.account.username}${igStatus.metaOembedConfigured ? " + oEmbed active" : ""}`
        : igStatus.expired
          ? "Session expired; Data Export import remains active"
          : igStatus.metaOembedConfigured
            ? "oEmbed preview configured; account not connected"
            : "Data Export ready; Meta account/oEmbed not configured",
    },
    {
      id: "tiktok",
      name: "TikTok",
      urlDetectionSupported: true,
      backendAvailable: false,
      status: "restricted",
      requiredDependencies: [],
      requiredEnvVars: [],
      capabilities: { metadata: false, formats: false, download: false, audioExtraction: false },
      unavailableReasons: [
        "TikTok restricts automated third-party downloads via anti-bot protections and creator controls.",
      ],
      setupInstructions: "Use TikTok's official Save video option or Request your data archive.",
      testable: false,
      connectionSummary: "Restricted by platform policy",
    },
    {
      id: "facebook",
      name: "Facebook",
      urlDetectionSupported: true,
      backendAvailable: ytDlp.available,
      status: ytDlp.available && ffmpeg.available ? "ready" : "missing_dependency",
      requiredDependencies: [
        { name: "yt-dlp", available: ytDlp.available },
        { name: "FFmpeg (audio extraction & merging)", available: ffmpeg.available },
      ],
      requiredEnvVars: [],
      capabilities: {
        metadata: ytDlp.available,
        formats: ytDlp.available,
        download: ytDlp.available,
        audioExtraction: ytDlp.available && ffmpeg.available,
      },
      unavailableReasons: [
        ...(!ytDlp.available ? ["yt-dlp binary is not available on the server PATH."] : []),
        ...(!ffmpeg.available ? ["FFmpeg is missing; audio extraction and stream merging are unavailable."] : []),
        "Profiles, pages, homepages, photo/text-only posts, and login-gated content are excluded.",
      ],
      setupInstructions:
        "Supports public, non-login-walled Facebook videos, Reels, watch links, fb.watch links, and video posts out of the box via yt-dlp + FFmpeg.",
      testable: true,
      connectionSummary: ytDlp.available
        ? `Ready for public videos & Reels (${ytDlp.version})`
        : "Missing yt-dlp dependency",
    },
    {
      id: "x",
      name: "X (Twitter)",
      urlDetectionSupported: true,
      backendAvailable: false,
      status: "restricted",
      requiredDependencies: [],
      requiredEnvVars: [],
      capabilities: { metadata: false, formats: false, download: false, audioExtraction: false },
      unavailableReasons: [
        "X restricts unauthenticated media extraction on third-party servers.",
      ],
      setupInstructions: "Use X's native download feature or Request your X archive.",
      testable: false,
      connectionSummary: "Restricted by platform policy",
    },
  ];

  return reports;
}

export async function testProviderConnection(
  providerId: string,
  signal?: AbortSignal
): Promise<ProviderTestResult> {
  const provider = getProviderById(providerId as ProviderId);
  if (!provider) {
    throw new AppError("NOT_FOUND", `Unknown provider "${providerId}".`, 404);
  }

  const checkedAt = new Date().toISOString();

  if (provider.capability.id === "youtube") {
    const cooldown = getProviderCooldownState("youtube");
    if (cooldown.active) {
      return {
        providerId: "youtube",
        ok: false,
        status: "temporarily_unavailable",
        checkedAt,
        summary: `YouTube is temporarily unavailable on this server (${cooldown.code}; retry cooldown ${cooldown.retryAfterSeconds}s remaining). Waiting does not guarantee availability.`,
        details: [
          `Cooldown active until ${cooldown.retryAt || "shortly"} (${cooldown.code})`,
          ...(cooldown.diagnosticDetail ? [cooldown.diagnosticDetail] : []),
          "Official Google Takeout import remains available for your own uploads.",
        ],
      };
    }

    const [ytDlp, ffmpeg] = await Promise.all([checkBinary("yt-dlp"), checkBinary("ffmpeg")]);
    const details: string[] = [];
    if (ytDlp.available) details.push(`yt-dlp ${ytDlp.version} installed`);
    else details.push(`yt-dlp unavailable: ${ytDlp.error || "not found"}`);
    if (ffmpeg.available) details.push("ffmpeg available");
    else details.push("ffmpeg missing (muxing/MP3 limited)");

    if (config.youtubeApiKey) {
      try {
        const apiUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=jNQXAC9IVRw&key=${encodeURIComponent(config.youtubeApiKey)}`;
        const { response } = await safeFetch(apiUrl, { timeoutMs: 8000, signal });
        details.push(
          response.ok
            ? "YOUTUBE_API_KEY verified for permitted metadata only (does not provide video streams)"
            : `YouTube Data API returned HTTP ${response.status} (metadata only)`
        );
      } catch {
        details.push("Could not reach googleapis.com (metadata API only)");
      }
    }

    if (!ytDlp.available) {
      recordProviderFailure("youtube", "BINARY_UNAVAILABLE");
      return {
        providerId: "youtube",
        ok: false,
        status: "failed",
        checkedAt,
        summary: "YouTube extraction binary (yt-dlp) is missing on the server.",
        details,
      };
    }

    const probeStartedAt = Date.now();
    try {
      await inspectWithYtDlp(
        "https://www.youtube.com/watch?v=jNQXAC9IVRw",
        provider.capability,
        signal
      );
      const elapsedMs = Date.now() - probeStartedAt;
      recordProviderSuccess("youtube", elapsedMs);
      details.push(`Permitted public YouTube check succeeded in ${elapsedMs} ms`);
      return {
        providerId: "youtube",
        ok: true,
        status: ffmpeg.available ? "connected" : "partial",
        checkedAt,
        summary: "Permitted public YouTube check succeeded from this server.",
        details,
      };
    } catch (err) {
      if (
        isAppError(err) &&
        (err.code === "BOT_CHALLENGE" || err.code === "RATE_LIMITED")
      ) {
        const recorded = recordProviderRateLimit("youtube", {
          code: err.code,
          retryAfterSeconds: err.retryAfterSeconds,
          diagnosticDetail: err.diagnosticDetail,
        });
        details.push(err.diagnosticDetail || err.message);
        details.push(`Cooldown set for ${recorded.retryAfterSeconds}s`);
        return {
          providerId: "youtube",
          ok: false,
          status: "temporarily_unavailable",
          checkedAt,
          summary:
            "YouTube challenged automated requests from this server IP. Google Takeout import remains available for your own uploads.",
          details,
        };
      }
      const code = isAppError(err) ? err.code : "EXTRACTION_FAILED";
      recordProviderFailure("youtube", code);
      details.push(
        isAppError(err) ? err.diagnosticDetail || err.message : "Live check failed."
      );
      return {
        providerId: "youtube",
        ok: false,
        status: "failed",
        checkedAt,
        summary: isAppError(err) ? err.message : "Live YouTube check failed.",
        details,
      };
    }
  }

  if (provider.capability.id === "vimeo") {
    const details: string[] = [];
    let apiConnected = false;
    if (config.vimeoAccessToken) {
      try {
        const { response } = await safeFetch("https://api.vimeo.com/me", {
          headers: { Authorization: `Bearer ${config.vimeoAccessToken}` },
          timeoutMs: 8000,
          signal,
        });
        apiConnected = response.ok;
        details.push(
          response.ok
            ? "VIMEO_ACCESS_TOKEN accepted by api.vimeo.com"
            : `api.vimeo.com rejected token (HTTP ${response.status})`
        );
      } catch {
        details.push("Could not reach api.vimeo.com");
      }
    } else {
      details.push("VIMEO_ACCESS_TOKEN is not configured in .env.");
    }

    let oembedOk = false;
    try {
      const { response } = await safeFetch(
        "https://vimeo.com/api/oembed.json?url=https%3A%2F%2Fvimeo.com%2F76979871",
        { timeoutMs: 8000, signal }
      );
      oembedOk = response.ok;
      details.push(response.ok ? "Vimeo public oEmbed preview API reachable (HTTP 200)" : `Vimeo oEmbed HTTP ${response.status}`);
    } catch {
      details.push("Vimeo oEmbed unreachable");
    }

    return {
      providerId: "vimeo",
      ok: apiConnected || oembedOk,
      status: apiConnected ? "connected" : oembedOk ? "partial" : "missing_credentials",
      checkedAt,
      summary: apiConnected
        ? "Vimeo API token and oEmbed endpoint verified."
        : oembedOk
          ? "Preview metadata reachable via oEmbed; stream downloads require VIMEO_ACCESS_TOKEN."
          : "Vimeo connection test failed.",
      details,
    };
  }

  if (provider.capability.id === "soundcloud") {
    const [ytDlp, ffmpeg] = await Promise.all([checkBinary("yt-dlp"), checkBinary("ffmpeg")]);
    let reachable = false;
    try {
      const { response } = await safeFetch("https://soundcloud.com/forss/flickermood", {
        method: "HEAD",
        timeoutMs: 8000,
        signal,
      });
      await response.body?.cancel().catch(() => {});
      reachable = response.ok;
    } catch {
      reachable = false;
    }
    const ok = ytDlp.available && ffmpeg.available && reachable;
    return {
      providerId: "soundcloud",
      ok,
      status: ok ? "connected" : ytDlp.available ? "partial" : "failed",
      checkedAt,
      summary: ok
        ? "SoundCloud page reachable with yt-dlp and FFmpeg ready."
        : "SoundCloud requires yt-dlp, FFmpeg, and network reachability.",
      details: [
        `yt-dlp: ${ytDlp.available ? ytDlp.version : "missing"}`,
        `ffmpeg: ${ffmpeg.available ? "available" : "missing"}`,
        `soundcloud.com: ${reachable ? "reachable" : "unreachable"}`,
      ],
    };
  }

  if (provider.capability.id === "reddit") {
    if (!config.redditClientId || !config.redditClientSecret) {
      return {
        providerId: "reddit",
        ok: false,
        status: "missing_credentials",
        checkedAt,
        summary: "Missing REDDIT_CLIENT_ID and/or REDDIT_CLIENT_SECRET in .env.",
        details: [
          `REDDIT_CLIENT_ID: ${config.redditClientId ? "configured" : "missing"}`,
          `REDDIT_CLIENT_SECRET: ${config.redditClientSecret ? "configured" : "missing"}`,
          "Unauthenticated Reddit requests return HTTP 403 Blocked in this environment.",
        ],
      };
    }

    try {
      const auth = Buffer.from(`${config.redditClientId}:${config.redditClientSecret}`).toString("base64");
      const tokenRes = await fetch("https://www.reddit.com/api/v1/access_token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "web:relay-media-utility:v1.0.0",
        },
        body: "grant_type=client_credentials",
        signal: signal ?? AbortSignal.timeout(8000),
      });
      const json = (await tokenRes.json().catch(() => null)) as { access_token?: string; error?: string } | null;
      const ok = tokenRes.ok && Boolean(json?.access_token);
      return {
        providerId: "reddit",
        ok,
        status: ok ? "connected" : "failed",
        checkedAt,
        summary: ok
          ? "Reddit OAuth client credentials verified against reddit.com."
          : `Reddit OAuth token request failed (HTTP ${tokenRes.status}).`,
        details: [ok ? "Bearer token issued by reddit.com/api/v1/access_token" : json?.error || "Check client ID/secret"],
      };
    } catch {
      return {
        providerId: "reddit",
        ok: false,
        status: "failed",
        checkedAt,
        summary: "Could not reach Reddit OAuth token endpoint.",
        details: ["Network error contacting reddit.com/api/v1/access_token"],
      };
    }
  }

  if (provider.capability.id === "archive-org") {
    try {
      const { response } = await safeFetch("https://archive.org/metadata/testmp3testfile", {
        timeoutMs: 8000,
        signal,
      });
      await response.body?.cancel().catch(() => {});
      return {
        providerId: "archive-org",
        ok: response.ok,
        status: response.ok ? "connected" : "failed",
        checkedAt,
        summary: response.ok
          ? "Internet Archive Metadata API responded cleanly (HTTP 200)."
          : `Internet Archive returned HTTP ${response.status}.`,
        details: ["Public metadata API requires no credentials."],
      };
    } catch {
      return {
        providerId: "archive-org",
        ok: false,
        status: "failed",
        checkedAt,
        summary: "Could not reach archive.org.",
        details: ["Network timeout or connection failure."],
      };
    }
  }

  if (provider.capability.id === "direct-media") {
    const [ffprobe, ffmpeg] = await Promise.all([checkBinary("ffprobe"), checkBinary("ffmpeg")]);
    return {
      providerId: "direct-media",
      ok: ffprobe.available && ffmpeg.available,
      status: ffprobe.available && ffmpeg.available ? "connected" : "partial",
      checkedAt,
      summary:
        ffprobe.available && ffmpeg.available
          ? "SSRF-validated HTTP streaming, FFprobe, and FFmpeg are ready."
          : "Direct streaming is ready; FFprobe or FFmpeg is unavailable for metadata/transcoding.",
      details: [
        `ffprobe: ${ffprobe.available ? ffprobe.version : "missing"}`,
        `ffmpeg: ${ffmpeg.available ? "available" : "missing"}`,
      ],
    };
  }

  if (provider.capability.id === "instagram") {
    const ig = instagramAuth.getAuthStatus();
    const details: string[] = [];
    const sessionCheck = await instagramAuth.verifyStoredSessionLive(signal);
    if (sessionCheck.ok) {
      details.push(`Connected Professional account verified (@${sessionCheck.username})`);
    } else {
      details.push(sessionCheck.error || "Professional account not connected.");
    }

    if (ig.oauthConfigured) details.push("OAuth credentials configured for Sign-in flow.");
    else details.push(`OAuth missing: ${ig.missingConfig.join(", ")}`);

    if (ig.metaOembedConfigured) {
      try {
        const token = instagramAuth.getMetaAppAccessToken();
        const u = new URL("https://graph.facebook.com/v22.0/instagram_oembed");
        u.searchParams.set("url", "https://www.instagram.com/reel/DhSYiydu1_R/");
        u.searchParams.set("omitscript", "true");
        u.searchParams.set("access_token", token);
        const { response } = await safeFetch(u.toString(), { timeoutMs: 8000, signal });
        details.push(
          response.ok
            ? "Meta instagram_oembed endpoint responded HTTP 200."
            : `Meta instagram_oembed returned HTTP ${response.status} (check Meta oEmbed Read feature)`
        );
      } catch {
        details.push("Could not reach graph.facebook.com/instagram_oembed.");
      }
    } else {
      details.push(`oEmbed preview unconfigured: ${ig.missingOembedConfig.join(", ")}`);
    }

    return {
      providerId: "instagram",
      ok: sessionCheck.ok,
      status: sessionCheck.ok
        ? "connected"
        : ig.oauthConfigured || ig.metaOembedConfigured
          ? "partial"
          : "missing_credentials",
      checkedAt,
      summary: sessionCheck.ok
        ? `Instagram Professional session (@${sessionCheck.username}) verified against graph.instagram.com.`
        : "Instagram API account/oEmbed credentials are not connected; local Data Export import still works.",
      details,
    };
  }

  return {
    providerId: provider.capability.id,
    ok: false,
    status: "failed",
    checkedAt,
    summary: `${provider.capability.name} does not permit automated extraction.`,
    details: [provider.capability.restrictions],
  };
}
