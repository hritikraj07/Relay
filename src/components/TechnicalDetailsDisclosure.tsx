import { useState } from "react";
import type { InspectionPipelineStage, RetrievalMethodAttempt } from "@shared/types";
import { Badge } from "@/components/ui/badge";

interface TechnicalDetailsDisclosureProps {
  errorCode?: string | null;
  stage?: string | null;
  diagnosticDetail?: string | null;
  stages?: InspectionPipelineStage[];
  authRequiredFor?: string | null;
  attemptedMethods?: RetrievalMethodAttempt[];
}

const STAGE_LABELS: Record<InspectionPipelineStage, string> = {
  URL_RECOGNIZED: "URL recognized",
  URL_RESOLVED: "Canonical URL resolved",
  METADATA_RETRIEVED: "Metadata retrieved",
  AUTHENTICATION_REQUIRED: "Auth required",
  ACCESS_RESTRICTED: "Access restricted",
  DOWNLOAD_PERMITTED: "Download permitted",
  UNSUPPORTED: "Unsupported",
};

const METHOD_STATUS_LABELS: Record<
  RetrievalMethodAttempt["status"],
  { label: string; variant: "neutral" | "success" | "warning" }
> = {
  succeeded: { label: "Succeeded", variant: "success" },
  requires_authentication: { label: "Needs auth", variant: "warning" },
  access_restricted: { label: "Restricted", variant: "warning" },
  missing_credentials: { label: "Not configured", variant: "neutral" },
  not_found: { label: "Not matched", variant: "neutral" },
  not_applicable: { label: "Skipped", variant: "neutral" },
  tool_unavailable: { label: "Tool missing", variant: "warning" },
  rate_limited: { label: "Rate limited", variant: "warning" },
  failed: { label: "Failed", variant: "warning" },
};

export function filterValidMethodAttempts(
  methods?: RetrievalMethodAttempt[]
): RetrievalMethodAttempt[] {
  if (!Array.isArray(methods)) return [];
  return methods.filter(
    (item) =>
      Boolean(item) &&
      typeof item.label === "string" &&
      item.label.trim().length > 0 &&
      typeof item.detail === "string" &&
      item.detail.trim().length > 0 &&
      Boolean(item.status)
  );
}

export function TechnicalDetailsDisclosure({
  errorCode,
  stage,
  diagnosticDetail,
  stages,
  authRequiredFor,
  attemptedMethods,
}: TechnicalDetailsDisclosureProps) {
  const [isOpen, setIsOpen] = useState(false);
  const validMethods = filterValidMethodAttempts(attemptedMethods);
  const validStages = Array.isArray(stages) ? stages : [];
  const hasContent =
    Boolean(errorCode) ||
    Boolean(stage?.trim()) ||
    Boolean(diagnosticDetail?.trim()) ||
    validStages.length > 0 ||
    Boolean(authRequiredFor?.trim()) ||
    validMethods.length > 0;

  if (!hasContent) return null;

  return (
    <details
      open={isOpen}
      onToggle={(e) => setIsOpen(e.currentTarget.open)}
      className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-xs"
    >
      <summary className="cursor-pointer select-none font-medium text-[var(--muted-foreground)] hover:text-[var(--foreground)]">
        Developer details
      </summary>

      {isOpen ? (
        <div className="mt-2.5 flex flex-col gap-3 border-t border-[var(--border)] pt-2.5">
          {validStages.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {validStages.map((stage) => (
                <Badge key={stage} variant="neutral">
                  {STAGE_LABELS[stage]}
                </Badge>
              ))}
            </div>
          ) : null}

          {errorCode ? (
            <p className="font-mono-data text-[var(--muted-foreground)]">
              Status code: <span className="text-[var(--foreground)]">{errorCode}</span>
              {stage ? (
                <>
                  {" "}
                  · Stage: <span className="text-[var(--foreground)]">{stage}</span>
                </>
              ) : null}
            </p>
          ) : null}

          {diagnosticDetail?.trim() ? (
            <p className="break-words font-mono-data text-[var(--muted-foreground)]">
              Diagnostic: <span className="text-[var(--foreground)]">{diagnosticDetail}</span>
            </p>
          ) : null}

          {authRequiredFor?.trim() ? (
            <p className="text-[var(--muted-foreground)]">
              <span className="font-medium text-[var(--foreground)]">API credentials / auth:</span>{" "}
              {authRequiredFor}
            </p>
          ) : null}

          {validMethods.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <p className="font-medium text-[var(--foreground)]">
                Retrieval methods checked ({validMethods.length})
              </p>
              <div className="divide-y divide-[var(--border)] rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-3">
                {validMethods.map((item) => {
                  const statusInfo = METHOD_STATUS_LABELS[item.status] ?? {
                    label: item.status,
                    variant: "neutral" as const,
                  };
                  return (
                    <div key={item.method} className="flex flex-col gap-1 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-[var(--foreground)]">{item.label}</span>
                        <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
                      </div>
                      <p className="text-[var(--muted-foreground)]">{item.detail}</p>
                      {item.missingCredentials && item.missingCredentials.length > 0 ? (
                        <p className="font-mono-data text-[var(--muted-foreground)]">
                          Missing: {item.missingCredentials.join(", ")}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
