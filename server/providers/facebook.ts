import type {
  InspectionCapabilityStatus,
  MediaMetadata,
  ResolvedMediaReference,
  RetrievalMethodAttempt,
} from "../../shared/types.js";
import { AppError, isAppError } from "../utils/errors.js";
import { buildYtDlpMetadata, downloadWithYtDlp, inspectWithYtDlp } from "./ytdlpHelper.js";
import type {
  MediaProvider,
  PrepareDownloadParams,
  PreparedDownloadResult,
  ProviderInspectionResult,
  ProviderStageCallback,
} from "./types.js";

function getFacebookContentTypeLabel(ref: ResolvedMediaReference): string {
  const kind = ref.identifiers.facebookKind;
  if (kind === "reel" || ref.identifiers.reelId) return "Facebook Reel";
  if (kind === "video" || ref.identifiers.videoId) return "Facebook Video";
  if (kind === "share") return "Facebook Share Link";
  if (kind === "post") return "Facebook Post";
  if (kind === "image_post") return "Facebook Photo Post";
  if (kind === "homepage") return "Facebook Homepage";
  if (kind === "profile_or_page") return "Facebook Profile / Page";
  return "Facebook URL";
}

function buildFacebookCapabilityStatus(
  ref: ResolvedMediaReference,
  overrides: Partial<InspectionCapabilityStatus> & { reason: string }
): InspectionCapabilityStatus {
  const urlResolved =
    overrides.urlResolved ??
    (!ref.identifiers.redirectBlockedByLogin && !ref.identifiers.redirectUnavailable);
  const metadataAvailable = Boolean(overrides.metadataAvailable);
  const formatsAvailable = Boolean(overrides.formatsAvailable);
  const downloadPermitted = Boolean(overrides.downloadPermitted);
  const authenticationRequired = Boolean(overrides.authenticationRequired);
  const accessRestricted = Boolean(overrides.accessRestricted);
  const unsupportedByProvider = Boolean(overrides.unsupportedByProvider);

  const stages: InspectionCapabilityStatus["stages"] = ["URL_RECOGNIZED"];
  if (urlResolved) stages.push("URL_RESOLVED");
  if (metadataAvailable) stages.push("METADATA_RETRIEVED");
  if (authenticationRequired) stages.push("AUTHENTICATION_REQUIRED");
  if (accessRestricted) stages.push("ACCESS_RESTRICTED");
  if (downloadPermitted) stages.push("DOWNLOAD_PERMITTED");
  if (unsupportedByProvider) stages.push("UNSUPPORTED");

  return {
    urlRecognized: true,
    urlResolved,
    metadataAvailable,
    formatsAvailable,
    downloadPermitted,
    authenticationRequired,
    accessRestricted,
    unsupportedByProvider,
    contentTypeLabel: getFacebookContentTypeLabel(ref),
    stages,
    ...overrides,
  };
}

