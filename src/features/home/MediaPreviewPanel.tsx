import { Clock, ExternalLink, User } from "lucide-react";
import type { MediaMetadata, ResolvedMediaReference } from "@shared/types";
import { MediaThumbnail } from "@/components/MediaThumbnail";
import { Badge } from "@/components/ui/badge";
import { formatDuration } from "@/lib/format";

interface MediaPreviewPanelProps {
  media: MediaMetadata;
  resolution?: ResolvedMediaReference | null;
  downloadPermitted?: boolean;
}

export function MediaPreviewPanel({
  media,
  resolution,
  downloadPermitted = true,
}: MediaPreviewPanelProps) {
  const hasFormats = media.videoFormats.length > 0 || media.audioFormats.length > 0;
  const isDownloadable = downloadPermitted && hasFormats;
  const mediaTypeLabel =
    media.mediaType === "video+audio"
      ? "Video and audio"
      : media.mediaType === "video"
        ? "Video"
        : "Audio";

  return (
    <section
      aria-label="Media preview"
      className="flex flex-col gap-4 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:flex-row sm:items-start sm:gap-5 sm:p-5"
    >
      <div className="w-full shrink-0 sm:w-52">
        <MediaThumbnail
          src={media.thumbnailUrl}
          alt={media.title}
          mediaKind={media.mediaType}
          priority
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="neutral">{media.providerName}</Badge>
          <Badge variant="neutral">{mediaTypeLabel}</Badge>
          <Badge variant={isDownloadable ? "success" : "warning"}>
            {isDownloadable ? "Download available" : "Preview only"}
          </Badge>
        </div>

        <h2 className="text-base font-semibold leading-snug text-[var(--foreground)] sm:text-lg">
          {media.title}
        </h2>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--muted-foreground)]">
          {media.creator ? (
            <span className="inline-flex items-center gap-1.5">
              <User className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{media.creator}</span>
            </span>
          ) : null}

          {media.durationSeconds !== null ? (
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              <Clock className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{formatDuration(media.durationSeconds)}</span>
            </span>
          ) : null}

          <a
            href={media.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-[var(--foreground)] underline decoration-[var(--border)] underline-offset-4 hover:decoration-[var(--foreground)]"
          >
            <span>Open source</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </div>

        {resolution &&
        (resolution.redirected || resolution.canonicalUrl !== resolution.normalizedUrl) ? (
          <p className="truncate font-mono-data text-xs text-[var(--muted-foreground)]">
            Resolved canonical URL: {resolution.canonicalUrl}
          </p>
        ) : null}
      </div>
    </section>
  );
}
