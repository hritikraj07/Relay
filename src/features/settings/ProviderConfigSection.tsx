import { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type {
  ProviderDiagnosticReport,
  ProviderTestResult,
  SystemHealthReport,
} from "@shared/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { formatTimestamp } from "@/lib/format";
import {
  ApiClientError,
  fetchProviderDiagnostics,
  fetchSystemHealth,
  testProviderConnection,
} from "@/services/api";
import { toast } from "sonner";

const STATUS_BADGES: Record<
  ProviderDiagnosticReport["status"],
  { label: string; variant: "success" | "warning" | "destructive" | "neutral" }
> = {
  ready: { label: "Ready", variant: "success" },
  partial_needs_config: { label: "Needs configuration", variant: "warning" },
  temporarily_unavailable: { label: "Temporarily unavailable", variant: "warning" },
  missing_dependency: { label: "Missing tool", variant: "destructive" },
  restricted: { label: "Restricted", variant: "neutral" },
};

const TEST_BADGES: Record<
  ProviderTestResult["status"],
  { label: string; variant: "success" | "warning" | "destructive" }
> = {
  connected: { label: "Verified", variant: "success" },
  partial: { label: "Partial", variant: "warning" },
  temporarily_unavailable: { label: "Temporarily unavailable", variant: "warning" },
  missing_credentials: { label: "Missing credentials", variant: "warning" },
  failed: { label: "Failed", variant: "destructive" },
};

export function ProviderConfigSection() {
  const [health, setHealth] = useState<SystemHealthReport | null>(null);
  const [providers, setProviders] = useState<ProviderDiagnosticReport[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ProviderTestResult>>({});

  const loadAll = useCallback(async () => {
    setIsLoading(true);
    try {
      const [h, p] = await Promise.all([fetchSystemHealth(), fetchProviderDiagnostics()]);
      setHealth(h);
      setProviders(p);
    } catch {
      toast.error("Could not run system health and provider diagnostics.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleTestProvider = async (providerId: string) => {
    setTestingId(providerId);
    try {
      const res = await testProviderConnection(providerId);
      setTestResults((prev) => ({ ...prev, [providerId]: res }));
    } catch (err) {
      toast.error(err instanceof ApiClientError ? err.message : "Connection test failed.");
    } finally {
      setTestingId(null);
    }
  };

  return (
    <>
      <section aria-labelledby="system-health-heading" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id="system-health-heading"
                className="text-base font-semibold text-[var(--foreground)]"
              >
                System health check
              </h2>
              {health ? (
                <Badge variant={health.ok ? "success" : "warning"}>
                  {health.ok ? "Healthy" : "Attention needed"}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-[var(--muted-foreground)]">
              Live backend runtime, local media tools, writable storage, and endpoint readiness.
            </p>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isLoading}
            onClick={() => void loadAll()}
          >
            <RefreshCw
              className={`size-3.5 ${isLoading ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Run health check</span>
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--border)] sm:grid-cols-2">
          <div className="flex flex-col gap-1 bg-[var(--surface)] p-3.5 text-xs">
            <span className="font-medium text-[var(--foreground)]">Node backend</span>
            <span className="font-mono-data text-[var(--muted-foreground)]">
              {health
                ? `${health.backend.nodeVersion} · Uptime ${health.backend.uptimeSeconds}s`
                : "Checking..."}
            </span>
          </div>

          <div className="flex flex-col gap-1 bg-[var(--surface)] p-3.5 text-xs">
            <span className="font-medium text-[var(--foreground)]">Storage directories</span>
            <span className="text-[var(--muted-foreground)]">
              {health
                ? `Temp: ${health.storage.tempDirWritable ? "Writable" : "Error"} · Data: ${
                    health.storage.dataDirWritable ? "Writable" : "Error"
                  }`
                : "Checking..."}
            </span>
          </div>

          <div className="flex flex-col gap-1 bg-[var(--surface)] p-3.5 text-xs">
            <span className="font-medium text-[var(--foreground)]">Media binaries</span>
            <span className="font-mono-data text-[var(--muted-foreground)]">
              {health
                ? `yt-dlp: ${health.tools.ytDlp.available ? health.tools.ytDlp.version : "Missing"} · FFmpeg: ${
                    health.tools.ffmpeg.available ? "Ready" : "Missing"
                  } · FFprobe: ${health.tools.ffprobe.available ? "Ready" : "Missing"}`
                : "Checking..."}
            </span>
          </div>

          <div className="flex flex-col gap-1 bg-[var(--surface)] p-3.5 text-xs">
            <span className="font-medium text-[var(--foreground)]">Providers and endpoints</span>
            <span className="text-[var(--muted-foreground)]">
              {health
                ? `${health.downloads.permittedProviders} download-enabled · ${health.downloads.restrictedProviders} restricted · API endpoints ready`
                : "Checking..."}
            </span>
          </div>
        </div>
      </section>

      <Separator />

      <section aria-labelledby="provider-config-heading" className="flex flex-col gap-4">
        <div>
          <h2
            id="provider-config-heading"
            className="text-base font-semibold text-[var(--foreground)]"
          >
            Provider configuration
          </h2>
          <p className="text-xs text-[var(--muted-foreground)]">
            Runtime dependencies, server environment keys, capabilities, and connection checks. Secret values stay strictly on the server in{" "}
            <span className="font-mono-data">.env</span> and are never exposed to the browser.
          </p>
        </div>

        <div className="divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--background)]">
          {providers.map((provider) => {
            const statusMeta = STATUS_BADGES[provider.status];
            const testResult = testResults[provider.id];
            const testMeta = testResult ? TEST_BADGES[testResult.status] : null;
            const isTesting = testingId === provider.id;

            return (
              <div key={provider.id} className="flex flex-col gap-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-[var(--foreground)]">
                        {provider.name}
                      </span>
                      <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                    </div>
                    <p className="text-xs text-[var(--muted-foreground)]">
                      {provider.connectionSummary}
                    </p>
                  </div>

                  {provider.testable ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isTesting}
                      onClick={() => void handleTestProvider(provider.id)}
                    >
                      {isTesting ? (
                        <>
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                          <span>Testing...</span>
                        </>
                      ) : (
                        <span>Test connection</span>
                      )}
                    </Button>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <Badge variant={provider.capabilities.metadata ? "neutral" : "warning"}>
                    Metadata: {provider.capabilities.metadata ? "Yes" : "No"}
                  </Badge>
                  <Badge variant={provider.capabilities.formats ? "neutral" : "warning"}>
                    Formats: {provider.capabilities.formats ? "Yes" : "No"}
                  </Badge>
                  <Badge variant={provider.capabilities.download ? "neutral" : "warning"}>
                    Download: {provider.capabilities.download ? "Yes" : "Restricted"}
                  </Badge>
                </div>

                {provider.requiredEnvVars.length > 0 ? (
                  <div className="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] p-2.5 text-xs">
                    {provider.requiredEnvVars.map((envItem) => (
                      <div
                        key={envItem.envVar}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span className="font-mono-data text-[var(--foreground)]">
                            {envItem.envVar}
                          </span>
                          <span className="ml-2 text-[var(--muted-foreground)]">
                            ({envItem.requiredFor})
                          </span>
                        </div>
                        <Badge variant={envItem.configured ? "success" : "neutral"}>
                          {envItem.configured
                            ? "Configured"
                            : envItem.required
                              ? "Missing"
                              : "Optional (not set)"}
                        </Badge>
                      </div>
                    ))}
                  </div>
                ) : null}

                {provider.unavailableReasons.length > 0 ? (
                  <p className="text-xs text-[var(--muted-foreground)]">
                    {provider.unavailableReasons[0]}
                  </p>
                ) : null}

                {testResult && testMeta ? (
                  <div className="flex flex-col gap-1 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] p-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-[var(--foreground)]">
                        {testResult.summary}
                      </span>
                      <div className="flex items-center gap-2">
                        <Badge variant={testMeta.variant}>{testMeta.label}</Badge>
                        <span className="text-[var(--muted-foreground)]">
                          {formatTimestamp(testResult.checkedAt)}
                        </span>
                      </div>
                    </div>
                    {testResult.details.length > 0 ? (
                      <p className="font-mono-data text-[var(--muted-foreground)]">
                        {testResult.details.join(" · ")}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                <details className="text-xs text-[var(--muted-foreground)]">
                  <summary className="cursor-pointer select-none font-medium hover:text-[var(--foreground)]">
                    Setup instructions and dependencies
                  </summary>
                  <div className="mt-2 flex flex-col gap-1.5 border-t border-[var(--border)] pt-2">
                    <p>{provider.setupInstructions}</p>
                    {provider.requiredDependencies.length > 0 ? (
                      <p className="font-mono-data">
                        Dependencies:{" "}
                        {provider.requiredDependencies
                          .map((d) => `${d.name} (${d.available ? "ready" : "missing"})`)
                          .join(", ")}
                      </p>
                    ) : null}
                    {provider.unavailableReasons.slice(1).map((note) => (
                      <p key={note}>{note}</p>
                    ))}
                  </div>
                </details>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
