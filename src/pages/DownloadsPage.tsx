import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Download, Play, RotateCcw, Search, Trash2, X } from "lucide-react";
import type { DownloadJob } from "@shared/types";
import { InlineMediaPlayer } from "@/components/InlineMediaPlayer";
import { MediaThumbnail } from "@/components/MediaThumbnail";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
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
import {
  formatBytes,
  formatDuration,
  formatEta,
  formatSpeed,
  formatTimestamp,
  getProcessingStateLabel,
} from "@/lib/format";
import { toast } from "sonner";

type DownloadsMediaFilter = "all" | "video" | "audio";
type DownloadsSort = "date_desc" | "date_asc" | "name_asc" | "size_desc";

function isActiveStatus(status: DownloadJob["status"]) {
  return (
    status === "queued" ||
    status === "preparing_media" ||
    status === "processing" ||
    status === "download_ready" ||
    status === "browser_saving" ||
    status === "downloading"
  );
}

export function DownloadsPage() {
  const {
    jobs,
    isLoadingJobs,
    jobsError,
    refreshJobs,
    cancelJob,
    retryJob,
    removeJob,
    triggerBrowserSave,
  } = useApp();

  const [playingId, setPlayingId] = useState<string | null>(null);
  const [mediaFilter, setMediaFilter] = useState<DownloadsMediaFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<DownloadsSort>("date_desc");

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = jobs.filter((job) => {
      if (mediaFilter === "video" && job.mediaKind !== "video") return false;
      if (mediaFilter === "audio" && job.mediaKind !== "audio") return false;
      if (q) {
        const hay =
          `${job.title} ${job.outputFilename} ${job.providerName} ${job.container}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === "name_asc") return a.title.localeCompare(b.title);
      if (sortBy === "size_desc") return (b.fileSizeBytes ?? 0) - (a.fileSizeBytes ?? 0);
      const tA = new Date(a.completedAt || a.createdAt).getTime();
      const tB = new Date(b.completedAt || b.createdAt).getTime();
      return sortBy === "date_asc" ? tA - tB : tB - tA;
    });
  }, [jobs, mediaFilter, searchQuery, sortBy]);

  const activeJobs = filteredJobs.filter((j) => isActiveStatus(j.status));
  const completedJobs = filteredJobs.filter((j) => j.status === "completed");
  const failedJobs = filteredJobs.filter(
    (j) => j.status === "failed" || j.status === "cancelled"
  );

  const handleCancel = async (id: string) => {
    try {
      await cancelJob(id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not cancel download.");
    }
  };

  const handleRetry = async (id: string) => {
    try {
      await retryJob(id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not retry download.");
    }
  };

  const handleRemove = async (id: string) => {
    try {
      if (playingId === id) setPlayingId(null);
      await removeJob(id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove download.");
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[var(--foreground)] sm:text-2xl">
            Downloads
          </h1>
          <p className="mt-1 text-sm text-[var(--muted-foreground)]">
            Track active downloads, play or save completed files, and retry failed tasks.
          </p>
        </div>
      </div>

      {jobsError ? (
        <Alert variant="destructive">
          <AlertTitle>Could not load downloads</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{jobsError}</span>
            <Button type="button" size="sm" variant="outline" onClick={() => refreshJobs()}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {isLoadingJobs ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading downloads">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : jobs.length === 0 ? (
        <EmptyState
          icon={<Download className="size-5" aria-hidden="true" />}
          title="No downloads yet"
          description="Inspect a supported URL on Home and select a video or audio format to start a download."
          action={
            <Button asChild>
              <Link to="/">Paste a URL</Link>
            </Button>
          }
        />
      ) : (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <Tabs
              value={mediaFilter}
              onValueChange={(v) => setMediaFilter(v as DownloadsMediaFilter)}
            >
              <TabsList>
                <TabsTrigger value="all">All</TabsTrigger>
                <TabsTrigger value="video">Videos</TabsTrigger>
                <TabsTrigger value="audio">Audio</TabsTrigger>
              </TabsList>
            </Tabs>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1 sm:w-56">
                <label htmlFor="downloads-search" className="sr-only">
                  Search downloads
                </label>
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--muted-foreground)]"
                  aria-hidden="true"
                />
                <input
                  id="downloads-search"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search title or filename..."
                  className="min-h-11 w-full rounded-[var(--radius-sm)] border border-[var(--control-border)] bg-[var(--background)] pl-9 pr-3 text-sm text-[var(--foreground)] placeholder:text-[var(--muted-foreground)]"
                />
              </div>

              <div className="sm:w-44">
                <label htmlFor="downloads-sort" className="sr-only">
                  Sort downloads
                </label>
                <Select value={sortBy} onValueChange={(v) => setSortBy(v as DownloadsSort)}>
                  <SelectTrigger id="downloads-sort">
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

          {filteredJobs.length === 0 ? (
            <EmptyState
              title="No matching downloads"
              description="Try clearing your search query or switching the media filter."
              action={
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setMediaFilter("all");
                    setSearchQuery("");
                  }}
                >
                  Reset filters
                </Button>
              }
            />
          ) : (
            <div className="flex flex-col gap-8">
              {activeJobs.length > 0 ? (
                <section aria-labelledby="active-downloads-heading" className="flex flex-col gap-3">
                  <h2
                    id="active-downloads-heading"
                    className="text-sm font-semibold text-[var(--foreground)]"
                  >
                    Active ({activeJobs.length})
                  </h2>
                  <div className="divide-y divide-[var(--border)] rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--background)]">
                    {activeJobs.map((job) => {
                      const isPlaying = playingId === job.id;
                      return (
                        <div key={job.id} className="flex flex-col gap-3 p-4">
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
                            <div className="w-full shrink-0 sm:w-32">
                              <MediaThumbnail
                                src={job.thumbnailUrl}
                                alt={job.title}
                                mediaKind={job.mediaKind}
                              />
                            </div>

                            <div className="flex min-w-0 flex-1 flex-col gap-2">
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <h3 className="truncate text-sm font-medium text-[var(--foreground)]">
                                    {job.title}
                                  </h3>
                                  <p className="mt-0.5 text-xs text-[var(--muted-foreground)] tabular-nums">
                                    {job.providerName} · {job.formatLabel}
                                    {job.durationSeconds
                                      ? ` · ${formatDuration(job.durationSeconds)}`
                                      : ""}
                                  </p>
                                </div>
                                <Badge variant={job.status === "download_ready" ? "success" : "neutral"}>
                                  {getProcessingStateLabel(job.status)}
                                </Badge>
                              </div>

                              <Progress
                                value={job.progressPercent}
                                aria-label={`Progress for ${job.title}`}
                              />

                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted-foreground)]">
                                <span className="font-mono-data">
                                  {job.progressPercent !== null
                                    ? `${job.progressPercent}%`
                                    : getProcessingStateLabel(job.status)}
                                  {job.downloadedBytes > 0
                                    ? ` · ${formatBytes(job.downloadedBytes)}${
                                        job.totalBytes ? ` / ${formatBytes(job.totalBytes)}` : ""
                                      }`
                                    : ""}
                                  {job.speedBytesPerSec ? ` · ${formatSpeed(job.speedBytesPerSec)}` : ""}
                                  {job.etaSeconds ? ` · ${formatEta(job.etaSeconds)}` : ""}
                                </span>

                                <div className="flex flex-wrap items-center gap-2">
                                  {job.status === "download_ready" && job.fileAvailable ? (
                                    <>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        onClick={() => setPlayingId(isPlaying ? null : job.id)}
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
                                        onClick={() => triggerBrowserSave(job)}
                                      >
                                        <Download className="size-3.5" aria-hidden="true" />
                                        <span>Save file</span>
                                      </Button>
                                    </>
                                  ) : null}
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => handleCancel(job.id)}
                                  >
                                    <X className="size-3.5" aria-hidden="true" />
                                    <span>Cancel</span>
                                  </Button>
                                </div>
                              </div>
                            </div>
                          </div>

                          {isPlaying && job.status === "download_ready" && job.fileAvailable ? (
                            <InlineMediaPlayer
                              jobId={job.id}
                              mediaKind={job.mediaKind}
                              title={job.title}
                            />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {completedJobs.length > 0 ? (
                <section
                  aria-labelledby="completed-downloads-heading"
                  className="flex flex-col gap-3"
                >
                  <h2
                    id="completed-downloads-heading"
                    className="text-sm font-semibold text-[var(--foreground)]"
                  >
                    Completed ({completedJobs.length})
                  </h2>
                  <div className="divide-y divide-[var(--border)] rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--background)]">
                    {completedJobs.map((job) => {
                      const isPlaying = playingId === job.id;
                      return (
                        <div key={job.id} className="flex flex-col gap-3 p-4">
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="flex min-w-0 items-center gap-3.5">
                              <div className="w-24 shrink-0">
                                <MediaThumbnail
                                  src={job.thumbnailUrl}
                                  alt={job.title}
                                  mediaKind={job.mediaKind}
                                />
                              </div>
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <h3 className="truncate text-sm font-medium text-[var(--foreground)]">
                                    {job.title}
                                  </h3>
                                  <Badge variant="success">Completed</Badge>
                                </div>
                                <p className="mt-0.5 text-xs text-[var(--muted-foreground)] tabular-nums">
                                  {job.providerName} · {job.container.toUpperCase()} · {job.qualityLabel}
                                  {job.durationSeconds ? ` · ${formatDuration(job.durationSeconds)}` : ""}
                                  {job.fileSizeBytes ? ` · ${formatBytes(job.fileSizeBytes)}` : ""}
                                  {job.completedAt ? ` · ${formatTimestamp(job.completedAt)}` : ""}
                                </p>
                                <p className="mt-0.5 truncate font-mono-data text-xs text-[var(--muted-foreground)]">
                                  {job.outputFilename}
                                </p>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                              {job.fileAvailable ? (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setPlayingId(isPlaying ? null : job.id)}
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
                                    onClick={() => triggerBrowserSave(job)}
                                  >
                                    <Download className="size-3.5" aria-hidden="true" />
                                    <span>Download again</span>
                                  </Button>
                                </>
                              ) : (
                                <Button type="button" size="sm" variant="outline" disabled>
                                  <span>Temp file expired</span>
                                </Button>
                              )}

                              <AlertDialog>
                                <AlertDialogTrigger asChild>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    aria-label={`Remove ${job.title} from history`}
                                  >
                                    <Trash2 className="size-4" aria-hidden="true" />
                                  </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent>
                                  <AlertDialogHeader>
                                    <AlertDialogTitle>Remove download?</AlertDialogTitle>
                                    <AlertDialogDescription>
                                      This removes &ldquo;{job.outputFilename}&rdquo; from Downloads and Library and deletes its temporary server file if still cached.
                                    </AlertDialogDescription>
                                  </AlertDialogHeader>
                                  <AlertDialogFooter>
                                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                                    <AlertDialogAction onClick={() => void handleRemove(job.id)}>
                                      Remove
                                    </AlertDialogAction>
                                  </AlertDialogFooter>
                                </AlertDialogContent>
                              </AlertDialog>
                            </div>
                          </div>

                          {isPlaying && job.fileAvailable ? (
                            <InlineMediaPlayer
                              jobId={job.id}
                              mediaKind={job.mediaKind}
                              title={job.title}
                            />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {failedJobs.length > 0 ? (
                <section aria-labelledby="failed-downloads-heading" className="flex flex-col gap-3">
                  <h2
                    id="failed-downloads-heading"
                    className="text-sm font-semibold text-[var(--foreground)]"
                  >
                    Failed and cancelled ({failedJobs.length})
                  </h2>
                  <div className="divide-y divide-[var(--border)] rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--background)]">
                    {failedJobs.map((job) => (
                      <div
                        key={job.id}
                        className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="truncate text-sm font-medium text-[var(--foreground)]">
                              {job.title}
                            </h3>
                            <Badge variant={job.status === "failed" ? "destructive" : "neutral"}>
                              {getProcessingStateLabel(job.status)}
                            </Badge>
                          </div>
                          <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                            {job.errorMessage || "Processing stopped before completion."}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 sm:shrink-0">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => handleRetry(job.id)}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                            <span>Retry</span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-label={`Remove ${job.title}`}
                            onClick={() => handleRemove(job.id)}
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
