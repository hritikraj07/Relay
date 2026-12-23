import crypto from "node:crypto";
import type {
  InspectionCapabilityStatus,
  MediaMetadata,
  ProviderCapability,
  ResolvedMediaReference,
  RetrievalMethodAttempt,
} from "../../shared/types.js";
import { safeFetch } from "../security/ssrf.js";
import { AppError } from "../utils/errors.js";
import type {
  MediaProvider,
  PreparedDownloadResult,
  ProviderInspectionResult,
} from "./types.js";

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function buildRestrictedCapabilityStatus(params: {
  ref: ResolvedMediaReference;
  contentTypeLabel: string;
  reason: string;
  metadataAvailable?: boolean;
  unsupportedByProvider?: boolean;
  attemptedMethods?: RetrievalMethodAttempt[];
}): InspectionCapabilityStatus {
  const {
    ref,
    contentTypeLabel,
    reason,
    metadataAvailable = false,
    unsupportedByProvider = false,
    attemptedMethods,
  } = params;
  const urlResolved = !ref.redirected || Boolean(ref.finalUrl);
  const stages: InspectionCapabilityStatus["stages"] = ["URL_RECOGNIZED"];
  if (urlResolved) stages.push("URL_RESOLVED");
  if (metadataAvailable) stages.push("METADATA_RETRIEVED");
  stages.push(unsupportedByProvider ? "UNSUPPORTED" : "ACCESS_RESTRICTED");

  return {
    urlRecognized: true,
    urlResolved,
    metadataAvailable,
    formatsAvailable: false,
    downloadPermitted: false,
    authenticationRequired: false,
    accessRestricted: !unsupportedByProvider,
    unsupportedByProvider,
    contentTypeLabel,
    stages,
    authRequiredFor: null,
    attemptedMethods,
    reason,
  };
}

function makeRestrictedProvider(
  capability: ProviderCapability,
  hosts: string[],
  buildError: (ref: ResolvedMediaReference, attemptedMethods?: RetrievalMethodAttempt[]) => AppError,
  fetchOembedPreview?: (
    ref: ResolvedMediaReference,
    signal?: AbortSignal
  ) => Promise<{
    title: string;
    creator: string | null;
    thumbnailUrl: string | null;
    contentTypeLabel: string;
    attemptedMethod: RetrievalMethodAttempt;
  } | null>
): MediaProvider {
  const hostSet = new Set(hosts.map((h) => h.toLowerCase()));

  return {
    capability,
    canHandle(url: URL): boolean {
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      return hostSet.has(host) || hosts.some((h) => host.endsWith(`.${h}`));
    },
    async validate(ref: ResolvedMediaReference): Promise<void> {
      if (ref.urlCategory === "profile" || ref.urlCategory === "story") {
        throw buildError(ref);
      }
      if (!fetchOembedPreview) {
        throw buildError(ref);
      }
    },
    async inspect(
      ref: ResolvedMediaReference,
      signal?: AbortSignal
    ): Promise<ProviderInspectionResult> {
      await this.validate(ref);
      if (fetchOembedPreview) {
        const preview = await fetchOembedPreview(ref, signal);
        if (preview) {
          return {
            media: {
              id: crypto.randomUUID(),
              providerId: capability.id,
              providerName: capability.name,
              sourceUrl: ref.originalUrl,
              normalizedUrl: ref.canonicalUrl,
              title: preview.title,
              creator: preview.creator,
              durationSeconds: null,
              thumbnailUrl: preview.thumbnailUrl,
              mediaType: "video",
              videoFormats: [],
              audioFormats: [],
              warnings: [capability.restrictions],
            },
            capabilityStatus: buildRestrictedCapabilityStatus({
              ref,
              contentTypeLabel: preview.contentTypeLabel,
              reason: capability.restrictions,
              metadataAvailable: true,
              attemptedMethods: [preview.attemptedMethod],
            }),
          };
        }
      }
      throw buildError(ref);
    },
    async getMetadata(ref: ResolvedMediaReference): Promise<MediaMetadata> {
      throw buildError(ref);
    },
    async prepareDownload(): Promise<PreparedDownloadResult> {
      throw new AppError("DOWNLOAD_NOT_PERMITTED", capability.restrictions, 403, capability);
    },
  };
}