export const facebookProvider: MediaProvider = {
  capability: {
    id: "facebook",
    name: "Facebook",
    urlPatterns: [
      "facebook.com/watch/?v=*",
      "facebook.com/reel/*",
      "facebook.com/reels/*",
      "facebook.com/*/videos/*",
      "facebook.com/video.php?v=*",
      "facebook.com/permalink.php?story_fbid=*",
      "facebook.com/*/posts/*",
      "facebook.com/share/*",
      "fb.watch/*",
    ],
    availabilityScope: "public",
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: ["video", "audio"],
    metadataSupported: true,
    downloadPermitted: true,
    audioExtractionPermitted: true,
    qualitySelectionAvailable: true,
    authRequired: "none",
    downloadMethods: [
      "Public Facebook video, Reel, and post stream extraction (yt-dlp + FFmpeg)",
      "Official Facebook Download Your Information archive for private or account-only videos",
    ],
    restrictions:
      "Supports public, non-login-walled Facebook videos, Reels, watch links, fb.watch links, and video posts. Profiles, pages, homepages, photo-only posts, text-only posts, and private or login-gated content are not downloadable.",
    officialRoute: {
      label: "Facebook Download Your Information",
      url: "https://www.facebook.com/help/212802592074644",
    },
  },

  canHandle(url: URL): boolean {
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return (
      host === "facebook.com" ||
      host === "m.facebook.com" ||
      host === "web.facebook.com" ||
      host === "mbasic.facebook.com" ||
      host === "fb.watch"
    );
  },

  async validate(ref: ResolvedMediaReference): Promise<void> {
    const kind = ref.identifiers.facebookKind;

    if (kind === "homepage") {
      const msg =
        "This link points to the Facebook homepage or feed rather than a specific video or reel.";
      throw new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, this.capability, {
        resolution: ref,
        stage: "facebook_url_classify",
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          unsupportedByProvider: true,
          reason: msg,
        }),
      });
    }

    if (kind === "profile_or_page") {
      const msg =
        "This Facebook link points to a profile, page, or group rather than a specific video or post.";
      throw new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, this.capability, {
        resolution: ref,
        stage: "facebook_url_classify",
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          unsupportedByProvider: true,
          reason: msg,
        }),
      });
    }

    if (kind === "image_post") {
      const msg =
        "This Facebook post contains images only and has no downloadable video or audio stream.";
      throw new AppError("NO_DOWNLOADABLE_MEDIA", msg, 404, this.capability, {
        resolution: ref,
        stage: "facebook_url_classify",
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          unsupportedByProvider: true,
          reason: msg,
        }),
      });
    }

    if (kind === "unsupported" || ref.urlCategory === "profile") {
      const msg =
        "This Facebook URL format does not reference a specific public video, Reel, or media post.";
      throw new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, this.capability, {
        resolution: ref,
        stage: "facebook_url_classify",
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          unsupportedByProvider: true,
          reason: msg,
        }),
      });
    }

    if (ref.identifiers.redirectBlockedByLogin) {
      const msg =
        "This Facebook share link redirected to a login wall and cannot be resolved without authentication.";
      throw new AppError("AUTHENTICATION_REQUIRED", msg, 401, this.capability, {
        resolution: ref,
        stage: "facebook_share_redirect",
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          urlResolved: false,
          authenticationRequired: true,
          accessRestricted: true,
          authRequiredFor: "Facebook requires authentication to follow this share link.",
          reason: msg,
        }),
      });
    }

    if (ref.identifiers.redirectUnavailable) {
      const msg = "Could not resolve this Facebook share link to a public video URL.";
      throw new AppError("REDIRECT_FAILED", msg, 502, this.capability, {
        resolution: ref,
        stage: "facebook_share_redirect",
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          urlResolved: false,
          reason: msg,
        }),
      });
    }
  },

  async inspect(
    ref: ResolvedMediaReference,
    signal?: AbortSignal,
    onStage?: ProviderStageCallback
  ): Promise<ProviderInspectionResult> {
    await this.validate(ref);
    const targetUrl = ref.canonicalUrl;
    const attemptedMethods: RetrievalMethodAttempt[] = [];

    try {
      const info = await inspectWithYtDlp(targetUrl, this.capability, signal, onStage);
      const media = buildYtDlpMetadata({
        info,
        providerId: "facebook",
        providerName: "Facebook",
        sourceUrl: ref.originalUrl,
        normalizedUrl: targetUrl,
        allowVideo: true,
        allowAudio: true,
      });

      if (media.videoFormats.length === 0 && media.audioFormats.length === 0) {
        const msg =
          "This Facebook post contains no downloadable video or audio streams (text-only or image-only posts have no streams).";
        attemptedMethods.push({
          method: "yt_dlp_web",
          label: "yt-dlp (Public Facebook Extractor)",
          status: "not_found",
          detail: "Post metadata resolved, but no downloadable video or audio streams exist.",
        });
        throw new AppError("NO_DOWNLOADABLE_MEDIA", msg, 404, this.capability, {
          resolution: ref,
          stage: "facebook_inspect",
          capabilityStatus: buildFacebookCapabilityStatus(ref, {
            metadataAvailable: true,
            formatsAvailable: false,
            attemptedMethods,
            reason: msg,
          }),
        });
      }

      attemptedMethods.push({
        method: "yt_dlp_web",
        label: "yt-dlp (Public Facebook Extractor)",
        status: "succeeded",
        detail: `Retrieved ${media.videoFormats.length} video and ${media.audioFormats.length} audio format(s).`,
      });

      return {
        media,
        capabilityStatus: buildFacebookCapabilityStatus(ref, {
          metadataAvailable: true,
          formatsAvailable: true,
          downloadPermitted: true,
          attemptedMethods,
          reason: "Public Facebook video metadata and formats retrieved.",
        }),
      };
    } catch (err) {
      if (isAppError(err) && err.code === "CANCELLED") {
        throw err;
      }

      if (isAppError(err)) {
        const diagLower = (err.diagnosticDetail || "").toLowerCase();
        const isPostOrNoVideo =
          diagLower.includes("no video found") ||
          diagLower.includes("cannot parse data") ||
          diagLower.includes("only images are available");

        if (isPostOrNoVideo && ref.identifiers.facebookKind === "post") {
          const msg =
            "This Facebook post appears to contain only text or images (or requires login) and has no public video stream.";
          attemptedMethods.push({
            method: "yt_dlp_web",
            label: "yt-dlp (Public Facebook Extractor)",
            status: "not_found",
            detail: msg,
          });
          throw new AppError("NO_DOWNLOADABLE_MEDIA", msg, 404, this.capability, {
            resolution: ref,
            stage: err.stage || "facebook_inspect",
            diagnosticDetail: err.diagnosticDetail,
            capabilityStatus: buildFacebookCapabilityStatus(ref, {
              metadataAvailable: false,
              formatsAvailable: false,
              attemptedMethods,
              reason: msg,
            }),
          });
        }

        const isAuth = err.code === "AUTH_REQUIRED" || err.code === "AUTHENTICATION_REQUIRED";
        const isPrivate = err.code === "PRIVATE_CONTENT";
        const isRestricted = isAuth || isPrivate || err.code === "ACCESS_RESTRICTED";

        attemptedMethods.push({
          method: "yt_dlp_web",
          label: "yt-dlp (Public Facebook Extractor)",
          status: isAuth
            ? "requires_authentication"
            : isRestricted
              ? "access_restricted"
              : err.code === "RATE_LIMITED"
                ? "rate_limited"
                : err.code === "VIDEO_UNAVAILABLE" || err.code === "NO_DOWNLOADABLE_MEDIA"
                  ? "not_found"
                  : "failed",
          detail: err.message,
        });

        throw new AppError(err.code, err.message, err.statusCode, this.capability, {
          resolution: ref,
          stage: err.stage || "facebook_inspect",
          diagnosticDetail: err.diagnosticDetail,
          capabilityStatus: buildFacebookCapabilityStatus(ref, {
            authenticationRequired: isAuth,
            accessRestricted: isRestricted,
            authRequiredFor: isAuth
              ? "Facebook requires an authenticated session to view this post."
              : null,
            attemptedMethods,
            reason: err.message,
          }),
        });
      }

      throw err;
    }
  },

  async getMetadata(
    ref: ResolvedMediaReference,
    signal?: AbortSignal,
    onStage?: ProviderStageCallback
  ): Promise<MediaMetadata> {
    const result = await this.inspect!(ref, signal, onStage);
    if (!result.media) {
      throw new AppError("NO_DOWNLOADABLE_MEDIA", result.capabilityStatus.reason, 404, this.capability, {
        resolution: ref,
        capabilityStatus: result.capabilityStatus,
      });
    }
    return result.media;
  },

  async prepareDownload(params: PrepareDownloadParams): Promise<PreparedDownloadResult> {
    return downloadWithYtDlp(
      { ...params, sourceUrl: params.normalizedUrl },
      this.capability
    );
  },
};
