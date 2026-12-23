import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Download, Film, Music, RotateCcw, X } from "lucide-react";
import type {
  AudioFormatOption,
  DownloadJob,
  MediaMetadata,
  MediaTypeKind,
  UserPreferences,
  VideoFormatOption,
} from "@shared/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  formatBytes,
  formatDuration,
  formatEta,
  formatSpeed,
  getProcessingStateLabel,
} from "@/lib/format";

interface FormatSelectorPanelProps {
  media: MediaMetadata;
  preferences: UserPreferences;
  activeJob: DownloadJob | null;
  isStarting: boolean;
  onStartDownload: (mediaKind: MediaTypeKind, formatId: string) => void;
  onCancelJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
  onSaveReadyFile: (job: DownloadJob) => void;
}

function pickInitialVideoFormat(
  formats: VideoFormatOption[],
  prefs: UserPreferences
): string {
  if (formats.length === 0) return "";
  const containerFiltered =
    prefs.defaultVideoContainer === "best"
      ? formats
      : formats.filter((f) => f.container === prefs.defaultVideoContainer);
  const pool = containerFiltered.length > 0 ? containerFiltered : formats;

  if (prefs.preferredQuality !== "best") {
    const targetH = Number.parseInt(prefs.preferredQuality, 10);
    const exactOrLower = pool.find((f) => (f.resolutionHeight ?? 0) <= targetH);
    if (exactOrLower) return exactOrLower.id;
  }
  return pool[0].id;
}

function pickInitialAudioFormat(
  formats: AudioFormatOption[],
  prefs: UserPreferences
): string {
  if (formats.length === 0) return "";
  if (prefs.defaultAudioFormat === "original") {
    const orig = formats.find((f) => !f.isTranscoded);
    if (orig) return orig.id;
  }
  const preferred = formats.find((f) => f.container === prefs.defaultAudioFormat);
  return preferred ? preferred.id : formats[0].id;
}

