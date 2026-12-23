import { ExternalLink } from "lucide-react";
import type { ProviderCapability } from "@shared/types";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface SupportedProvidersDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: ProviderCapability[];
}

export function SupportedProvidersDialog({
  open,
  onOpenChange,
  providers,
}: SupportedProvidersDialogProps) {
  const publicPermitted = providers.filter(
    (p) => p.downloadPermitted && p.availabilityScope !== "connected_account_only"
  );
  const accountScoped = providers.filter(
    (p) => p.downloadPermitted && p.availabilityScope === "connected_account_only"
  );
  const restricted = providers.filter((p) => !p.downloadPermitted);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Provider Capability Registry</DialogTitle>
          <DialogDescription>
            Each provider explicitly declares what media types, authentication scopes, and authorized download methods are supported.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          <section aria-labelledby="permitted-providers-heading" className="flex flex-col gap-2">
            <h3
              id="permitted-providers-heading"
              className="text-xs font-semibold text-[var(--muted-foreground)]"
            >
              Supported public sources
            </h3>
            <div className="divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)]">
              {publicPermitted.map((p) => (
                <div key={p.id} className="flex flex-col gap-1.5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[var(--foreground)]">{p.name}</span>
                    <div className="flex flex-wrap gap-1.5">
                      {p.supportedMediaTypes.map((t) => (
                        <Badge key={t} variant="neutral">
                          {t === "video" ? "Video" : "Audio"}
                        </Badge>
                      ))}
                      {p.redirectResolutionSupported ? (
                        <Badge variant="neutral">Redirects</Badge>
                      ) : null}
                      {p.authRequired === "optional_api_key" ? (
                        <Badge variant="neutral">Optional API key</Badge>
                      ) : null}
                    </div>
                  </div>
                  <p className="text-xs text-[var(--muted-foreground)]">{p.restrictions}</p>
                  {p.downloadMethods.length > 0 ? (
                    <p className="text-xs text-[var(--muted-foreground)]">
                      Methods: {p.downloadMethods.join(" · ")}
                    </p>
                  ) : null}
                  <p className="font-mono-data text-xs text-[var(--muted-foreground)]">
                    {p.urlPatterns.join("  ·  ")}
                  </p>
                </div>
              ))}
            </div>
          </section>

          {accountScoped.length > 0 ? (
            <section aria-labelledby="account-scoped-heading" className="flex flex-col gap-2">
              <h3
                id="account-scoped-heading"
                className="text-xs font-semibold text-[var(--muted-foreground)]"
              >
                Connected Professional &amp; export sources
              </h3>
              <div className="divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)]">
                {accountScoped.map((p) => (
                  <div key={p.id} className="flex flex-col gap-1.5 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium text-[var(--foreground)]">{p.name}</span>
                      <div className="flex flex-wrap gap-1.5">
                        <Badge variant="warning">Connected Professional / Export only</Badge>
                      </div>
                    </div>
                    <p className="text-xs text-[var(--muted-foreground)]">{p.restrictions}</p>
                    <p className="font-mono-data text-xs text-[var(--muted-foreground)]">
                      {p.urlPatterns.join("  ·  ")}
                    </p>
                    {p.officialRoute ? (
                      <a
                        href={p.officialRoute.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex w-fit items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
                      >
                        <span>{p.officialRoute.label}</span>
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section aria-labelledby="restricted-providers-heading" className="flex flex-col gap-2">
            <h3
              id="restricted-providers-heading"
              className="text-xs font-semibold text-[var(--muted-foreground)]"
            >
              Restricted sources (official export routes)
            </h3>
            <div className="divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)]">
              {restricted.map((p) => (
                <div key={p.id} className="flex flex-col gap-1.5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[var(--foreground)]">{p.name}</span>
                    <div className="flex flex-wrap gap-1.5">
                      {p.metadataSupported ? (
                        <Badge variant="neutral">Metadata preview</Badge>
                      ) : null}
                      <Badge variant="warning">Platform restricted</Badge>
                    </div>
                  </div>
                  <p className="text-xs text-[var(--muted-foreground)]">{p.restrictions}</p>
                  {p.downloadMethods.length > 0 ? (
                    <p className="text-xs text-[var(--muted-foreground)]">
                      {p.downloadMethods.join(" · ")}
                    </p>
                  ) : null}
                  {p.officialRoute ? (
                    <a
                      href={p.officialRoute.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex w-fit items-center gap-1 text-xs font-medium text-[var(--accent)] hover:underline"
                    >
                      <span>{p.officialRoute.label}</span>
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}
