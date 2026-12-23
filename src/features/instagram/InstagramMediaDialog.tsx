import { useEffect, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import type { InstagramMediaItem } from "@shared/types";
import { MediaThumbnail } from "@/components/MediaThumbnail";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { formatTimestamp } from "@/lib/format";
import { ApiClientError, fetchInstagramMedia } from "@/services/api";

interface InstagramMediaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  username: string | null;
  onSelectPermalink: (permalink: string) => void;
  onOpenImport: () => void;
}

export function InstagramMediaDialog({
  open,
  onOpenChange,
  username,
  onSelectPermalink,
  onOpenImport,
}: InstagramMediaDialogProps) {
  const [items, setItems] = useState<InstagramMediaItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadMedia = async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const list = await fetchInstagramMedia();
      setItems(list);
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : "Could not load media from Instagram Graph API."
      );
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (open) {
      void loadMedia();
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            Connected Instagram Media{username ? ` (@${username})` : ""}
          </DialogTitle>
          <DialogDescription>
            Select a video or reel from your connected Professional account to inspect and download authorized media.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex justify-end">
            <Button type="button" size="sm" variant="outline" disabled={isLoading} onClick={loadMedia}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Refresh</span>
            </Button>
          </div>

          {errorMessage ? (
            <Alert variant="destructive">
              <AlertTitle>Unable to fetch account media</AlertTitle>
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : isLoading ? (
            <div className="flex flex-col gap-3" aria-busy="true">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : items.length === 0 ? (
            <EmptyState
              title="No media returned"
              description="Your connected Instagram Professional account returned no recent posts, or you can import media from an official export."
              action={
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenImport();
                  }}
                >
                  Import exported media
                </Button>
              }
            />
          ) : (
            <div className="divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)]">
              {items.map((item) => {
                const label = item.caption?.split(/\r?\n/)[0]?.trim() || `Post (${item.id})`;
                return (
                  <div
                    key={item.id}
                    className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="w-20 shrink-0">
                        <MediaThumbnail
                          src={item.thumbnailUrl}
                          alt={label}
                          mediaKind={item.hasDownloadableVideo ? "video" : "audio"}
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="neutral">{item.mediaType}</Badge>
                          {item.mediaType !== "IMAGE" && !item.hasDownloadableVideo ? (
                            <Badge variant="warning">URL omitted by Meta</Badge>
                          ) : null}
                        </div>
                        <p className="mt-1 truncate text-sm font-medium text-[var(--foreground)]">
                          {label}
                        </p>
                        <p className="text-xs text-[var(--muted-foreground)]">
                          {item.timestamp ? formatTimestamp(item.timestamp) : ""}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {item.hasDownloadableVideo ? (
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => {
                            onOpenChange(false);
                            onSelectPermalink(item.permalink);
                          }}
                        >
                          Select
                        </Button>
                      ) : (
                        <Button type="button" size="sm" variant="outline" asChild>
                          <a href={item.permalink} target="_blank" rel="noopener noreferrer">
                            <span>View</span>
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                          </a>
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
