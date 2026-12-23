import type { FilenameConvention } from "../../shared/types.js";

const ALLOWED_EXTENSIONS = new Set([
  "mp4",
  "webm",
  "mov",
  "m4v",
  "mp3",
  "m4a",
  "wav",
  "aac",
  "ogg",
  "opus",
  "flac",
]);

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function assertSafeExtension(ext: string): string {
  const clean = ext.toLowerCase().replace(/^\./, "").trim();
  if (!ALLOWED_EXTENSIONS.has(clean)) {
    throw new Error(`Disallowed media extension: ${clean}`);
  }
  return clean;
}

export function sanitizeFilenameSegment(input: string, maxLength = 80): string {
  const withoutControls = Array.from(input.normalize("NFKD"))
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join("");
  const normalized = withoutControls
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");

  const truncated = normalized.slice(0, maxLength).trim();
  if (!truncated || WINDOWS_RESERVED.test(truncated)) {
    return "media";
  }
  return truncated;
}

export function buildDownloadFilename(params: {
  title: string;
  creator: string | null;
  qualityLabel: string;
  extension: string;
  convention: FilenameConvention;
}): string {
  const safeExt = assertSafeExtension(params.extension);
  const safeTitle = sanitizeFilenameSegment(params.title, 76);
  const safeQuality = sanitizeFilenameSegment(params.qualityLabel, 24);
  const safeCreator = params.creator
    ? sanitizeFilenameSegment(params.creator, 36)
    : "";

  let base = safeTitle;
  if (params.convention === "title_quality" && safeQuality) {
    base = `${safeTitle} [${safeQuality}]`;
  } else if (params.convention === "title_creator" && safeCreator) {
    base = `${safeTitle} - ${safeCreator}`;
  }

  return `${base}.${safeExt}`;
}

export function dedupeDownloadFilename(
  desiredFilename: string,
  existingFilenames: Iterable<string>
): string {
  const used = new Set(Array.from(existingFilenames, (n) => n.toLowerCase()));
  if (!used.has(desiredFilename.toLowerCase())) {
    return desiredFilename;
  }

  const lastDot = desiredFilename.lastIndexOf(".");
  const stem = lastDot > 0 ? desiredFilename.slice(0, lastDot) : desiredFilename;
  const ext = lastDot > 0 ? desiredFilename.slice(lastDot) : "";

  let counter = 2;
  while (counter < 1000) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!used.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter++;
  }
  return `${stem} (${Date.now()})${ext}`;
}

export function formatContentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