export function FormatSelectorPanel({
  media,
  preferences,
  activeJob,
  isStarting,
  onStartDownload,
  onCancelJob,
  onRetryJob,
  onSaveReadyFile,
}: FormatSelectorPanelProps) {
  const hasVideo = media.videoFormats.length > 0;
  const hasAudio = media.audioFormats.length > 0;

  const initialTab: MediaTypeKind =
    preferences.defaultMediaType === "audio" && hasAudio
      ? "audio"
      : hasVideo
        ? "video"
        : "audio";

  const [selectedTab, setSelectedTab] = useState<MediaTypeKind>(initialTab);
  const [selectedVideoId, setSelectedVideoId] = useState<string>(() =>
    pickInitialVideoFormat(media.videoFormats, preferences)
  );
  const [selectedAudioId, setSelectedAudioId] = useState<string>(() =>
    pickInitialAudioFormat(media.audioFormats, preferences)
  );
  const [showTechnical, setShowTechnical] = useState(false);

  useEffect(() => {
    const nextTab: MediaTypeKind =
      preferences.defaultMediaType === "audio" && media.audioFormats.length > 0
        ? "audio"
        : media.videoFormats.length > 0
          ? "video"
          : "audio";
    setSelectedTab(nextTab);
    setSelectedVideoId(pickInitialVideoFormat(media.videoFormats, preferences));
    setSelectedAudioId(pickInitialAudioFormat(media.audioFormats, preferences));
  }, [media, preferences]);

  const selectedVideo = useMemo(
    () => media.videoFormats.find((f) => f.id === selectedVideoId) ?? media.videoFormats[0] ?? null,
    [media.videoFormats, selectedVideoId]
  );

  const selectedAudio = useMemo(
    () => media.audioFormats.find((f) => f.id === selectedAudioId) ?? media.audioFormats[0] ?? null,
    [media.audioFormats, selectedAudioId]
  );

  const isJobRunning = Boolean(
    activeJob &&
      (activeJob.status === "queued" ||
        activeJob.status === "preparing_media" ||
        activeJob.status === "processing" ||
        activeJob.status === "browser_saving" ||
        activeJob.status === "downloading")
  );

  const currentFormatId = selectedTab === "video" ? selectedVideo?.id : selectedAudio?.id;

  const actionButtonText = useMemo(() => {
    if (selectedTab === "video" && selectedVideo) {
      return `Download ${selectedVideo.container.toUpperCase()} (${selectedVideo.label})`;
    }
    if (selectedTab === "audio" && selectedAudio) {
      return `Download ${selectedAudio.label}`;
    }
    return "Download media";
  }, [selectedAudio, selectedTab, selectedVideo]);

  return (
    <section
      aria-label="Format and quality selection"
      className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--background)] p-4 sm:p-5"
    >
      <Tabs
        value={selectedTab}
        onValueChange={(v) => setSelectedTab(v as MediaTypeKind)}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList>
            <TabsTrigger value="video" disabled={!hasVideo}>
              <Film className="size-4" aria-hidden="true" />
              <span>Video</span>
            </TabsTrigger>
            <TabsTrigger value="audio" disabled={!hasAudio}>
              <Music className="size-4" aria-hidden="true" />
              <span>Audio</span>
            </TabsTrigger>
          </TabsList>

          <button
            type="button"
            onClick={() => setShowTechnical((prev) => !prev)}
            aria-expanded={showTechnical}
            className="inline-flex min-h-9 items-center gap-1 rounded-[var(--radius-sm)] px-2.5 text-xs font-medium text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
          >
            <span>{showTechnical ? "Hide technical details" : "Technical details"}</span>
            {showTechnical ? (
              <ChevronUp className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3.5" aria-hidden="true" />
            )}
          </button>
        </div>

        <TabsContent value="video">
          {selectedVideo ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="video-quality-select"
                  className="text-xs font-medium text-[var(--muted-foreground)]"
                >
                  Video quality and format
                </label>
                <Select value={selectedVideo.id} onValueChange={setSelectedVideoId}>
                  <SelectTrigger id="video-quality-select">
                    <SelectValue placeholder="Choose video quality" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {media.videoFormats.map((fmt) => {
                        const sizeText = fmt.filesizeBytes
                          ? `${fmt.filesizeEstimated ? "~" : ""}${formatBytes(fmt.filesizeBytes)}`
                          : "Size unknown";
                        return (
                          <SelectItem key={fmt.id} value={fmt.id}>
                            {`${fmt.label} · ${fmt.container.toUpperCase()} · ${sizeText}`}
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <dl className="grid grid-cols-2 gap-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-[var(--muted-foreground)]">Resolution</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {selectedVideo.label}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Format</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)]">
                    {selectedVideo.container.toUpperCase()}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Estimated size</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {selectedVideo.filesizeBytes
                      ? `${selectedVideo.filesizeEstimated ? "~" : ""}${formatBytes(
                          selectedVideo.filesizeBytes
                        )}`
                      : "Unknown until download"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Frame rate</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {selectedVideo.fps ? `${selectedVideo.fps} FPS` : "Not reported"}
                  </dd>
                </div>

                {showTechnical ? (
                  <>
                    <div>
                      <dt className="text-[var(--muted-foreground)]">Video codec</dt>
                      <dd className="mt-0.5 font-mono-data text-[var(--foreground)]">
                        {selectedVideo.videoCodec || "Not reported"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--muted-foreground)]">Audio codec</dt>
                      <dd className="mt-0.5 font-mono-data text-[var(--foreground)]">
                        {selectedVideo.audioCodec || (selectedVideo.hasAudio ? "Included" : "None")}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--muted-foreground)]">Dimensions</dt>
                      <dd className="mt-0.5 font-mono-data text-[var(--foreground)]">
                        {selectedVideo.width && selectedVideo.height
                          ? `${selectedVideo.width}x${selectedVideo.height}`
                          : "Not reported"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--muted-foreground)]">Stream mode</dt>
                      <dd className="mt-0.5 text-[var(--foreground)]">
                        {selectedVideo.requiresMerge ? "Merged video + audio" : "Single stream"}
                      </dd>
                    </div>
                  </>
                ) : null}
              </dl>
            </div>
          ) : (
            <p className="text-sm text-[var(--muted-foreground)]">
              No video formats are available for this source. Switch to the Audio tab if available.
            </p>
          )}
        </TabsContent>

        <TabsContent value="audio">
          {selectedAudio ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="audio-quality-select"
                  className="text-xs font-medium text-[var(--muted-foreground)]"
                >
                  Audio format and quality
                </label>
                <Select value={selectedAudio.id} onValueChange={setSelectedAudioId}>
                  <SelectTrigger id="audio-quality-select">
                    <SelectValue placeholder="Choose audio format" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {media.audioFormats.map((fmt) => {
                        const sizeText = fmt.filesizeBytes
                          ? `${fmt.filesizeEstimated ? "~" : ""}${formatBytes(fmt.filesizeBytes)}`
                          : "Size unknown";
                        return (
                          <SelectItem key={fmt.id} value={fmt.id}>
                            {`${fmt.label} · ${sizeText}`}
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <dl className="grid grid-cols-2 gap-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-[var(--muted-foreground)]">Format</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)]">
                    {selectedAudio.container.toUpperCase()}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Bitrate</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {selectedAudio.bitrateKbps
                      ? `${selectedAudio.bitrateKbps} kbps`
                      : "Source variable"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Duration</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {media.durationSeconds ? formatDuration(media.durationSeconds) : "Not reported"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Estimated size</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {selectedAudio.filesizeBytes
                      ? `${selectedAudio.filesizeEstimated ? "~" : ""}${formatBytes(
                          selectedAudio.filesizeBytes
                        )}`
                      : "Unknown until download"}
                  </dd>
                </div>

                {showTechnical ? (
                  <>
                    <div>
                      <dt className="text-[var(--muted-foreground)]">Codec</dt>
                      <dd className="mt-0.5 font-mono-data text-[var(--foreground)]">
                        {selectedAudio.codec || "Not reported"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[var(--muted-foreground)]">Processing</dt>
                      <dd className="mt-0.5 text-[var(--foreground)]">
                        {selectedAudio.isTranscoded ? "FFmpeg transcode" : "Original stream"}
                      </dd>
                    </div>
                    {media.creator ? (
                      <div className="col-span-2">
                        <dt className="text-[var(--muted-foreground)]">Artist / creator</dt>
                        <dd className="mt-0.5 truncate text-[var(--foreground)]">{media.creator}</dd>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </dl>
            </div>
          ) : (
            <p className="text-sm text-[var(--muted-foreground)]">
              Audio extraction is not available for this source.
            </p>
          )}
        </TabsContent>
      </Tabs>

      <div className="mt-5 flex flex-col gap-3 border-t border-[var(--border)] pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            disabled={!currentFormatId || isStarting || isJobRunning}
            onClick={() => {
              if (currentFormatId) onStartDownload(selectedTab, currentFormatId);
            }}
            className="w-full sm:w-auto"
          >
            <Download className="size-4" aria-hidden="true" />
            <span>{isStarting ? "Starting..." : actionButtonText}</span>
          </Button>

          {activeJob && isJobRunning ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => onCancelJob(activeJob.id)}
              className="w-full sm:w-auto"
            >
              <X className="size-4" aria-hidden="true" />
              <span>Cancel</span>
            </Button>
          ) : null}

          {activeJob &&
          (activeJob.status === "download_ready" || activeJob.status === "completed") &&
          activeJob.fileAvailable ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => onSaveReadyFile(activeJob)}
              className="w-full sm:w-auto"
            >
              <Download className="size-4" aria-hidden="true" />
              <span>Save file ({formatBytes(activeJob.fileSizeBytes)})</span>
            </Button>
          ) : null}
        </div>

        {activeJob ? (
          <div
            aria-live="polite"
            className="flex flex-col gap-2 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-[var(--foreground)]">
                {getProcessingStateLabel(activeJob.status)}
              </span>
              <span className="font-mono-data text-[var(--muted-foreground)]">
                {activeJob.progressPercent !== null
                  ? `${activeJob.progressPercent}%`
                  : activeJob.status === "completed"
                    ? "100%"
                    : activeJob.status === "download_ready"
                      ? "Ready to save"
                      : "In progress"}
                {activeJob.downloadedBytes > 0
                  ? ` · ${formatBytes(activeJob.downloadedBytes)}${
                      activeJob.totalBytes ? ` / ${formatBytes(activeJob.totalBytes)}` : ""
                    }`
                  : ""}
                {activeJob.speedBytesPerSec
                  ? ` · ${formatSpeed(activeJob.speedBytesPerSec)}`
                  : ""}
                {activeJob.etaSeconds !== null && activeJob.etaSeconds > 0
                  ? ` · ${formatEta(activeJob.etaSeconds)}`
                  : ""}
              </span>
            </div>

            {activeJob.status === "queued" ||
            activeJob.status === "preparing_media" ||
            activeJob.status === "processing" ||
            activeJob.status === "browser_saving" ||
            activeJob.status === "downloading" ? (
              <Progress value={activeJob.progressPercent} aria-label="Download progress" />
            ) : null}

            {activeJob.status === "failed" || activeJob.status === "cancelled" ? (
              <Alert variant={activeJob.status === "failed" ? "destructive" : "default"}>
                <AlertTitle>
                  {activeJob.status === "failed" ? "Download failed" : "Download cancelled"}
                </AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{activeJob.errorMessage || "Processing stopped."}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onRetryJob(activeJob.id)}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    <span>Retry</span>
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
