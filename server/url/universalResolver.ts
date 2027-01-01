import type { ResolvedMediaReference } from "../../shared/types.js";
import { safeFetch } from "../security/ssrf.js";
import { AppError, isAppError } from "../utils/errors.js";
import { normalizeUserUrl } from "./normalizer.js";
import { detectPlatformAndUrlPattern } from "./patterns.js";
import { resolveHttpRedirects } from "./redirectResolver.js";

export interface ResolveUniversalUrlOptions {
  signal?: AbortSignal;
  skipRemoteRedirectResolution?: boolean;
  onStage?: (stage: "detecting_platform" | "resolving_shared_link", detail?: string) => void;
}

/**
 * Universal URL resolution pipeline:
 * 1. Normalize & validate URL syntax + SSRF safety.
 * 2. Detect initial platform & URL category (canonical, short, share, embed, playlist, etc.).
 * 3. Resolve permitted HTTP redirects where required (with loop/depth/domain/SSRF checks).
 * 4. Re-detect final platform & extract canonical URL.
 * 5. Probe extensionless direct media via Content-Type HEAD if still unknown.
 */
export async function resolveUniversalUrl(
  rawInput: string,
  options: ResolveUniversalUrlOptions = {}
): Promise<ResolvedMediaReference> {
  const { originalUrl, normalizedUrl, parsed } = await normalizeUserUrl(rawInput);

  options.onStage?.("detecting_platform");
  const initialMatch = detectPlatformAndUrlPattern(parsed);
  let finalParsed = parsed;
  let finalMatch = initialMatch;
  let redirected = false;
  let redirectHops: Array<{ url: string; status: number }> = [];

  if (initialMatch.needsRedirectResolution && !options.skipRemoteRedirectResolution) {
    options.onStage?.("resolving_shared_link");
    try {
      const resolved = await resolveHttpRedirects(normalizedUrl, {
        allowedHosts: initialMatch.allowedRedirectHosts,
        signal: options.signal,
      });
      finalParsed = resolved.finalParsedUrl;
      redirected = resolved.redirected;
      redirectHops = resolved.hops;
      finalMatch = detectPlatformAndUrlPattern(finalParsed);
    } catch (err) {
      if (isAppError(err) && (err.code === "UNSAFE_REDIRECT" || err.code === "REDIRECT_LOOP")) {
        throw err;
      }
      // For Instagram/Facebook share or short links, a login-gate redirect or remote block
      // should still preserve platform recognition & canonical extraction when available
      // and let the provider classify the exact capability state.
      if (
        (initialMatch.platform === "instagram" || initialMatch.platform === "facebook") &&
        isAppError(err) &&
        (err.code === "AUTHENTICATION_REQUIRED" ||
          err.code === "REDIRECT_FAILED" ||
          err.code === "NETWORK_TIMEOUT")
      ) {
        if (initialMatch.identifiers.shortcode) {
          finalMatch = {
            ...initialMatch,
            urlCategory: "canonical",
          };
        } else if (err.code === "AUTHENTICATION_REQUIRED") {
          finalMatch = {
            ...initialMatch,
            identifiers: {
              ...initialMatch.identifiers,
              redirectBlockedByLogin: "true",
            },
          };
        } else {
          finalMatch = {
            ...initialMatch,
            identifiers: {
              ...initialMatch.identifiers,
              redirectUnavailable: "true",
            },
          };
        }
      } else {
        throw err;
      }
    }
  }

  // If still unknown after pattern matching, probe Content-Type safely for extensionless direct media URLs
  if (finalMatch.platform === "unknown" && !options.skipRemoteRedirectResolution) {
    try {
      const { response, finalUrl } = await safeFetch(finalParsed.toString(), {
        method: "HEAD",
        timeoutMs: 8000,
        signal: options.signal,
      });
      await response.body?.cancel().catch(() => {});
      const ct = (response.headers.get("content-type") || "").toLowerCase();
      if (ct.startsWith("video/") || ct.startsWith("audio/")) {
        finalParsed = new URL(finalUrl);
        finalMatch = {
          platform: "direct-media",
          urlCategory: "direct",
          mediaKindHint: ct.startsWith("audio/") ? "audio" : "video",
          identifiers: {},
          canonicalUrl: finalUrl,
          needsRedirectResolution: false,
        };
      }
    } catch {
      // Fall through to UNKNOWN_PLATFORM
    }
  }

  if (finalMatch.platform === "unknown" || finalMatch.platform === "shortener") {
    throw new AppError(
      "UNKNOWN_PLATFORM",
      "This platform or URL format is not supported.",
      400
    );
  }

  return {
    originalUrl,
    normalizedUrl,
    canonicalUrl: finalMatch.canonicalUrl,
    finalUrl: finalParsed.toString(),
    initialPlatform: initialMatch.platform,
    platform: finalMatch.platform,
    urlCategory: finalMatch.urlCategory,
    mediaKindHint: finalMatch.mediaKindHint,
    identifiers: finalMatch.identifiers,
    redirected,
    redirectHops,
  };
}