export const tiktokProvider = makeRestrictedProvider(
  {
    id: "tiktok",
    name: "TikTok",
    urlPatterns: [
      "tiktok.com/@*/video/*",
      "vm.tiktok.com/*",
      "vt.tiktok.com/*",
      "tiktok.com/t/*",
      "m.tiktok.com/*",
    ],
    availabilityScope: "restricted",
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: [],
    metadataSupported: true,
    downloadPermitted: false,
    audioExtractionPermitted: false,
    qualitySelectionAvailable: false,
    authRequired: "user_account_restricted",
    downloadMethods: [
      "Official TikTok public oEmbed preview metadata",
      "Official in-app Save Video / TikTok Data Export route only (automated video download disabled)",
    ],
    restrictions:
      "TikTok restricts automated third-party downloading via anti-bot protections and creator download controls. Use TikTok's official Save video option in the app or request your personal data archive.",
    officialRoute: {
      label: "TikTok Official Save & Data Download Guide",
      url: "https://support.tiktok.com/en/account-and-privacy/personalized-ads-and-data/requesting-your-data",
    },
  },
  ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com", "m.tiktok.com"],
  (ref) => {
    if (ref.urlCategory === "story") {
      const msg = "TikTok photo slideshows are not supported for video or audio downloading.";
      return new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, tiktokProvider.capability, {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel: "TikTok Slideshow",
          reason: msg,
          unsupportedByProvider: true,
        }),
      });
    }
    if (ref.urlCategory === "profile") {
      const msg = "This TikTok link points to a profile or feed page rather than a specific video.";
      return new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, tiktokProvider.capability, {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel: "TikTok Profile / Feed",
          reason: msg,
          unsupportedByProvider: true,
        }),
      });
    }
    return new AppError(
      "DOWNLOAD_NOT_PERMITTED",
      tiktokProvider.capability.restrictions,
      403,
      tiktokProvider.capability,
      {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel: "TikTok Video",
          reason: tiktokProvider.capability.restrictions,
          attemptedMethods: [
            {
              method: "tiktok_oembed",
              label: "TikTok Official oEmbed API",
              status: "not_found",
              detail: "TikTok oEmbed returned no public preview or video downloading is disabled.",
            },
          ],
        }),
      }
    );
  },
  async (ref, signal) => {
    try {
      const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(ref.canonicalUrl)}`;
      const { response } = await safeFetch(oembedUrl, { timeoutMs: 8000, signal });
      if (!response.ok) return null;
      const json = (await response.json().catch(() => null)) as {
        title?: string;
        author_name?: string;
        author_unique_id?: string;
        thumbnail_url?: string;
      } | null;
      if (!json || (!json.title && !json.author_name && !json.thumbnail_url)) {
        return null;
      }
      const handle = json.author_unique_id
        ? `@${json.author_unique_id}`
        : json.author_name || null;
      return {
        title: json.title?.trim() || (handle ? `TikTok Video by ${handle}` : "TikTok Video"),
        creator: handle,
        thumbnailUrl: json.thumbnail_url || null,
        contentTypeLabel: "TikTok Video",
        attemptedMethod: {
          method: "tiktok_oembed",
          label: "TikTok Official oEmbed API",
          status: "succeeded",
          detail: "Retrieved official video preview metadata; direct file downloading is disabled by TikTok.",
        },
      };
    } catch {
      return null;
    }
  }
);

export const facebookProvider = makeRestrictedProvider(
  {
    id: "facebook",
    name: "Facebook",
    urlPatterns: [
      "facebook.com/watch/?v=*",
      "facebook.com/reel/*",
      "facebook.com/*/videos/*",
      "facebook.com/share/v/*",
      "facebook.com/share/r/*",
      "fb.watch/*",
    ],
    availabilityScope: "restricted",
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: [],
    metadataSupported: false,
    downloadPermitted: false,
    audioExtractionPermitted: false,
    qualitySelectionAvailable: false,
    authRequired: "user_account_restricted",
    downloadMethods: [
      "Official Facebook Download Your Information archive only (automated server extraction disabled)",
    ],
    restrictions:
      "Facebook requires authenticated access and restricts automated downloading. For videos you uploaded or own, use Facebook's official Download Your Information tool.",
    officialRoute: {
      label: "Facebook Download Your Information",
      url: "https://www.facebook.com/help/212802592074644",
    },
  },
  ["facebook.com", "fb.watch", "m.facebook.com", "web.facebook.com"],
  (ref) => {
    const contentTypeLabel = ref.identifiers.reelId
      ? "Facebook Reel"
      : ref.urlCategory === "share"
        ? "Facebook Share Link"
        : ref.urlCategory === "profile"
          ? "Facebook Profile / Page"
          : "Facebook Video";

    if (ref.urlCategory === "profile") {
      const msg = "This Facebook link does not reference a specific reel, video, or share link.";
      return new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, facebookProvider.capability, {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel,
          reason: msg,
          unsupportedByProvider: true,
        }),
      });
    }
    return new AppError(
      "DOWNLOAD_NOT_PERMITTED",
      facebookProvider.capability.restrictions,
      403,
      facebookProvider.capability,
      {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel,
          reason: facebookProvider.capability.restrictions,
        }),
      }
    );
  }
);

export const xProvider = makeRestrictedProvider(
  {
    id: "x",
    name: "X (Twitter)",
    urlPatterns: ["x.com/*/status/*", "twitter.com/*/status/*", "mobile.twitter.com/*/status/*", "t.co/*"],
    availabilityScope: "restricted",
    urlRecognitionSupported: true,
    redirectResolutionSupported: true,
    playlistSupported: false,
    supportedMediaTypes: [],
    metadataSupported: true,
    downloadPermitted: false,
    audioExtractionPermitted: false,
    qualitySelectionAvailable: false,
    authRequired: "user_account_restricted",
    downloadMethods: [
      "Official X public oEmbed preview metadata",
      "Official X archive download or in-app client route only (automated video download disabled)",
    ],
    restrictions:
      "X restricts unauthenticated media API access and reserves native video downloads for permitted posts on X. Use X's official in-app download or Request your X archive.",
    officialRoute: {
      label: "How to download your X archive",
      url: "https://help.x.com/en/managing-your-account/how-to-download-your-x-archive",
    },
  },
  ["x.com", "twitter.com", "mobile.twitter.com"],
  (ref) => {
    if (ref.urlCategory === "profile") {
      const msg = "This X (Twitter) link points to a profile or non-post page rather than a status URL.";
      return new AppError("UNSUPPORTED_URL_FORMAT", msg, 400, xProvider.capability, {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel: "X Profile / Timeline",
          reason: msg,
          unsupportedByProvider: true,
        }),
      });
    }
    return new AppError(
      "DOWNLOAD_NOT_PERMITTED",
      xProvider.capability.restrictions,
      403,
      xProvider.capability,
      {
        resolution: ref,
        capabilityStatus: buildRestrictedCapabilityStatus({
          ref,
          contentTypeLabel: "X Post",
          reason: xProvider.capability.restrictions,
          attemptedMethods: [
            {
              method: "x_oembed",
              label: "X Official oEmbed API",
              status: "not_found",
              detail: "X oEmbed returned no preview or post media requires authentication.",
            },
          ],
        }),
      }
    );
  },
  async (ref, signal) => {
    try {
      const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(ref.canonicalUrl)}&omit_script=true`;
      const { response } = await safeFetch(oembedUrl, { timeoutMs: 8000, signal });
      if (!response.ok) return null;
      const json = (await response.json().catch(() => null)) as {
        author_name?: string;
        author_url?: string;
        html?: string;
      } | null;
      if (!json || (!json.author_name && !json.html)) {
        return null;
      }
      const handleMatch = json.author_url?.match(/\/([^/]+)\/?$/);
      const creator = handleMatch
        ? `@${handleMatch[1]}`
        : json.author_name || null;
      const text = json.html ? stripHtmlTags(json.html).slice(0, 110) : "";
      return {
        title: text || (creator ? `X Post by ${creator}` : "X Post"),
        creator,
        thumbnailUrl: null,
        contentTypeLabel: "X Post",
        attemptedMethod: {
          method: "x_oembed",
          label: "X Official oEmbed API",
          status: "succeeded",
          detail: "Retrieved official post preview via X oEmbed; direct video downloading is restricted.",
        },
      };
    } catch {
      return null;
    }
  }
);
