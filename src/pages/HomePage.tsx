import { Suspense, lazy, useMemo, useRef, useState } from "react";
import { AlertCircle, ExternalLink } from "lucide-react";
import type {
  InspectionCapabilityStatus,
  InstagramUiState,
  MediaMetadata,
  MediaTypeKind,
  ProcessingState,
  ResolvedMediaReference,
} from "@shared/types";
import { TechnicalDetailsDisclosure } from "@/components/TechnicalDetailsDisclosure";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useApp } from "@/context/AppContext";
import { FormatSelectorPanel } from "@/features/home/FormatSelectorPanel";
import { InstagramResolutionPanel } from "@/features/home/InstagramResolutionPanel";
import { MediaPreviewPanel } from "@/features/home/MediaPreviewPanel";
import { SupportedProvidersDialog } from "@/features/home/SupportedProvidersDialog";
import { UrlInputForm } from "@/features/home/UrlInputForm";
import { ApiClientError, inspectUrl } from "@/services/api";
import { toast } from "sonner";

const InstagramConnectDialog = lazy(() =>
  import("@/features/instagram/InstagramConnectDialog").then((m) => ({
    default: m.InstagramConnectDialog,
  }))
);
const InstagramMediaDialog = lazy(() =>
  import("@/features/instagram/InstagramMediaDialog").then((m) => ({
    default: m.InstagramMediaDialog,
  }))
);
const ImportExportDialog = lazy(() =>
  import("@/features/library/ImportExportDialog").then((m) => ({
    default: m.ImportExportDialog,
  }))
);

function isLikelyShortOrShareUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const shortHosts = new Set([
    "youtu.be",
    "instagr.am",
    "vm.tiktok.com",
    "vt.tiktok.com",
    "fb.watch",
    "t.co",
    "redd.it",
    "on.soundcloud.com",
  ]);
  if (shortHosts.has(host)) return true;
  return /\/share\/|\/t\/|\/s\//i.test(url.pathname);
}

function isLikelyDirectMediaUrl(url: URL): boolean {
  return /\.(mp4|webm|mov|m4v|mp3|m4a|wav|aac|ogg|opus|flac)$/i.test(url.pathname);
}

function getErrorHeading(code?: string): string {
  switch (code) {
    case "INVALID_URL":
    case "UNKNOWN_PLATFORM":
    case "UNSUPPORTED_PLATFORM":
    case "UNSUPPORTED_URL_FORMAT":
    case "SSRF_BLOCKED":
      return "Invalid or unsupported URL";
    case "REDIRECT_FAILED":
    case "REDIRECT_LOOP":
    case "UNSAFE_REDIRECT":
      return "Redirect could not be resolved";
    case "PRIVATE_CONTENT":
      return "Private content";
    case "AUTHENTICATION_REQUIRED":
    case "AUTH_REQUIRED":
      return "Authentication required";
    case "WORKER_AUTH_ERROR":
    case "UNAUTHORIZED":
      return "Worker authentication failed";
    case "WORKER_UNAVAILABLE":
    case "WORKER_NOT_CONFIGURED":
    case "WORKER_UNREACHABLE":
    case "EXTRACTOR_UNAVAILABLE":
    case "BINARY_UNAVAILABLE":
      return "Worker unavailable";
    case "INVALID_WORKER_RESPONSE":
    case "MALFORMED_WORKER_RESPONSE":
      return "Invalid worker response";
    case "EXTRACTION_FAILED":
    case "PROCESSING_FAILED":
      return "Media extraction failed";
    case "EXTRACTION_TIMEOUT":
    case "WORKER_TIMEOUT":
    case "NETWORK_TIMEOUT":
    case "TIMEOUT":
      return "Extraction timed out";
    case "REGION_RESTRICTED":
      return "Region or rights restriction";
    case "DOWNLOAD_NOT_PERMITTED":
    case "ACCESS_RESTRICTED":
      return "Download not permitted";
    case "VIDEO_UNAVAILABLE":
    case "MEDIA_NOT_FOUND":
    case "MEDIA_DELETED":
      return "Video unavailable";
    case "NO_DOWNLOADABLE_MEDIA":
    case "NO_AVAILABLE_FORMATS":
    case "NO_FORMATS":
    case "MEDIA_UNAVAILABLE":
      return "No downloadable media";
    case "RATE_LIMITED":
    case "PROVIDER_UNAVAILABLE":
      return "Temporary provider issue";
    case "NETWORK_ERROR":
      return "Network failure";
    default:
      return "Unable to load media";
  }
}

