import { validateAndNormalizeExternalUrl } from "../security/ssrf.js";
import { AppError, isAppError } from "../utils/errors.js";

export interface RedirectHop {
  url: string;
  status: number;
}

export interface RedirectResolutionResult {
  finalUrl: string;
  finalParsedUrl: URL;
  redirected: boolean;
  hops: RedirectHop[];
}

export interface ResolveRedirectsOptions {
  maxRedirects?: number;
  timeoutMs?: number;
  allowedHosts?: string[];
  signal?: AbortSignal;
}

function isHostAllowed(hostname: string, allowedHosts?: string[]): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return true;
  const clean = hostname.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((allowed) => {
    const target = allowed.toLowerCase().replace(/\.$/, "");
    return clean === target || clean.endsWith(`.${target}`);
  });
}

function isLoginGateLocation(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const p = url.pathname.toLowerCase();
  if (host === "instagram.com" && (p.startsWith("/accounts/login") || p.startsWith("/challenge"))) {
    return true;
  }
  if ((host === "facebook.com" || host === "m.facebook.com") && p.startsWith("/login")) {
    return true;
  }
  if ((host === "x.com" || host === "twitter.com") && p.startsWith("/i/flow/login")) {
    return true;
  }
  return false;
}

function tryExtractInstagramNextUrl(loginUrl: URL): URL | null {
  const host = loginUrl.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "instagram.com") return null;
  const nextParam = loginUrl.searchParams.get("next");
  if (!nextParam) return null;
  try {
    const candidate = new URL(nextParam, "https://www.instagram.com");
    if (/^\/(?:[a-zA-Z0-9._]+\/)?(?:p|reel|reels|tv)\/[a-zA-Z0-9_-]{5,}/i.test(candidate.pathname)) {
      return candidate;
    }
  } catch {
    // Ignore malformed next param
  }
  return null;
}

/**
 * Resolves permitted HTTP 301/302/303/307/308 redirects safely:
 * - Re-validates every hop against SSRF rules (private/loopback/DNS).
 * - Detects redirect loops and enforces maximum hop depth.
 * - Enforces approved domain allowlists when provided.
 * - Never forwards credentials or authentication cookies across redirects.
 */
export async function resolveHttpRedirects(
  rawUrl: string,
  options: ResolveRedirectsOptions = {}
): Promise<RedirectResolutionResult> {
  const maxRedirects = options.maxRedirects ?? 6;
  const timeoutMs = options.timeoutMs ?? 12000;
  let currentParsed = await validateAndNormalizeExternalUrl(rawUrl);
  let currentUrl = currentParsed.toString();

  const visited = new Set<string>([currentUrl]);
  const hops: RedirectHop[] = [];

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("TIMEOUT")), timeoutMs);

    const onParentAbort = () => controller.abort(options.signal?.reason ?? new Error("CANCELLED"));
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new AppError("CANCELLED", "Request was cancelled.", 499);
      }
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let response: Response;
    try {
      // Use GET with minimal Range or HEAD; GET with manual redirect + immediate body cancel handles servers blocking HEAD
      response = await fetch(currentUrl, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; RelayMediaUtility/1.0)",
          Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        },
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onParentAbort);
      if (options.signal?.aborted) {
        throw new AppError("CANCELLED", "Request was cancelled.", 499);
      }
      if (err instanceof Error && (err.name === "AbortError" || err.message === "TIMEOUT")) {
        throw new AppError(
          "NETWORK_TIMEOUT",
          "Timed out while resolving the shared link.",
          504
        );
      }
      throw new AppError(
        "REDIRECT_FAILED",
        "Could not reach the host while resolving the shared link.",
        502
      );
    }

    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener("abort", onParentAbort);

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) {
        throw new AppError(
          "REDIRECT_FAILED",
          "Host returned a redirect response without a destination.",
          502
        );
      }

      let resolvedNextUrl: string;
      try {
        resolvedNextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new AppError(
          "REDIRECT_FAILED",
          "Host returned a malformed redirect destination.",
          502
        );
      }

      let nextParsed: URL;
      try {
        nextParsed = await validateAndNormalizeExternalUrl(resolvedNextUrl);
      } catch (err) {
        if (isAppError(err) && err.code === "SSRF_BLOCKED") {
          throw new AppError(
            "UNSAFE_REDIRECT",
            "Blocked an unsafe redirect pointing to a private or internal address.",
            400
          );
        }
        throw new AppError("UNSAFE_REDIRECT", "Blocked an invalid redirect destination.", 400);
      }

      if (isLoginGateLocation(nextParsed)) {
        const extractedNext = tryExtractInstagramNextUrl(nextParsed);
        if (extractedNext) {
          const nextStr = extractedNext.toString();
          hops.push({ url: nextStr, status: response.status });
          return {
            finalUrl: nextStr,
            finalParsedUrl: extractedNext,
            redirected: true,
            hops,
          };
        }
        throw new AppError(
          "AUTHENTICATION_REQUIRED",
          "This shared link redirects to a platform login wall and cannot be resolved anonymously.",
          401
        );
      }

      if (!isHostAllowed(nextParsed.hostname, options.allowedHosts)) {
        throw new AppError(
          "UNSAFE_REDIRECT",
          "The shared link redirected to an unexpected domain outside the provider allowlist.",
          400
        );
      }

      const nextUrlStr = nextParsed.toString();
      if (visited.has(nextUrlStr)) {
        throw new AppError(
          "REDIRECT_LOOP",
          "Detected a redirect loop while resolving this link.",
          502
        );
      }

      visited.add(nextUrlStr);
      hops.push({ url: nextUrlStr, status: response.status });
      currentParsed = nextParsed;
      currentUrl = nextUrlStr;
      continue;
    }

    await response.body?.cancel().catch(() => {});

    return {
      finalUrl: currentUrl,
      finalParsedUrl: currentParsed,
      redirected: hops.length > 0,
      hops,
    };
  }

  throw new AppError(
    "REDIRECT_FAILED",
    `Exceeded maximum redirect depth (${maxRedirects}) while resolving this URL.`,
    502
  );
}
