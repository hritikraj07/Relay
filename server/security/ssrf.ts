import dns from "node:dns/promises";
import net from "node:net";
import ipaddr from "ipaddr.js";
import { AppError } from "../utils/errors.js";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
]);

const BLOCKED_RANGES = new Set([
  "unspecified",
  "broadcast",
  "multicast",
  "linkLocal",
  "loopback",
  "private",
  "reserved",
  "uniqueLocal",
  "carrierGradeNat",
  "ipv4Mapped",
  "rfc6052",
  "6to4",
  "teredo",
  "amt",
  "as112",
  "benchmarking",
  "discard",
]);

const ALLOWED_PORTS = new Set(["", "80", "443"]);

export function isPublicIpAddress(ip: string): boolean {
  try {
    let parsed = ipaddr.parse(ip);
    if (parsed.kind() === "ipv6") {
      const ipv6 = parsed as ipaddr.IPv6;
      if (ipv6.isIPv4MappedAddress()) {
        parsed = ipv6.toIPv4Address();
      }
    }
    const range = parsed.range();
    return range === "unicast" && !BLOCKED_RANGES.has(range);
  } catch {
    return false;
  }
}

export async function validateAndNormalizeExternalUrl(rawInput: string): Promise<URL> {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new AppError("INVALID_URL", "Invalid URL. Please check the link and try again.", 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError("INVALID_URL", "Invalid URL. Please check the link and try again.", 400);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError(
      "INVALID_URL",
      "Only HTTP and HTTPS links are supported.",
      400
    );
  }

  if (parsed.username || parsed.password) {
    throw new AppError(
      "INVALID_URL",
      "Links containing embedded credentials are not permitted.",
      400
    );
  }

  if (!ALLOWED_PORTS.has(parsed.port)) {
    throw new AppError(
      "SSRF_BLOCKED",
      "Links using non-standard network ports are blocked for security.",
      400
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new AppError(
      "SSRF_BLOCKED",
      "Access to local or internal network addresses is not permitted.",
      400
    );
  }

  if (net.isIP(hostname) !== 0) {
    if (!isPublicIpAddress(hostname)) {
      throw new AppError(
        "SSRF_BLOCKED",
        "Access to private or reserved IP addresses is not permitted.",
        400
      );
    }
    return parsed;
  }

  let records: { address: string; family: number }[];
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new AppError(
      "INVALID_URL",
      "Could not resolve that domain name. Please check the link and try again.",
      400
    );
  }

  if (records.length === 0) {
    throw new AppError("INVALID_URL", "Could not resolve that domain name.", 400);
  }

  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw new AppError(
        "SSRF_BLOCKED",
        "Access to private or internal network addresses is not permitted.",
        400
      );
    }
  }

  return parsed;
}

export interface SafeFetchOptions {
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 20000;
  let currentUrl = (await validateAndNormalizeExternalUrl(rawUrl)).toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error("TIMEOUT")), timeoutMs);

    const onParentAbort = () => controller.abort(options.signal?.reason ?? new Error("CANCELLED"));
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timeoutId);
        throw new AppError("CANCELLED", "Your download was cancelled.", 499);
      }
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: options.method ?? "GET",
        headers: {
          "User-Agent": "RelayMediaUtility/1.0 (+https://localhost)",
          ...options.headers,
        },
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      if (options.signal) options.signal.removeEventListener("abort", onParentAbort);
      if (options.signal?.aborted) {
        throw new AppError("CANCELLED", "Your download was cancelled.", 499);
      }
      if (err instanceof Error && (err.name === "AbortError" || err.message === "TIMEOUT")) {
        throw new AppError("TIMEOUT", "Processing timed out. Please try again.", 504);
      }
      throw new AppError(
        "MEDIA_UNAVAILABLE",
        "Could not reach the media host. Please check the link and try again.",
        502
      );
    }

    clearTimeout(timeoutId);
    if (options.signal) options.signal.removeEventListener("abort", onParentAbort);

    if (response.status >= 300 && response.status < 400) {
      // Drain body to avoid socket leaks
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("location");
      if (!location) {
        throw new AppError("MEDIA_UNAVAILABLE", "Invalid redirect response from host.", 502);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = (await validateAndNormalizeExternalUrl(nextUrl)).toString();
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new AppError("MEDIA_UNAVAILABLE", "Too many redirects while accessing the media URL.", 502);
}