function getRecoveryHint(code?: string): string | null {
  switch (code) {
    case "INVALID_URL":
    case "UNKNOWN_PLATFORM":
    case "UNSUPPORTED_PLATFORM":
    case "UNSUPPORTED_URL_FORMAT":
      return "Check View supported capabilities below, or paste a direct .mp4, .webm, or audio file link.";
    case "WORKER_AUTH_ERROR":
    case "UNAUTHORIZED":
      return "Verify WORKER_AUTH_TOKEN matches between Vercel and the Render worker.";
    case "WORKER_UNAVAILABLE":
    case "WORKER_NOT_CONFIGURED":
    case "WORKER_UNREACHABLE":
    case "EXTRACTOR_UNAVAILABLE":
    case "BINARY_UNAVAILABLE":
      return "The media extraction worker is offline, waking up, or misconfigured. Wait a moment and retry.";
    case "INVALID_WORKER_RESPONSE":
    case "MALFORMED_WORKER_RESPONSE":
      return "The worker returned an unexpected or truncated response. Check the Render worker logs and retry.";
    case "EXTRACTION_FAILED":
    case "PROCESSING_FAILED":
      return "The extractor could not parse playable streams from this source right now. Open Developer details for diagnostics.";
    case "EXTRACTION_TIMEOUT":
    case "WORKER_TIMEOUT":
    case "NETWORK_TIMEOUT":
    case "TIMEOUT":
      return "The source or worker took too long to respond. Retry in a moment.";
    case "PRIVATE_CONTENT":
      return "Private or members-only media cannot be accessed without account authorization on the host.";
    case "AUTHENTICATION_REQUIRED":
    case "AUTH_REQUIRED":
      return "Configure optional provider credentials in Settings -> Provider Configuration if you own or are authorized to access this source.";
    case "REGION_RESTRICTED":
      return "This item is geo-blocked or restricted by the rights holder and cannot be retrieved from this location.";
    case "VIDEO_UNAVAILABLE":
    case "MEDIA_NOT_FOUND":
    case "MEDIA_DELETED":
      return "This video is unavailable, deleted, or blocked by the source platform. Verify the URL opens in a logged-out browser.";
    case "NO_DOWNLOADABLE_MEDIA":
    case "NO_AVAILABLE_FORMATS":
    case "NO_FORMATS":
    case "MEDIA_UNAVAILABLE":
      return "Verify the post still exists and contains an audio or video stream (text-only or image-only posts have no streams).";
    case "RATE_LIMITED":
    case "PROVIDER_UNAVAILABLE":
      return "Wait a few moments and retry inspecting the URL.";
    case "NETWORK_ERROR":
    case "REDIRECT_FAILED":
      return "Check your internet connection or try pasting the final canonical URL directly.";
    default:
      return null;
  }
}

