import { ExternalLink, FileUp, FolderOpen, KeyRound, RefreshCw } from "lucide-react";
import type {
  InspectionCapabilityStatus,
  InstagramAuthStatus,
  InstagramUiState,
  ResolvedMediaReference,
} from "@shared/types";
import { TechnicalDetailsDisclosure } from "@/components/TechnicalDetailsDisclosure";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

interface InstagramResolutionPanelProps {
  state: InstagramUiState;
  errorCode?: string | null;
  message: string;
  authStatus: InstagramAuthStatus | null;
  resolution?: ResolvedMediaReference | null;
  capabilityStatus?: InspectionCapabilityStatus | null;
  officialRoute?: { label: string; url: string };
  onOpenConnect: () => void;
  onOpenBrowseMedia: () => void;
  onOpenImport: () => void;
  onRetryInspect: () => void;
}

const STATE_META: Record<
  InstagramUiState,
  {
    title: string;
    accessLabel: string;
    badgeVariant: "neutral" | "warning";
    alertVariant: "default" | "warning";
  }
> = {
  public_access_restricted: {
    title: "Download unavailable for public link",
    accessLabel: "Access restricted",
    badgeVariant: "warning",
    alertVariant: "default",
  },
  connect_account: {
    title: "Authorization required for link",
    accessLabel: "Auth required",
    badgeVariant: "warning",
    alertVariant: "default",
  },
  auth_expired: {
    title: "Instagram session expired",
    accessLabel: "Session expired",
    badgeVariant: "warning",
    alertVariant: "warning",
  },
  not_owned_public: {
    title: "Post belongs to another account",
    accessLabel: "Not owned by account",
    badgeVariant: "warning",
    alertVariant: "default",
  },
  media_restricted: {
    title: "Media file withheld by Instagram",
    accessLabel: "Preview only",
    badgeVariant: "warning",
    alertVariant: "default",
  },
  unsupported_content: {
    title: "Unsupported Instagram format",
    accessLabel: "Unsupported",
    badgeVariant: "neutral",
    alertVariant: "default",
  },
  expired_cdn_url: {
    title: "Media link expired",
    accessLabel: "Link expired",
    badgeVariant: "warning",
    alertVariant: "warning",
  },
};

export function InstagramResolutionPanel({
  state,
  errorCode,
  message,
  authStatus,
  resolution,
  capabilityStatus,
  officialRoute,
  onOpenConnect,
  onOpenBrowseMedia,
  onOpenImport,
  onRetryInspect,
}: InstagramResolutionPanelProps) {
  const meta = STATE_META[state];
  const isConnected = Boolean(authStatus?.connected);
  const contentLabel = capabilityStatus?.contentTypeLabel || "Instagram Media";

  return (
    <Alert variant={meta.alertVariant} id="url-input-error">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <AlertTitle>{meta.title}</AlertTitle>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="neutral">{contentLabel}</Badge>
          <Badge variant={meta.badgeVariant}>{meta.accessLabel}</Badge>
        </div>
      </div>

      <AlertDescription className="mt-2 flex flex-col gap-3">
        {resolution?.canonicalUrl && capabilityStatus?.urlResolved ? (
          <p className="truncate font-mono-data text-xs text-[var(--muted-foreground)]">
            Canonical URL: {resolution.canonicalUrl}
          </p>
        ) : null}

        <div className="flex flex-col gap-1">
          <p>{capabilityStatus?.reason || message}</p>
          {state === "public_access_restricted" ||
          state === "connect_account" ||
          state === "not_owned_public" ||
          state === "auth_expired" ? (
            <p className="text-xs text-[var(--muted-foreground)]">
              Connecting a Professional account only provides access to eligible media owned by that connected account.
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={onOpenImport}>
            <FileUp className="size-3.5" aria-hidden="true" />
            <span>Import Own Media (Instagram Data Export)</span>
          </Button>

          {state === "public_access_restricted" ||
          state === "connect_account" ||
          state === "auth_expired" ? (
            <Button type="button" size="sm" variant="outline" onClick={onOpenConnect}>
              <KeyRound className="size-3.5" aria-hidden="true" />
              <span>
                {state === "auth_expired"
                  ? "Reconnect Professional Account"
                  : "Connect Professional Account"}
              </span>
            </Button>
          ) : null}

          {(state === "not_owned_public" ||
            state === "unsupported_content" ||
            state === "media_restricted") &&
          isConnected ? (
            <Button type="button" size="sm" variant="outline" onClick={onOpenBrowseMedia}>
              <FolderOpen className="size-3.5" aria-hidden="true" />
              <span>Browse connected media</span>
            </Button>
          ) : null}

          {state === "expired_cdn_url" ? (
            <Button type="button" size="sm" variant="outline" onClick={onRetryInspect}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Retry inspection</span>
            </Button>
          ) : null}

          {officialRoute ? (
            <a
              href={officialRoute.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-9 items-center gap-1 px-2 text-xs font-medium text-[var(--foreground)] underline decoration-[var(--border)] underline-offset-4 hover:decoration-[var(--foreground)]"
            >
              <span>{officialRoute.label}</span>
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          ) : null}
        </div>

        <TechnicalDetailsDisclosure
          errorCode={errorCode}
          stages={capabilityStatus?.stages}
          authRequiredFor={capabilityStatus?.authRequiredFor}
          attemptedMethods={capabilityStatus?.attemptedMethods}
        />
      </AlertDescription>
    </Alert>
  );
}
