import path from "node:path";
import type { ProviderId, UrlCategory } from "../../shared/types.js";

export interface PlatformClassification {
  platform: ProviderId | "shortener" | "unknown";
  urlCategory: UrlCategory;
  mediaKindHint: "video" | "audio" | "playlist" | "image" | "text" | "unknown";
  identifiers: Record<string, string>;
  canonicalUrl: string;
  needsRedirectResolution: boolean;
  allowedRedirectHosts?: string[];
  unsupportedReason?: string;
}

const DIRECT_VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v"]);
const DIRECT_AUDIO_EXTS = new Set(["mp3", "m4a", "wav", "aac", "ogg", "opus", "flac"]);

function normalizeHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

function classifyYouTube(url: URL, host: string): PlatformClassification | null {
  const ytHosts = new Set([
    "youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
  ]);
  if (!ytHosts.has(host)) return null;

  const listParam = url.searchParams.get("list");
  const tParam = url.searchParams.get("t");

  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0];
    if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) {
      const canonical = new URL("https://www.youtube.com/watch");
      canonical.searchParams.set("v", id);
      if (listParam) canonical.searchParams.set("list", listParam);
      if (tParam) canonical.searchParams.set("t", tParam);
      return {
        platform: "youtube",
        urlCategory: "short",
        mediaKindHint: "video",
        identifiers: { videoId: id, ...(listParam ? { playlistId: listParam } : {}) },
        canonicalUrl: canonical.toString(),
        needsRedirectResolution: false,
      };
    }
  }

  // Playlist URL without a specific video ?v=
  if (url.pathname === "/playlist" && listParam) {
    return {
      platform: "youtube",
      urlCategory: "playlist",
      mediaKindHint: "playlist",
      identifiers: { playlistId: listParam },
      canonicalUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(listParam)}`,
      needsRedirectResolution: false,
    };
  }

  // Clip URL
  const clipMatch = url.pathname.match(/^\/clip\/([a-zA-Z0-9_-]{10,})/);
  if (clipMatch) {
    return {
      platform: "youtube",
      urlCategory: "share",
      mediaKindHint: "video",
      identifiers: { clipId: clipMatch[1] },
      canonicalUrl: `https://www.youtube.com/clip/${clipMatch[1]}`,
      needsRedirectResolution: false,
    };
  }

  // ?v=VIDEO_ID
  const v = url.searchParams.get("v");
  if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) {
    const canonical = new URL("https://www.youtube.com/watch");
    canonical.searchParams.set("v", v);
    if (listParam) canonical.searchParams.set("list", listParam);
    if (tParam) canonical.searchParams.set("t", tParam);
    return {
      platform: "youtube",
      urlCategory: host === "m.youtube.com" || host === "music.youtube.com" ? "redirect" : "canonical",
      mediaKindHint: host === "music.youtube.com" ? "audio" : "video",
      identifiers: { videoId: v, ...(listParam ? { playlistId: listParam } : {}) },
      canonicalUrl: canonical.toString(),
      needsRedirectResolution: false,
    };
  }

  // /shorts/ID, /embed/ID, /live/ID, /v/ID
  const pathMatch = url.pathname.match(/^\/(shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
  if (pathMatch) {
    const [, kind, videoId] = pathMatch;
    const canonical = new URL("https://www.youtube.com/watch");
    canonical.searchParams.set("v", videoId);
    if (tParam) canonical.searchParams.set("t", tParam);
    return {
      platform: "youtube",
      urlCategory: kind === "embed" ? "embed" : "canonical",
      mediaKindHint: "video",
      identifiers: { videoId, routeKind: kind },
      canonicalUrl: canonical.toString(),
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "youtube",
    urlCategory: "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
    unsupportedReason: "Please provide a specific YouTube video, Shorts, live, clip, or watch URL.",
  };
}

function classifyInstagram(url: URL, host: string): PlatformClassification | null {
  const isCdn = host === "cdninstagram.com" || host.endsWith(".cdninstagram.com");
  if (isCdn) {
    return {
      platform: "instagram",
      urlCategory: "cdn",
      mediaKindHint: "video",
      identifiers: {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    };
  }

  const igHosts = new Set(["instagram.com", "m.instagram.com", "instagr.am"]);
  if (!igHosts.has(host)) return null;

  // Share tokens: /share/TOKEN, /share/p/TOKEN, /share/reel/TOKEN
  const shareMatch = url.pathname.match(/^\/share\/(?:(p|reel|reels|tv)\/)?([a-zA-Z0-9_-]{5,})/i);
  if (shareMatch) {
    const shareToken = shareMatch[2];
    return {
      platform: "instagram",
      urlCategory: "share",
      mediaKindHint: "video",
      identifiers: { shareToken },
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: ["instagram.com", "www.instagram.com", "m.instagram.com", "instagr.am"],
    };
  }

  if (/^\/stories\//i.test(url.pathname) || /^\/s\//i.test(url.pathname)) {
    return {
      platform: "instagram",
      urlCategory: "story",
      mediaKindHint: "video",
      identifiers: {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    };
  }

  const shortcodeMatch = url.pathname.match(
    /^\/(?:[a-zA-Z0-9._]+\/)?(p|reel|reels|tv)\/([a-zA-Z0-9_-]{5,})/i
  );
  if (shortcodeMatch) {
    const routeSegment = shortcodeMatch[1].toLowerCase() === "reels" ? "reel" : shortcodeMatch[1].toLowerCase();
    const shortcode = shortcodeMatch[2];
    return {
      platform: "instagram",
      urlCategory: host === "instagr.am" ? "short" : "canonical",
      mediaKindHint: "video",
      identifiers: { shortcode, routeSegment },
      canonicalUrl: `https://www.instagram.com/${routeSegment}/${shortcode}/`,
      needsRedirectResolution: host === "instagr.am",
      allowedRedirectHosts: ["instagram.com", "www.instagram.com", "m.instagram.com", "instagr.am"],
    };
  }

  return {
    platform: "instagram",
    urlCategory: "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
  };
}

function classifyTikTok(url: URL, host: string): PlatformClassification | null {
  if (host === "vm.tiktok.com" || host === "vt.tiktok.com") {
    const code = url.pathname.split("/").filter(Boolean)[0] || "";
    return {
      platform: "tiktok",
      urlCategory: "short",
      mediaKindHint: "video",
      identifiers: code ? { shortCode: code } : {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: ["tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
    };
  }

  if (host !== "tiktok.com" && host !== "m.tiktok.com") return null;

  const shareShort = url.pathname.match(/^\/t\/([a-zA-Z0-9_-]+)/);
  if (shareShort) {
    return {
      platform: "tiktok",
      urlCategory: "share",
      mediaKindHint: "video",
      identifiers: { shortCode: shareShort[1] },
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: ["tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
    };
  }

  const videoMatch = url.pathname.match(/^\/@([^/]+)\/video\/(\d+)/);
  if (videoMatch) {
    return {
      platform: "tiktok",
      urlCategory: host === "m.tiktok.com" ? "redirect" : "canonical",
      mediaKindHint: "video",
      identifiers: { username: videoMatch[1], videoId: videoMatch[2] },
      canonicalUrl: `https://www.tiktok.com/@${videoMatch[1]}/video/${videoMatch[2]}`,
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "tiktok",
    urlCategory: url.pathname.includes("/photo/") ? "story" : "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
  };
}

function classifyFacebook(url: URL, host: string): PlatformClassification | null {
  if (host === "fb.watch") {
    const code = url.pathname.split("/").filter(Boolean)[0] || "";
    return {
      platform: "facebook",
      urlCategory: "short",
      mediaKindHint: "video",
      identifiers: code ? { shortCode: code } : {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: [
        "facebook.com",
        "www.facebook.com",
        "m.facebook.com",
        "web.facebook.com",
        "fb.watch",
      ],
    };
  }

  const fbHosts = new Set(["facebook.com", "m.facebook.com", "web.facebook.com"]);
  if (!fbHosts.has(host)) return null;

  const shareMatch = url.pathname.match(/^\/share\/(v|r|p)\/([a-zA-Z0-9_-]+)/i);
  if (shareMatch) {
    return {
      platform: "facebook",
      urlCategory: "share",
      mediaKindHint: "video",
      identifiers: { shareType: shareMatch[1], shareToken: shareMatch[2] },
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: [
        "facebook.com",
        "www.facebook.com",
        "m.facebook.com",
        "web.facebook.com",
        "fb.watch",
      ],
    };
  }

  const reelMatch = url.pathname.match(/^\/reel\/(\d+)/);
  if (reelMatch) {
    return {
      platform: "facebook",
      urlCategory: "canonical",
      mediaKindHint: "video",
      identifiers: { reelId: reelMatch[1] },
      canonicalUrl: `https://www.facebook.com/reel/${reelMatch[1]}`,
      needsRedirectResolution: false,
    };
  }

  const watchV = url.searchParams.get("v");
  if (url.pathname.startsWith("/watch") && watchV) {
    return {
      platform: "facebook",
      urlCategory: "canonical",
      mediaKindHint: "video",
      identifiers: { videoId: watchV },
      canonicalUrl: `https://www.facebook.com/watch/?v=${encodeURIComponent(watchV)}`,
      needsRedirectResolution: false,
    };
  }

  const videosMatch = url.pathname.match(/\/videos\/(\d+)/);
  if (videosMatch) {
    return {
      platform: "facebook",
      urlCategory: host === "m.facebook.com" ? "redirect" : "canonical",
      mediaKindHint: "video",
      identifiers: { videoId: videosMatch[1] },
      canonicalUrl: `https://www.facebook.com/watch/?v=${videosMatch[1]}`,
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "facebook",
    urlCategory: "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
  };
}

function classifyX(url: URL, host: string): PlatformClassification | null {
  if (host === "t.co") {
    const code = url.pathname.split("/").filter(Boolean)[0] || "";
    return {
      platform: "shortener",
      urlCategory: "short",
      mediaKindHint: "unknown",
      identifiers: code ? { shortCode: code } : {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
    };
  }

  const xHosts = new Set(["x.com", "twitter.com", "mobile.twitter.com", "fxtwitter.com", "vxtwitter.com"]);
  if (!xHosts.has(host)) return null;

  const statusMatch = url.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
  if (statusMatch) {
    return {
      platform: "x",
      urlCategory: host === "mobile.twitter.com" ? "redirect" : "canonical",
      mediaKindHint: "video",
      identifiers: { username: statusMatch[1], postId: statusMatch[2] },
      canonicalUrl: `https://x.com/${statusMatch[1]}/status/${statusMatch[2]}`,
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "x",
    urlCategory: "profile",
    mediaKindHint: "text",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
  };
}

function classifyReddit(url: URL, host: string): PlatformClassification | null {
  if (host === "v.redd.it") {
    const videoId = url.pathname.split("/").filter(Boolean)[0] || "";
    return {
      platform: "reddit",
      urlCategory: "canonical",
      mediaKindHint: "video",
      identifiers: videoId ? { videoId } : {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    };
  }

  if (host === "redd.it") {
    const postId = url.pathname.split("/").filter(Boolean)[0] || "";
    return {
      platform: "reddit",
      urlCategory: "short",
      mediaKindHint: "video",
      identifiers: postId ? { postId } : {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: [
        "reddit.com",
        "www.reddit.com",
        "old.reddit.com",
        "new.reddit.com",
        "redd.it",
        "v.redd.it",
      ],
    };
  }

  const redditHosts = new Set(["reddit.com", "old.reddit.com", "new.reddit.com"]);
  if (!redditHosts.has(host)) return null;

  const shareMatch = url.pathname.match(/^\/r\/([^/]+)\/s\/([a-zA-Z0-9_-]+)/);
  if (shareMatch) {
    return {
      platform: "reddit",
      urlCategory: "share",
      mediaKindHint: "video",
      identifiers: { subreddit: shareMatch[1], shareToken: shareMatch[2] },
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: [
        "reddit.com",
        "www.reddit.com",
        "old.reddit.com",
        "new.reddit.com",
        "redd.it",
        "v.redd.it",
      ],
    };
  }

  const postMatch = url.pathname.match(/^\/(?:r\/([^/]+)\/)?comments\/([a-zA-Z0-9]+)/);
  if (postMatch) {
    const canonical = postMatch[1]
      ? `https://www.reddit.com/r/${postMatch[1]}/comments/${postMatch[2]}/`
      : `https://www.reddit.com/comments/${postMatch[2]}/`;
    return {
      platform: "reddit",
      urlCategory: host === "old.reddit.com" || host === "new.reddit.com" ? "redirect" : "canonical",
      mediaKindHint: "video",
      identifiers: {
        postId: postMatch[2],
        ...(postMatch[1] ? { subreddit: postMatch[1] } : {}),
      },
      canonicalUrl: canonical,
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "reddit",
    urlCategory: "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
    unsupportedReason: "Please provide a specific Reddit post or v.redd.it video URL.",
  };
}

function classifyVimeo(url: URL, host: string): PlatformClassification | null {
  if (host !== "vimeo.com" && host !== "player.vimeo.com") return null;

  if (/^\/(?:showcase|album)\/(\d+)/.test(url.pathname)) {
    const match = url.pathname.match(/^\/(?:showcase|album)\/(\d+)/)!;
    return {
      platform: "vimeo",
      urlCategory: "collection",
      mediaKindHint: "playlist",
      identifiers: { collectionId: match[1] },
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    };
  }

  const channelOrGroup = url.pathname.match(
    /^\/(?:channels\/[^/]+|groups\/[^/]+\/videos)\/(\d{5,})/
  );
  if (channelOrGroup) {
    return {
      platform: "vimeo",
      urlCategory: "canonical",
      mediaKindHint: "video",
      identifiers: { videoId: channelOrGroup[1] },
      canonicalUrl: `https://vimeo.com/${channelOrGroup[1]}`,
      needsRedirectResolution: false,
    };
  }

  const playerOrDirect = url.pathname.match(/^\/(?:video\/)?(\d{5,})/);
  if (playerOrDirect) {
    return {
      platform: "vimeo",
      urlCategory: host === "player.vimeo.com" ? "embed" : "canonical",
      mediaKindHint: "video",
      identifiers: { videoId: playerOrDirect[1] },
      canonicalUrl: `https://vimeo.com/${playerOrDirect[1]}`,
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "vimeo",
    urlCategory: "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
    unsupportedReason: "Please provide a direct Vimeo video URL.",
  };
}

function classifySoundCloud(url: URL, host: string): PlatformClassification | null {
  if (host === "on.soundcloud.com") {
    const code = url.pathname.split("/").filter(Boolean)[0] || "";
    return {
      platform: "soundcloud",
      urlCategory: "short",
      mediaKindHint: "audio",
      identifiers: code ? { shortCode: code } : {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: true,
      allowedRedirectHosts: ["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com", "on.soundcloud.com"],
    };
  }

  if (host !== "soundcloud.com" && host !== "m.soundcloud.com") return null;

  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length >= 3 && segments[1].toLowerCase() === "sets") {
    return {
      platform: "soundcloud",
      urlCategory: "playlist",
      mediaKindHint: "playlist",
      identifiers: { artist: segments[0], playlistSlug: segments[2] },
      canonicalUrl: `https://soundcloud.com/${segments[0]}/sets/${segments[2]}`,
      needsRedirectResolution: false,
    };
  }

  if (segments.length >= 2) {
    return {
      platform: "soundcloud",
      urlCategory: host === "m.soundcloud.com" ? "redirect" : "canonical",
      mediaKindHint: "audio",
      identifiers: { artist: segments[0], trackSlug: segments[1] },
      canonicalUrl: `https://soundcloud.com/${segments[0]}/${segments[1]}`,
      needsRedirectResolution: false,
    };
  }

  return {
    platform: "soundcloud",
    urlCategory: "profile",
    mediaKindHint: "unknown",
    identifiers: {},
    canonicalUrl: url.toString(),
    needsRedirectResolution: false,
    unsupportedReason: "Please provide a specific SoundCloud track URL.",
  };
}

function classifyArchiveOrg(url: URL, host: string): PlatformClassification | null {
  if (host !== "archive.org") return null;
  const match = url.pathname.match(/^\/(?:details|download)\/([^/?#]+)/i);
  if (!match) {
    return {
      platform: "archive-org",
      urlCategory: "profile",
      mediaKindHint: "unknown",
      identifiers: {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
      unsupportedReason: "Please provide a specific archive.org/details/<identifier> URL.",
    };
  }
  const identifier = decodeURIComponent(match[1]);
  return {
    platform: "archive-org",
    urlCategory: "canonical",
    mediaKindHint: "video",
    identifiers: { identifier },
    canonicalUrl: `https://archive.org/details/${encodeURIComponent(identifier)}`,
    needsRedirectResolution: false,
  };
}

function classifyDirectMedia(url: URL): PlatformClassification | null {
  const ext = path.posix.extname(url.pathname).toLowerCase().replace(/^\./, "");
  if (DIRECT_VIDEO_EXTS.has(ext)) {
    return {
      platform: "direct-media",
      urlCategory: "direct",
      mediaKindHint: "video",
      identifiers: { extension: ext },
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    };
  }
  if (DIRECT_AUDIO_EXTS.has(ext)) {
    return {
      platform: "direct-media",
      urlCategory: "direct",
      mediaKindHint: "audio",
      identifiers: { extension: ext },
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    };
  }
  return null;
}

export function detectPlatformAndUrlPattern(url: URL): PlatformClassification {
  const host = normalizeHost(url);

  return (
    classifyYouTube(url, host) ||
    classifyInstagram(url, host) ||
    classifyTikTok(url, host) ||
    classifyFacebook(url, host) ||
    classifyX(url, host) ||
    classifyReddit(url, host) ||
    classifyVimeo(url, host) ||
    classifySoundCloud(url, host) ||
    classifyArchiveOrg(url, host) ||
    classifyDirectMedia(url) || {
      platform: "unknown",
      urlCategory: "redirect",
      mediaKindHint: "unknown",
      identifiers: {},
      canonicalUrl: url.toString(),
      needsRedirectResolution: false,
    }
  );
}
