import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ExternalLink, RotateCcw } from "lucide-react";
import type {
  InspectionCapabilityStatus,
  InspectionEtaEstimate,
  InstagramUiState,
  MediaMetadata,
  MediaTypeKind,
  ProcessingState,
  ProviderId,
  ResolvedMediaReference,
} from "@shared/types";
import { TechnicalDetailsDisclosure } from "@/components/TechnicalDetailsDisclosure";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useApp } from "@/context/AppContext";
import { FormatSelectorPanel } from "@/features/home/FormatSelectorPanel";
import { InspectionProgressPanel } from "@/features/home/InspectionProgressPanel";
import { InstagramResolutionPanel } from "@/features/home/InstagramResolutionPanel";
import { MediaPreviewPanel } from "@/features/home/MediaPreviewPanel";
import { SupportedProvidersDialog } from "@/features/home/SupportedProvidersDialog";
import { UrlInputForm } from "@/features/home/UrlInputForm";
import {
  computeInspectionProgressView,
  recordClientInspectionDuration,
  resolveEffectiveEta,
} from "@/lib/inspectionEta";
import { ApiClientError, inspectUrlStream } from "@/services/api";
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

function isYouTubeUrlString(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    return (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com" ||
      host === "youtu.be" ||
      host === "youtube-nocookie.com"
    );
  } catch {
    return false;
  }
}

