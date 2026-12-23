import type { MediaTypeKind } from "@shared/types";
import { getDownloadFileUrl } from "@/services/api";

interface InlineMediaPlayerProps {
  jobId: string;
  mediaKind: MediaTypeKind;
  title: string;
}

/** Inline player for completed or ready temporary files stored on the server. */
export function InlineMediaPlayer({ jobId, mediaKind, title }: InlineMediaPlayerProps) {
  const src = getDownloadFileUrl(jobId, true);

  return (
    <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-2">
      {mediaKind === "audio" ? (
        <audio controls preload="metadata" src={src} aria-label={`Play ${title}`} className="w-full" />
      ) : (
        <video
          controls
          preload="metadata"
          src={src}
          aria-label={`Play ${title}`}
          className="max-h-72 w-full rounded-[var(--radius-sm)] bg-black"
        />
      )}
    </div>
  );
}
