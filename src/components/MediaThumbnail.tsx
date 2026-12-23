import { useState } from "react";
import { Film, Music } from "lucide-react";
import { cn } from "@/lib/utils";

interface MediaThumbnailProps {
  src: string | null;
  alt: string;
  mediaKind?: "video" | "audio" | "video+audio";
  className?: string;
  priority?: boolean;
}

export function MediaThumbnail({
  src,
  alt,
  mediaKind = "video",
  className,
  priority = false,
}: MediaThumbnailProps) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div
        className={cn(
          "flex aspect-video w-full items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] text-[var(--muted-foreground)]",
          className
        )}
        aria-label={alt}
      >
        {mediaKind === "audio" ? (
          <Music className="size-5" aria-hidden="true" />
        ) : (
          <Film className="size-5" aria-hidden="true" />
        )}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      width={320}
      height={180}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : "auto"}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={cn(
        "aspect-video w-full rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] object-cover",
        className
      )}
    />
  );
}
