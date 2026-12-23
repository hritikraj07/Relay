import { validateAndNormalizeExternalUrl } from "../security/ssrf.js";
import { AppError } from "../utils/errors.js";

const GLOBAL_TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "utm_reader",
  "fbclid",
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "igsh",
  "dmpr",
  "ref_src",
  "ref_url",
  "is_from_webapp",
  "sender_device",
]);

function stripTrackingParams(parsed: URL): void {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const isYouTube =
    host === "youtube.com" ||
    host === "youtu.be" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com";
  const isTikTok = host === "tiktok.com" || host === "m.tiktok.com";
  const isX = host === "x.com" || host === "twitter.com" || host === "mobile.twitter.com";

  for (const key of Array.from(parsed.searchParams.keys())) {
    const lower = key.toLowerCase();
    if (GLOBAL_TRACKING_PARAMS.has(lower) || lower.startsWith("utm_")) {
      parsed.searchParams.delete(key);
      continue;
    }
    if (isYouTube && (lower === "si" || lower === "feature" || lower === "pp")) {
      parsed.searchParams.delete(key);
      continue;
    }
    if (isTikTok && lower === "_r") {
      parsed.searchParams.delete(key);
      continue;
    }
    if (isX && (lower === "s" || lower === "t")) {
      parsed.searchParams.delete(key);
    }
  }
}

/**
 * Normalizes user-supplied URL strings safely, stripping harmless tracking
 * parameters while preserving meaningful identifiers (e.g. ?v=, ?list=, ?t=, ?next=).
 */
export async function normalizeUserUrl(rawInput: string): Promise<{
  originalUrl: string;
  normalizedUrl: string;
  parsed: URL;
}> {
  const originalUrl = rawInput;
  // Strip invisible zero-width characters and surrounding whitespace/wrapping angle brackets
  const cleaned = rawInput
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^<(.+)>$/, "$1")
    .trim();

  if (!cleaned) {
    throw new AppError("INVALID_URL", "Invalid URL. Please enter a media link and try again.", 400);
  }

  const parsed = await validateAndNormalizeExternalUrl(cleaned);
  // Strip URL fragment (#...) and safe tracking query params while preserving meaningful parameters
  parsed.hash = "";
  stripTrackingParams(parsed);

  return {
    originalUrl,
    normalizedUrl: parsed.toString(),
    parsed,
  };
}