function getErrorHeading(code?: string, providerId?: ProviderId): string {
  switch (code) {
    case "INVALID_URL":
    case "UNKNOWN_PLATFORM":
    case "UNSUPPORTED_PLATFORM":
    case "UNSUPPORTED_URL_FORMAT":
    case "SSRF_BLOCKED":
      return "Invalid or unsupported URL";
    case "UNSUPPORTED_MEDIA":
      return "Unsupported media";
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
    case "BOT_CHALLENGE":
      return providerId === "youtube"
        ? "YouTube is temporarily unavailable"
        : "Temporary provider issue";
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
      return null;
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
    case "BOT_CHALLENGE":
      return "YouTube is limiting automated requests from our extraction server. Availability is not guaranteed after the countdown. You can also try another supported provider below.";
    case "UNSUPPORTED_MEDIA":
      return "DRM-protected, active livestream, or unsupported container formats cannot be extracted.";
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
  const [serverEta, setServerEta] = useState<InspectionEtaEstimate | null>(null);
  const [activeProviderId, setActiveProviderId] = useState<ProviderId | undefined>(undefined);
  const [etaTickNow, setEtaTickNow] = useState<number>(() => Date.now());
  const [rateLimitCooldown, setRateLimitCooldown] = useState<{
    retryAtMs: number;
    providerId?: ProviderId;
  } | null>(null);
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());
  const [media, setMedia] = useState<MediaMetadata | null>(null);
  const [resolution, setResolution] = useState<ResolvedMediaReference | null>(null);
  const [inspectionCapability, setInspectionCapability] =
    useState<InspectionCapabilityStatus | null>(null);
  const [mediaInstagramState, setMediaInstagramState] = useState<InstagramUiState | null>(null);
  const [officialRouteInfo, setOfficialRouteInfo] = useState<{ label: string; url: string } | undefined>(undefined);
  const [errorInfo, setErrorInfo] = useState<{
    code?: string;
    httpStatus?: number;
    providerId?: ProviderId;
    providerName?: string;
    message: string;
    stage?: string;
    diagnosticDetail?: string;
    retryAfterSeconds?: number;
    retryAt?: string;
    requestDurationMs?: number;
    workerDurationMs?: number;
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
  const [importSourceMode, setImportSourceMode] = useState<"instagram" | "owned_media">("instagram");

  const abortRef = useRef<AbortController | null>(null);
  const inspectSeqRef = useRef<number>(0);
  const inspectStartedAtRef = useRef<number>(0);
  const activeInspectUrlRef = useRef<string>("");
  const lastInspectedUrlRef = useRef<string>("");

  const isInspecting =
    phase === "validating_url" ||
    phase === "connecting_worker" ||
    phase === "detecting_platform" ||
    phase === "checking_cache" ||
    phase === "identifying_source" ||
    phase === "resolving_shared_link" ||
    phase === "queued" ||
    phase === "fetching_metadata" ||
    phase === "retrying_fallback" ||
    phase === "loading_formats" ||
    phase === "preparing_options";

  useEffect(() => {
    if (!isInspecting) return;
    setEtaTickNow(Date.now());
    const timer = window.setInterval(() => {
      setEtaTickNow(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [isInspecting]);

  useEffect(() => {
    if (!rateLimitCooldown) return;
    const tick = () => {
      const now = Date.now();
      setCooldownNowMs(now);
      if (now >= rateLimitCooldown.retryAtMs) {
        setRateLimitCooldown(null);
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [rateLimitCooldown]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const progressView = useMemo(() => {
    const elapsedMs = Math.max(0, etaTickNow - inspectStartedAtRef.current);
    const effective = resolveEffectiveEta({
      providerId: activeProviderId,
      serverEta,
    });
    return computeInspectionProgressView({
      phase,
      elapsedMs,
      estimatedTotalMs: effective.estimatedTotalMs,
      source: effective.source,
    });
  }, [activeProviderId, etaTickNow, phase, serverEta]);

  const cooldownSecondsRemaining = useMemo(() => {
    if (!rateLimitCooldown) return 0;
    return Math.max(0, Math.ceil((rateLimitCooldown.retryAtMs - cooldownNowMs) / 1000));
  }, [cooldownNowMs, rateLimitCooldown]);

  const activeJob = useMemo(
    () => (activeJobId ? jobs.find((j) => j.id === activeJobId) ?? null : null),
    [activeJobId, jobs]
  );

  const handleInspect = async (rawUrl: string, options?: { force?: boolean }) => {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      setErrorInfo({
        code: "INVALID_URL",
        message: "Invalid URL. Please paste a media link and try again.",
      });
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setErrorInfo({
          code: "INVALID_URL",
          message: "Only HTTP and HTTPS media links are supported.",
        });
        return;
      }
    } catch {
      setErrorInfo({
        code: "INVALID_URL",
        message: "Invalid URL. Please check the link and try again.",
      });
      return;
    }

    // Do not send repeated YouTube inspection requests while a YouTube rate-limit cooldown is active
    if (
      rateLimitCooldown &&
      rateLimitCooldown.providerId === "youtube" &&
      Date.now() < rateLimitCooldown.retryAtMs &&
      isYouTubeUrlString(parsed.toString())
    ) {
      const remainingSec = Math.max(
        1,
        Math.ceil((rateLimitCooldown.retryAtMs - Date.now()) / 1000)
      );
      setRateLimitCooldown({
        retryAtMs: rateLimitCooldown.retryAtMs,
        providerId: "youtube",
      });
      setCooldownNowMs(Date.now());
      setErrorInfo((prev) => ({
        code: prev?.code === "BOT_CHALLENGE" ? "BOT_CHALLENGE" : "RATE_LIMITED",
        httpStatus: 429,
        providerId: "youtube",
        providerName: "YouTube",
        message:
          "YouTube is limiting automated requests from our extraction server. Relay cannot currently inspect this link.",
        stage: prev?.stage || "youtube_rate_limit_cooldown",
        diagnosticDetail: prev?.diagnosticDetail,
        retryAfterSeconds: remainingSec,
        retryAt: new Date(rateLimitCooldown.retryAtMs).toISOString(),
        officialRoute: prev?.officialRoute ?? {
          label: "Google Takeout (download your own uploads)",
          url: "https://takeout.google.com/",
        },
        resolution: prev?.resolution,
      }));
      return;
    }

    // Prevent duplicate inspection while this exact URL is already in flight
    if (isInspecting && activeInspectUrlRef.current === parsed.toString()) {
      return;
    }

    // Prevent duplicate inspection of the same already-loaded URL unless explicitly retried
    if (!options?.force && media && lastInspectedUrlRef.current === parsed.toString()) {
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++inspectSeqRef.current;
    const startedAt = Date.now();
    inspectStartedAtRef.current = startedAt;
    activeInspectUrlRef.current = parsed.toString();

    setErrorInfo(null);
    setMedia(null);
    setResolution(null);
    setInspectionCapability(null);
    setMediaInstagramState(null);
    setOfficialRouteInfo(undefined);
    setActiveJobId(null);
    setServerEta(null);
    setActiveProviderId(undefined);
    setEtaTickNow(startedAt);
    setPhase("connecting_worker");

    try {
      const { response, requestDurationMs } = await inspectUrlStream(trimmed, {
        signal: controller.signal,
        onStage: (nextStage, _nextLabel, nextProviderId, nextEta) => {
          if (controller.signal.aborted || inspectSeqRef.current !== seq) return;
          setPhase(nextStage);
          if (nextProviderId) setActiveProviderId(nextProviderId);
          if (nextEta) setServerEta(nextEta);
        },
      });
      if (controller.signal.aborted || inspectSeqRef.current !== seq) return;

      activeInspectUrlRef.current = "";
      if (!response.cached) {
        recordClientInspectionDuration(
          response.capability.id,
          response.timings?.workerDurationMs ?? requestDurationMs
        );
      }

      setRateLimitCooldown((prev) =>
        prev && prev.providerId && prev.providerId !== response.capability.id ? prev : null
      );
      setMedia(response.media ?? null);
      setResolution(response.resolution);
      setInspectionCapability(response.capabilityStatus);
      setMediaInstagramState(
        response.instagramState ?? response.capabilityStatus.instagramState ?? null
      );
      setOfficialRouteInfo(response.capability.officialRoute);
      lastInspectedUrlRef.current = parsed.toString();
      setPhase("idle");
    } catch (err) {
      if (controller.signal.aborted || inspectSeqRef.current !== seq) return;
      activeInspectUrlRef.current = "";
      setPhase("failed");
      setServerEta(null);
      const requestDurationMs = Date.now() - startedAt;

      if (err instanceof ApiClientError) {
        if (err.instagramAuth) {
          setInstagramAuth(err.instagramAuth);
        }
        const inferredProviderId =
          err.provider?.id ?? (isYouTubeUrlString(trimmed) ? "youtube" : undefined);
        const inferredProviderName =
          err.provider?.name ?? (inferredProviderId === "youtube" ? "YouTube" : undefined);
        if (err.code === "RATE_LIMITED" || err.code === "BOT_CHALLENGE") {
          const parsedRetryAt = err.retryAt ? Date.parse(err.retryAt) : Number.NaN;
          const retryAtMs =
            Number.isFinite(parsedRetryAt) && parsedRetryAt > Date.now()
              ? parsedRetryAt
              : Date.now() + Math.max(5, err.retryAfterSeconds ?? 30) * 1000;
          setRateLimitCooldown({
            retryAtMs,
            providerId: inferredProviderId,
          });
          setCooldownNowMs(Date.now());
        }
        setErrorInfo({
          code: err.code,
          httpStatus: err.status,
          providerId: inferredProviderId,
          providerName: inferredProviderName,
          message: err.message,
          stage: err.stage,
          diagnosticDetail: err.diagnosticDetail,
          retryAfterSeconds: err.retryAfterSeconds,
          retryAt: err.retryAt,
          requestDurationMs,
          workerDurationMs: err.timings?.workerDurationMs,
          officialRoute: err.officialRoute,
          instagramState: err.instagramState,
          resolution: err.resolution,
          capabilityStatus: err.capabilityStatus,
        });
      } else {
        setErrorInfo({
          code: "WORKER_UNAVAILABLE",
          requestDurationMs,
          message: "Could not reach the server. Please verify the app backend is running.",
        });
      }
    }
  };

  const handleCancelInspect = () => {
    abortRef.current?.abort();
    inspectSeqRef.current += 1;
    activeInspectUrlRef.current = "";
    setPhase("idle");
    setServerEta(null);
  };

  const handleClear = () => {
    abortRef.current?.abort();
    inspectSeqRef.current += 1;
    activeInspectUrlRef.current = "";
    setUrlInput("");
    setMedia(null);
    setResolution(null);
    setInspectionCapability(null);
    setMediaInstagramState(null);
    setOfficialRouteInfo(undefined);
    setErrorInfo(null);
    setPhase("idle");
    setServerEta(null);
    setActiveProviderId(undefined);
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
          onValidationError={(msg) => {
            if (msg) {
              setErrorInfo({ code: "INVALID_URL", message: msg });
            } else if (errorInfo?.code === "INVALID_URL") {
              setErrorInfo(null);
            }
          }}
          onSubmit={(submittedUrl) => void handleInspect(submittedUrl, { force: true })}
          onClear={handleClear}
          isLoading={isInspecting}
          errorMessage={errorInfo?.message ?? null}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--muted-foreground)]">
          <span>
            Supports YouTube, Vimeo, SoundCloud, Reddit, public Facebook videos &amp; Reels, Internet Archive, and direct media URLs.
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
                  <AlertTitle>{getErrorHeading(errorInfo.code, errorInfo.providerId)}</AlertTitle>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {errorInfo.providerName ? (
                      <Badge variant="neutral">{errorInfo.providerName}</Badge>
                    ) : null}
                    {errorInfo.capabilityStatus?.contentTypeLabel ? (
                      <Badge variant="neutral">{errorInfo.capabilityStatus.contentTypeLabel}</Badge>
                    ) : null}
                  </div>
                </div>
                {errorInfo.resolution?.canonicalUrl && errorInfo.capabilityStatus?.urlResolved ? (
                  <p className="truncate font-mono-data text-xs text-[var(--muted-foreground)]">
                    Canonical URL: {errorInfo.resolution.canonicalUrl}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <AlertDescription>{errorInfo.message}</AlertDescription>
                  {urlInput.trim() && errorInfo.code !== "INVALID_URL" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={
                        (errorInfo.code === "RATE_LIMITED" ||
                          errorInfo.code === "BOT_CHALLENGE") &&
                        cooldownSecondsRemaining > 0
                      }
                      onClick={() => void handleInspect(urlInput, { force: true })}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      <span>
                        {(errorInfo.code === "RATE_LIMITED" ||
                          errorInfo.code === "BOT_CHALLENGE") &&
                        cooldownSecondsRemaining > 0
                          ? `Retry in ${cooldownSecondsRemaining}s`
                          : "Retry"}
                      </span>
                    </Button>
                  ) : null}
                </div>
                {errorInfo.code === "RATE_LIMITED" || errorInfo.code === "BOT_CHALLENGE" ? (
                  <div className="flex flex-col gap-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--background)] p-3.5 text-xs">
                    {errorInfo.code === "BOT_CHALLENGE" && errorInfo.providerId === "youtube" ? (
                      <p className="font-medium text-[var(--foreground)]">
                        YouTube is unavailable from the current extraction server.
                      </p>
                    ) : null}
                    {cooldownSecondsRemaining > 0 ? (
                      <p className="font-medium text-[var(--foreground)]">
                        Retry cooldown: {cooldownSecondsRemaining}{" "}
                        {cooldownSecondsRemaining === 1 ? "second" : "seconds"} (available at{" "}
                        {new Date(rateLimitCooldown!.retryAtMs).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                          second: "2-digit",
                        })}
                        )
                      </p>
                    ) : (
                      <p className="font-medium text-[var(--foreground)]">
                        Retry cooldown complete. You can retry now.
                      </p>
                    )}
                    <p className="leading-relaxed text-[var(--muted-foreground)]">
                      Waiting for the cooldown does not guarantee availability if YouTube continues limiting this server IP.
                    </p>
                    <div
                      role="group"
                      aria-label="Alternative actions"
                      className="grid grid-cols-1 gap-3 pt-1 sm:flex sm:flex-wrap sm:items-center sm:gap-3"
                    >
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-auto w-full justify-center whitespace-normal text-center leading-snug sm:w-auto sm:shrink-0 sm:whitespace-nowrap"
                        onClick={() => {
                          const inputEl = document.getElementById("media-url-input") as HTMLInputElement | null;
                          inputEl?.focus();
                          inputEl?.select();
                        }}
                      >
                        Try another provider link
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-auto w-full justify-center whitespace-normal text-center leading-snug sm:w-auto sm:shrink-0 sm:whitespace-nowrap"
                        onClick={() => {
                          setImportSourceMode("owned_media");
                          setImportOpen(true);
                        }}
                      >
                        Import owned media
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="h-auto w-full justify-center whitespace-normal text-center leading-snug sm:w-auto sm:shrink-0 sm:whitespace-nowrap"
                        onClick={() => setProvidersDialogOpen(true)}
                      >
                        View supported providers
                      </Button>
                    </div>
                  </div>
                ) : getRecoveryHint(errorInfo.code) ? (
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
                    providerName={errorInfo.providerName}
                    canonicalUrl={errorInfo.resolution?.canonicalUrl}
                    httpStatus={errorInfo.httpStatus}
                    errorCode={errorInfo.code}
                    stage={errorInfo.stage}
                    diagnosticDetail={errorInfo.diagnosticDetail}
                    requestDurationMs={errorInfo.requestDurationMs}
                    workerDurationMs={errorInfo.workerDurationMs}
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
        <InspectionProgressPanel
          etaText={progressView.etaText}
          progressPercent={progressView.progressPercent}
          onCancel={handleCancelInspect}
        />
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
            onOpenChange={(nextOpen) => {
              setImportOpen(nextOpen);
              if (!nextOpen) setImportSourceMode("instagram");
            }}
            sourceMode={importSourceMode}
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
