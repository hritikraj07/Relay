import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Download, ExternalLink, FileUp, FolderOpen, Play, Search, Trash2, X } from "lucide-react";
import { InlineMediaPlayer } from "@/components/InlineMediaPlayer";
import { MediaThumbnail } from "@/components/MediaThumbnail";
import { ImportExportDialog } from "@/features/library/ImportExportDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useApp } from "@/context/AppContext";
import { formatBytes, formatDuration, formatTimestamp } from "@/lib/format";

type LibraryFilter = "all" | "video" | "audio" | "recent";
type LibrarySort = "date_desc" | "date_asc" | "name_asc" | "size_desc";

export function LibraryPage() {
  const { jobs, isLoadingJobs, jobsError, removeJob, triggerBrowserSave, mergeImportedJobs } =
    useApp();
  const [filter, setFilter] = useState<LibraryFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<LibrarySort>("date_desc");
  const [importOpen, setImportOpen] = useState(false);
  const [playingId, setPlayingId] = useState<string | null>(null);

  const libraryItems = useMemo(
    () => jobs.filter((j) => j.status === "completed" || j.status === "download_ready"),
    [jobs]
  );

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const recentCutoff = Date.now() - 24 * 60 * 60 * 1000;

    const list = libraryItems.filter((item) => {
      if (filter === "video" && item.mediaKind !== "video") return false;
      if (filter === "audio" && item.mediaKind !== "audio") return false;
      if (filter === "recent") {
        const ts = new Date(item.completedAt || item.createdAt).getTime();
        if (ts < recentCutoff) return false;
      }
      if (q) {
        const haystack = `${item.title} ${item.creator ?? ""} ${item.providerName} ${item.container}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === "name_asc") return a.title.localeCompare(b.title);
      if (sortBy === "size_desc") return (b.fileSizeBytes ?? 0) - (a.fileSizeBytes ?? 0);
      const timeA = new Date(a.completedAt || a.createdAt).getTime();
      const timeB = new Date(b.completedAt || b.createdAt).getTime();
      return sortBy === "date_asc" ? timeA - timeB : timeB - timeA;
    });
  }, [filter, libraryItems, searchQuery, sortBy]);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[var(--foreground)] sm:text-2xl">
            Library
          </h1>
          <p className="mt-1 text-sm text-[var(--muted-foreground)]">
            Browse, search, and import your downloaded or exported media.
          </p>
        </div>

        <Button type="button" variant="outline" onClick={() => setImportOpen(true)}>
          <FileUp className="size-4" aria-hidden="true" />
          <span>Import exported media</span>
        </Button>
      </div>

      <Alert>
        <AlertTitle>How browser downloads are stored</AlertTitle>
        <AlertDescription>
          Files are saved to your browser&apos;s default Downloads folder. Web applications cannot read arbitrary local device folders without permission, so this library keeps your download history and lets you re-download temporary server files before scheduled cleanup.
        </AlertDescription>
      </Alert>

      {jobsError ? (
        <Alert variant="destructive">
          <AlertTitle>Could not load library</AlertTitle>
          <AlertDescription>{jobsError}</AlertDescription>
        </Alert>
      ) : null}

      {isLoadingJobs ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading library">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : libraryItems.length === 0 ? (
        <EmptyState
          icon={<FolderOpen className="size-5" aria-hidden="true" />}
          title="Your library is empty"
          description="Completed downloads appear here with searchable metadata, formats, and file sizes."
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button asChild>
                <Link to="/">Download media</Link>
              </Button>
              <Button type="button" variant="outline" onClick={() => setImportOpen(true)}>
                <FileUp className="size-4" aria-hidden="true" />
                <span>Import exported media</span>
              </Button>
            </div>
          }
        />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <Tabs value={filter} onValueChange={(v) => setFilter(v as LibraryFilter)}>
              <TabsList>
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="video">Videos</TabsTrigger>
                <TabsTrigger value="audio">Audio</TabsTrigger>
                <TabsTrigger value="recent">Recent</TabsTrigger>
              </TabsList>
            </Tabs>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1 sm:w-56">
                <label htmlFor="library-search" className="sr-only">
                  Search library
                </label>
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--muted-foreground)]"
                  aria-hidden="true"
                />
                <input
                  id="library-search"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title or source..."
                  className="min-h-11 w-full rounded-[var(--radius-sm)] border border-[var(--control-border)] bg-[var(--background)] pl-9 pr-3 text-sm text-[var(--foreground)] placeholder:text-[var(--muted-foreground)]"
                />
              </div>

              <div className="sm:w-44">
                <label htmlFor="library-sort" className="sr-only">
                  Sort library
                </label>
                <Select value={sortBy} onValueChange={(v) => setSortBy(v as LibrarySort)}>
                  <SelectTrigger id="library-sort">
                    <SelectValue placeholder="Sort by" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="date_desc">Date (newest)</SelectItem>
                      <SelectItem value="date_asc">Date (oldest)</SelectItem>
                      <SelectItem value="name_asc">Name (A-Z)</SelectItem>
                      <SelectItem value="size_desc">File size (largest)</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          {filteredItems.length === 0 ? (
            <EmptyState
              title="No matching items"
              description="Try adjusting your search query or filter tab."
              action={
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setFilter("all");
                    setSearchQuery("");
                  }}
                >
                  Reset filters
                </Button>
              }
            />
          ) : (
            <div className="divide-y divide-[var(--border)] rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--background)]">
              {filteredItems.map((item) => {
                const isPlaying = playingId === item.id;
                return (
                  <div key={item.id} className="flex flex-col gap-3 p-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex min-w-0 items-center gap-3.5">
                        <div className="w-24 shrink-0">
                          <MediaThumbnail
                            src={item.thumbnailUrl}
                            alt={item.title}
                            mediaKind={item.mediaKind}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h2 className="truncate text-sm font-medium text-[var(--foreground)]">
                              {item.title}
                            </h2>
                            <Badge variant="neutral">{item.container.toUpperCase()}</Badge>
                          </div>
                          <p className="mt-1 text-xs text-[var(--muted-foreground)] tabular-nums">
                            {item.providerName}
                            {item.creator ? ` · ${item.creator}` : ""}
                            {item.durationSeconds ? ` · ${formatDuration(item.durationSeconds)}` : ""}
                            {item.fileSizeBytes ? ` · ${formatBytes(item.fileSizeBytes)}` : ""}
                            {item.completedAt ? ` · ${formatTimestamp(item.completedAt)}` : ""}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                        {item.fileAvailable ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => setPlayingId(isPlaying ? null : item.id)}
                            >
                              {isPlaying ? (
                                <>
                                  <X className="size-3.5" aria-hidden="true" />
                                  <span>Close</span>
                                </>
                              ) : (
                                <>
                                  <Play className="size-3.5" aria-hidden="true" />
                                  <span>Play</span>
                                </>
                              )}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => triggerBrowserSave(item)}
                            >
                              <Download className="size-3.5" aria-hidden="true" />
                              <span>Download</span>
                            </Button>
                          </>
                        ) : (
                          <Button type="button" size="sm" variant="outline" asChild>
                            <a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">
                              <span>Source</span>
                              <ExternalLink className="size-3.5" aria-hidden="true" />
                            </a>
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`Delete ${item.title} from library`}
                          onClick={() => {
                            if (isPlaying) setPlayingId(null);
                            void removeJob(item.id);
                          }}
                        >
                          <Trash2 className="size-4" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>

                    {isPlaying && item.fileAvailable ? (
                      <InlineMediaPlayer
                        jobId={item.id}
                        mediaKind={item.mediaKind}
                        title={item.title}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <ImportExportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={mergeImportedJobs}
      />
    </div>
  );
}
