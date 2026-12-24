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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  formatBytes,
  formatDuration,
  formatEta,
  formatSpeed,
  getProcessingStateLabel,
} from "@/lib/format";
import { cn } from "@/lib/utils";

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

function formatContainerLabel(container: string): string {
  if (container === "webm") return "WebM";
  if (container === "original") return "Original";
  if (container === "unknown") return "Auto";
  return container.toUpperCase();
}

function getFormatSizeText(
  filesizeBytes: number | null,
  filesizeEstimated: boolean,
  bitrateKbps?: number | null,
  durationSeconds?: number | null
): string {
  if (typeof filesizeBytes === "number" && filesizeBytes > 0) {
    return `${filesizeEstimated ? "~" : ""}${formatBytes(filesizeBytes)}`;
  }
  if (
    typeof bitrateKbps === "number" &&
    bitrateKbps > 0 &&
    typeof durationSeconds === "number" &&
    durationSeconds > 0
  ) {
    const estBytes = Math.round(((bitrateKbps * 1000) / 8) * durationSeconds);
    if (estBytes > 0) {
      return `~${formatBytes(estBytes)}`;
    }
  }
  return "Unavailable";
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

  const videoContainers = useMemo(() => {
    const seen = new Set<VideoFormatOption["container"]>();
    for (const fmt of media.videoFormats) {
      seen.add(fmt.container);
    }
    return Array.from(seen);
  }, [media.videoFormats]);

  const activeVideoContainer = selectedVideo?.container ?? videoContainers[0] ?? "mp4";

  const filteredVideoFormats = useMemo(
    () => media.videoFormats.filter((f) => f.container === activeVideoContainer),
    [media.videoFormats, activeVideoContainer]
  );

  const audioContainers = useMemo(() => {
    const seen = new Set<AudioFormatOption["container"]>();
    for (const fmt of media.audioFormats) {
      seen.add(fmt.container);
    }
    return Array.from(seen);
  }, [media.audioFormats]);

  const activeAudioContainer = selectedAudio?.container ?? audioContainers[0] ?? "mp3";

  const filteredAudioFormats = useMemo(
    () => media.audioFormats.filter((f) => f.container === activeAudioContainer),
    [media.audioFormats, activeAudioContainer]
  );

  const handleSelectVideoContainer = (container: VideoFormatOption["container"]) => {
    const candidates = media.videoFormats.filter((f) => f.container === container);
    if (candidates.length === 0) return;
    const currentHeight = selectedVideo?.resolutionHeight ?? null;
    const matched =
      currentHeight !== null
        ? candidates.find((f) => f.resolutionHeight === currentHeight) ??
          candidates.find((f) => (f.resolutionHeight ?? 0) <= currentHeight)
        : undefined;
    setSelectedVideoId((matched ?? candidates[0]).id);
  };

  const handleSelectAudioContainer = (container: AudioFormatOption["container"]) => {
    const candidates = media.audioFormats.filter((f) => f.container === container);
    if (candidates.length === 0) return;
    const currentBitrate = selectedAudio?.bitrateKbps ?? null;
    const matched =
      currentBitrate !== null
        ? candidates.find((f) => f.bitrateKbps === currentBitrate)
        : undefined;
    setSelectedAudioId((matched ?? candidates[0]).id);
  };

  const isJobRunning = Boolean(
    activeJob &&
      (activeJob.status === "queued" ||
        activeJob.status === "preparing_media" ||
        activeJob.status === "processing" ||
        activeJob.status === "browser_saving" ||
        activeJob.status === "downloading")
  );

  const currentFormatId = selectedTab === "video" ? selectedVideo?.id : selectedAudio?.id;

  const selectedSizeText = useMemo(() => {
    if (selectedTab === "video" && selectedVideo) {
      return getFormatSizeText(
        selectedVideo.filesizeBytes,
        selectedVideo.filesizeEstimated
      );
    }
    if (selectedTab === "audio" && selectedAudio) {
      return getFormatSizeText(
        selectedAudio.filesizeBytes,
        selectedAudio.filesizeEstimated,
        selectedAudio.bitrateKbps,
        media.durationSeconds
      );
    }
    return "Size unavailable";
  }, [media.durationSeconds, selectedAudio, selectedTab, selectedVideo]);

  const selectionSummaryText = useMemo(() => {
    if (selectedTab === "video" && selectedVideo) {
      return `${formatContainerLabel(selectedVideo.container)} · ${selectedVideo.label} · ${selectedSizeText}`;
    }
    if (selectedTab === "audio" && selectedAudio) {
      const quality = selectedAudio.bitrateKbps
        ? `${selectedAudio.bitrateKbps} kbps`
        : selectedAudio.label;
      return `${formatContainerLabel(selectedAudio.container)} · ${quality} · ${selectedSizeText}`;
    }
    return null;
  }, [selectedAudio, selectedSizeText, selectedTab, selectedVideo]);

  const actionButtonText = useMemo(() => {
    if (selectedTab === "video" && selectedVideo) {
      return `Download ${formatContainerLabel(selectedVideo.container)} (${selectedVideo.label})`;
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
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-[var(--muted-foreground)]">
                  File format
                </span>
                <div
                  role="radiogroup"
                  aria-label="Video file format"
                  className="flex flex-wrap gap-2"
                >
                  {videoContainers.map((container) => {
                    const isSelected = container === activeVideoContainer;
                    return (
                      <button
                        key={container}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => handleSelectVideoContainer(container)}
                        className={cn(
                          "inline-flex min-h-9 items-center justify-center rounded-[var(--radius-sm)] border px-3.5 py-1.5 text-xs font-medium transition-colors",
                          isSelected
                            ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-foreground)]"
                            : "border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] hover:bg-[var(--surface)]"
                        )}
                      >
                        {formatContainerLabel(container)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-[var(--muted-foreground)]">
                  Quality
                </span>
                <div
                  role="radiogroup"
                  aria-label="Video quality"
                  className="flex flex-wrap gap-2"
                >
                  {filteredVideoFormats.map((fmt) => {
                    const isSelected = fmt.id === selectedVideo.id;
                    const sizeText = getFormatSizeText(
                      fmt.filesizeBytes,
                      fmt.filesizeEstimated
                    );
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => setSelectedVideoId(fmt.id)}
                        className={cn(
                          "flex min-h-11 flex-col items-start justify-center rounded-[var(--radius-md)] border px-3 py-2 text-left transition-colors",
                          isSelected
                            ? "border-[var(--primary)] bg-[var(--surface)] ring-1 ring-[var(--primary)]"
                            : "border-[var(--border)] bg-[var(--background)] hover:bg-[var(--surface)]"
                        )}
                      >
                        <span className="text-xs font-semibold text-[var(--foreground)] tabular-nums">
                          {fmt.label}
                        </span>
                        <span className="mt-0.5 text-[11px] text-[var(--muted-foreground)] tabular-nums">
                          {fmt.fps ? `${fmt.fps} FPS · ` : ""}
                          {sizeText}
                        </span>
                      </button>
                    );
                  })}
                </div>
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
                    {formatContainerLabel(selectedVideo.container)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Duration</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {formatDuration(media.durationSeconds)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Estimated size</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {getFormatSizeText(
                      selectedVideo.filesizeBytes,
                      selectedVideo.filesizeEstimated
                    )}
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
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-[var(--muted-foreground)]">
                  File format
                </span>
                <div
                  role="radiogroup"
                  aria-label="Audio file format"
                  className="flex flex-wrap gap-2"
                >
                  {audioContainers.map((container) => {
                    const isSelected = container === activeAudioContainer;
                    return (
                      <button
                        key={container}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => handleSelectAudioContainer(container)}
                        className={cn(
                          "inline-flex min-h-9 items-center justify-center rounded-[var(--radius-sm)] border px-3.5 py-1.5 text-xs font-medium transition-colors",
                          isSelected
                            ? "border-[var(--primary)] bg-[var(--primary)] text-[var(--primary-foreground)]"
                            : "border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] hover:bg-[var(--surface)]"
                        )}
                      >
                        {formatContainerLabel(container)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-[var(--muted-foreground)]">
                  Quality
                </span>
                <div
                  role="radiogroup"
                  aria-label="Audio quality"
                  className="flex flex-wrap gap-2"
                >
                  {filteredAudioFormats.map((fmt) => {
                    const isSelected = fmt.id === selectedAudio.id;
                    const sizeText = getFormatSizeText(
                      fmt.filesizeBytes,
                      fmt.filesizeEstimated,
                      fmt.bitrateKbps,
                      media.durationSeconds
                    );
                    const qualityText = fmt.bitrateKbps
                      ? `${fmt.bitrateKbps} kbps`
                      : fmt.label;
                    return (
                      <button
                        key={fmt.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => setSelectedAudioId(fmt.id)}
                        className={cn(
                          "flex min-h-11 flex-col items-start justify-center rounded-[var(--radius-md)] border px-3 py-2 text-left transition-colors",
                          isSelected
                            ? "border-[var(--primary)] bg-[var(--surface)] ring-1 ring-[var(--primary)]"
                            : "border-[var(--border)] bg-[var(--background)] hover:bg-[var(--surface)]"
                        )}
                      >
                        <span className="text-xs font-semibold text-[var(--foreground)] tabular-nums">
                          {qualityText}
                        </span>
                        <span className="mt-0.5 text-[11px] text-[var(--muted-foreground)] tabular-nums">
                          {sizeText}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <dl className="grid grid-cols-2 gap-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-[var(--muted-foreground)]">Format</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)]">
                    {formatContainerLabel(selectedAudio.container)}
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
                  <dt className="text-[var(--muted-foreground)]">Duration</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {formatDuration(media.durationSeconds)}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-foreground)]">Estimated size</dt>
                  <dd className="mt-0.5 font-medium text-[var(--foreground)] tabular-nums">
                    {getFormatSizeText(
                      selectedAudio.filesizeBytes,
                      selectedAudio.filesizeEstimated,
                      selectedAudio.bitrateKbps,
                      media.durationSeconds
                    )}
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
        {selectionSummaryText ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted-foreground)]">
            <span className="font-mono-data text-[var(--foreground)]">
              {selectionSummaryText}
            </span>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
              <span>
                Duration:{" "}
                <strong className="font-medium text-[var(--foreground)]">
                  {formatDuration(media.durationSeconds)}
                </strong>
              </span>
              <span>
                Estimated file size:{" "}
                <strong className="font-mono-data font-medium text-[var(--foreground)]">
                  {selectedSizeText}
                </strong>
              </span>
            </div>
          </div>
        ) : null}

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

            {activeJob.status === "completed" && activeJob.fileSizeBytes ? (
              <p className="text-xs text-[var(--muted-foreground)] tabular-nums">
                Downloaded size:{" "}
                <span className="font-mono-data font-medium text-[var(--foreground)]">
                  {formatBytes(activeJob.fileSizeBytes)}
                </span>
              </p>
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