export function HomePage() {
  const {
    preferences,
    providers,
    instagramAuth,
    setInstagramAuth,
    jobs,
    mergeImportedJobs,
    startDownload,
    cancelJob,
    retryJob,
    triggerBrowserSave,
  } = useApp();

  const [urlInput, setUrlInput] = useState("");
  const [phase, setPhase] = useState<ProcessingState>("idle");
  const [media, setMedia] = useState<MediaMetadata | null>(null);
  const [resolution, setResolution] = useState<ResolvedMediaReference | null>(null);
  const [inspectionCapability, setInspectionCapability] =
    useState<InspectionCapabilityStatus | null>(null);
  const [mediaInstagramState, setMediaInstagramState] = useState<InstagramUiState | null>(null);
  const [officialRouteInfo, setOfficialRouteInfo] = useState<{ label: string; url: string } | undefined>(undefined);
  const [errorInfo, setErrorInfo] = useState<{
    code?: string;
    message: string;
    stage?: string;
    diagnosticDetail?: string;
    officialRoute?: { label: string; url: string };
    instagramState?: InstagramUiState;
    resolution?: ResolvedMediaReference;
    capabilityStatus?: InspectionCapabilityStatus;
  } | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [isStartingDownload, setIsStartingDownload] = useState(false);
  const [providersDialogOpen, setProvidersDialogOpen] = useState(false);
  const [igConnectOpen, setIgConnectOpen] = useState(false);
  const [igMediaOpen, setIgMediaOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const lastInspectedUrlRef = useRef<string>("");

  const isInspecting =
    phase === "validating_url" ||
    phase === "detecting_platform" ||
    phase === "identifying_source" ||
    phase === "resolving_shared_link" ||
    phase === "fetching_metadata" ||
    phase === "loading_formats";

  const activeJob = useMemo(
    () => (activeJobId ? jobs.find((j) => j.id === activeJobId) ?? null : null),
    [activeJobId, jobs]
  );

  const handleInspect = async (rawUrl: string) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      setErrorInfo({ message: "Invalid URL. Please paste a media link and try again." });
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setErrorInfo({ message: "Only HTTP and HTTPS media links are supported." });
        return;
      }
    } catch {
      setErrorInfo({ message: "Invalid URL. Please check the link and try again." });
      return;
    }

    // Prevent duplicate inspection of the same already-loaded URL
    if (media && lastInspectedUrlRef.current === parsed.toString()) {
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setErrorInfo(null);
    setMedia(null);
    setResolution(null);
    setInspectionCapability(null);
    setMediaInstagramState(null);
    setOfficialRouteInfo(undefined);
    setActiveJobId(null);
    setPhase("validating_url");

    const directMedia = isLikelyDirectMediaUrl(parsed);
    const shortOrShare = isLikelyShortOrShareUrl(parsed);

    const timers: number[] = [];
    if (directMedia) {
      timers.push(
        window.setTimeout(() => {
          if (!controller.signal.aborted) setPhase("fetching_metadata");
        }, 120)
      );
    } else {
      timers.push(
        window.setTimeout(() => {
          if (!controller.signal.aborted) setPhase("detecting_platform");
        }, 120)
      );
      if (shortOrShare) {
        timers.push(
          window.setTimeout(() => {
            if (!controller.signal.aborted) setPhase("resolving_shared_link");
          }, 300)
        );
      }
      timers.push(
        window.setTimeout(() => {
          if (!controller.signal.aborted) setPhase("fetching_metadata");
        }, shortOrShare ? 650 : 320)
      );
    }

    try {
      const response = await inspectUrl(trimmed, controller.signal);
      timers.forEach((id) => window.clearTimeout(id));
      setPhase("loading_formats");
      setMedia(response.media ?? null);
      setResolution(response.resolution);
      setInspectionCapability(response.capabilityStatus);
      setMediaInstagramState(response.instagramState ?? response.capabilityStatus.instagramState ?? null);
      setOfficialRouteInfo(response.capability.officialRoute);
      lastInspectedUrlRef.current = parsed.toString();
      setPhase("idle");
    } catch (err) {
      timers.forEach((id) => window.clearTimeout(id));
      if (controller.signal.aborted) return;
      setPhase("failed");

      if (err instanceof ApiClientError) {
        if (err.instagramAuth) {
          setInstagramAuth(err.instagramAuth);
        }
        setErrorInfo({
          code: err.code,
          message: err.message,
          stage: err.stage,
          diagnosticDetail: err.diagnosticDetail,
          officialRoute: err.officialRoute,
          instagramState: err.instagramState,
          resolution: err.resolution,
          capabilityStatus: err.capabilityStatus,
        });
      } else {
        setErrorInfo({
          message: "Could not reach the server. Please verify the app backend is running.",
        });
      }
    }
  };

  const handleClear = () => {
    abortRef.current?.abort();
    setUrlInput("");
    setMedia(null);
    setResolution(null);
    setInspectionCapability(null);
    setMediaInstagramState(null);
    setOfficialRouteInfo(undefined);
    setErrorInfo(null);
    setPhase("idle");
    setActiveJobId(null);
    lastInspectedUrlRef.current = "";
  };

  const handleStartDownload = async (mediaKind: MediaTypeKind, formatId: string) => {
    if (!media || isStartingDownload) return;
    setIsStartingDownload(true);
    try {
      const job = await startDownload({
        mediaId: media.id,
        sourceUrl: media.sourceUrl,
        mediaKind,
        formatId,
      });
      setActiveJobId(job.id);
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : "Could not start the download. Please try again.";
      toast.error(msg);
    } finally {
      setIsStartingDownload(false);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    try {
      const newJob = await retryJob(jobId);
      setActiveJobId(newJob.id);
    } catch (err) {
      const msg = err instanceof ApiClientError ? err.message : "Could not retry download.";
      toast.error(msg);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <section className="flex flex-col gap-5 pt-4 sm:pt-8">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--foreground)] sm:text-3xl">
            Download your media. Your way.
          </h1>
          <p className="text-sm text-[var(--muted-foreground)] sm:text-base">
            Paste a supported media link, choose your format and quality, and download.
          </p>
        </div>

        <UrlInputForm
          url={urlInput}
          onUrlChange={(val) => {
            setUrlInput(val);
            if (errorInfo) setErrorInfo(null);
          }}
          onSubmit={handleInspect}
          onClear={handleClear}
          isLoading={isInspecting}
          phase={phase}
          errorMessage={errorInfo?.message ?? null}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted-foreground)]">
          <span>
            Supports YouTube, Vimeo, SoundCloud, Reddit, Internet Archive, and direct media URLs. Instagram supports connected Professional accounts and Data Export imports.
          </span>
          <div className="flex flex-wrap items-center gap-3">
            {instagramAuth?.connected && instagramAuth.account ? (
              <button
                type="button"
                onClick={() => setIgMediaOpen(true)}
                className="font-medium text-[var(--foreground)] underline decoration-[var(--border)] underline-offset-4 hover:decoration-[var(--foreground)]"
              >
                Browse @{instagramAuth.account.username} media
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setProvidersDialogOpen(true)}
              className="font-medium text-[var(--foreground)] underline decoration-[var(--border)] underline-offset-4 hover:decoration-[var(--foreground)]"
            >
              View supported capabilities
            </button>
          </div>
        </div>
      </section>

      {errorInfo ? (
        errorInfo.instagramState ? (
          <InstagramResolutionPanel
            state={errorInfo.instagramState}
            errorCode={errorInfo.code}
            message={errorInfo.message}
            authStatus={instagramAuth}
            resolution={errorInfo.resolution}
            capabilityStatus={errorInfo.capabilityStatus}
            officialRoute={errorInfo.officialRoute}
            onOpenConnect={() => setIgConnectOpen(true)}
            onOpenBrowseMedia={() => setIgMediaOpen(true)}
            onOpenImport={() => setImportOpen(true)}
            onRetryInspect={() => void handleInspect(urlInput)}
          />
        ) : (
          <Alert id="url-input-error" variant="destructive">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <AlertTitle>{getErrorHeading(errorInfo.code)}</AlertTitle>
                  {errorInfo.capabilityStatus?.contentTypeLabel ? (
                    <Badge variant="neutral">{errorInfo.capabilityStatus.contentTypeLabel}</Badge>
                  ) : null}
                </div>
                {errorInfo.resolution?.canonicalUrl && errorInfo.capabilityStatus?.urlResolved ? (
                  <p className="truncate font-mono-data text-xs text-[var(--muted-foreground)]">
                    Canonical URL: {errorInfo.resolution.canonicalUrl}
                  </p>
                ) : null}
                <AlertDescription>{errorInfo.message}</AlertDescription>
                {getRecoveryHint(errorInfo.code) ? (
                  <p className="text-xs text-[var(--muted-foreground)]">
                    {getRecoveryHint(errorInfo.code)}
                  </p>
                ) : null}
                {errorInfo.officialRoute ? (
                  <a
                    href={errorInfo.officialRoute.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex w-fit items-center gap-1.5 text-xs font-medium underline underline-offset-4"
                  >
                    <span>{errorInfo.officialRoute.label}</span>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                ) : null}
                {errorInfo.capabilityStatus || errorInfo.diagnosticDetail || errorInfo.code ? (
                  <TechnicalDetailsDisclosure
                    errorCode={errorInfo.code}
                    stage={errorInfo.stage}
                    diagnosticDetail={errorInfo.diagnosticDetail}
                    stages={errorInfo.capabilityStatus?.stages}
                    authRequiredFor={errorInfo.capabilityStatus?.authRequiredFor}
                    attemptedMethods={errorInfo.capabilityStatus?.attemptedMethods}
                  />
                ) : null}
              </div>
            </div>
          </Alert>
        )
      ) : null}

      {isInspecting ? (
        <div
          aria-hidden="true"
          className="flex flex-col gap-4 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4 sm:flex-row sm:p-5"
        >
          <Skeleton className="aspect-video w-full sm:w-52 shrink-0" />
          <div className="flex flex-1 flex-col gap-2.5">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-6 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        </div>
      ) : null}

      {media && !isInspecting ? (
        <div className="flex flex-col gap-4">
          <MediaPreviewPanel
            media={media}
            resolution={resolution}
            downloadPermitted={inspectionCapability ? inspectionCapability.downloadPermitted : true}
          />
          {inspectionCapability && !inspectionCapability.downloadPermitted ? (
            media.providerId === "instagram" ? (
              <InstagramResolutionPanel
                state={
                  mediaInstagramState ??
                  (inspectionCapability.unsupportedByProvider
                    ? "unsupported_content"
                    : "public_access_restricted")
                }
                message={inspectionCapability.reason}
                authStatus={instagramAuth}
                resolution={resolution}
                capabilityStatus={inspectionCapability}
                officialRoute={officialRouteInfo}
                onOpenConnect={() => setIgConnectOpen(true)}
                onOpenBrowseMedia={() => setIgMediaOpen(true)}
                onOpenImport={() => setImportOpen(true)}
                onRetryInspect={() => void handleInspect(urlInput)}
              />
            ) : (
              <Alert variant="default" id="url-input-error">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <AlertTitle>Download unavailable</AlertTitle>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="neutral">{media.providerName}</Badge>
                    <Badge variant="warning">Preview only</Badge>
                  </div>
                </div>
                <AlertDescription className="mt-2 flex flex-col gap-3">
                  <p>{inspectionCapability.reason}</p>
                  {officialRouteInfo ? (
                    <a
                      href={officialRouteInfo.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1.5 text-xs font-medium underline underline-offset-4"
                    >
                      <span>{officialRouteInfo.label}</span>
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                    </a>
                  ) : null}
                  <TechnicalDetailsDisclosure
                    stages={inspectionCapability.stages}
                    authRequiredFor={inspectionCapability.authRequiredFor}
                    attemptedMethods={inspectionCapability.attemptedMethods}
                  />
                </AlertDescription>
              </Alert>
            )
          ) : (
            <FormatSelectorPanel
              media={media}
              preferences={preferences}
              activeJob={activeJob}
              isStarting={isStartingDownload}
              onStartDownload={handleStartDownload}
              onCancelJob={cancelJob}
              onRetryJob={handleRetryJob}
              onSaveReadyFile={triggerBrowserSave}
            />
          )}
        </div>
      ) : null}

      <SupportedProvidersDialog
        open={providersDialogOpen}
        onOpenChange={setProvidersDialogOpen}
        providers={providers}
      />

      <Suspense fallback={null}>
        {igConnectOpen ? (
          <InstagramConnectDialog
            open={igConnectOpen}
            onOpenChange={setIgConnectOpen}
            authStatus={instagramAuth}
            onConnected={(auth) => {
              setInstagramAuth(auth);
              if (urlInput.trim()) {
                lastInspectedUrlRef.current = "";
                void handleInspect(urlInput);
              }
            }}
          />
        ) : null}

        {igMediaOpen ? (
          <InstagramMediaDialog
            open={igMediaOpen}
            onOpenChange={setIgMediaOpen}
            username={instagramAuth?.account?.username ?? null}
            onSelectPermalink={(permalink) => {
              setUrlInput(permalink);
              lastInspectedUrlRef.current = "";
              void handleInspect(permalink);
            }}
            onOpenImport={() => setImportOpen(true)}
          />
        ) : null}

        {importOpen ? (
          <ImportExportDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            onImported={(imported) => {
              mergeImportedJobs(imported);
              if (urlInput.trim()) {
                lastInspectedUrlRef.current = "";
                void handleInspect(urlInput);
              }
            }}
          />
        ) : null}
      </Suspense>
    </div>
  );
}
