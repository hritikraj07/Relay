import type { ProcessingState } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { getProcessingStateLabel } from "@/lib/format";

interface InspectionProgressPanelProps {
  phase: ProcessingState;
  stageLabel?: string | null;
  elapsedMs: number;
  onCancel: () => void;
}

export function InspectionProgressPanel({
  phase,
  stageLabel,
  elapsedMs,
  onCancel,
}: InspectionProgressPanelProps) {
  const secondsText = `${(elapsedMs / 1000).toFixed(1)}s`;
  const activeLabel = stageLabel?.trim() || getProcessingStateLabel(phase);

  return (
    <section
      aria-label="Inspection progress"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm font-medium text-[var(--foreground)]">
            {activeLabel}...
          </span>
          <span className="text-xs text-[var(--muted-foreground)]">
            Inspecting remote metadata and stream formats without downloading the media file.
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="font-mono-data text-xs text-[var(--muted-foreground)] tabular-nums">
            {secondsText}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
            className="min-h-11 sm:min-h-8"
          >
            Cancel
          </Button>
        </div>
      </div>

      <Progress value={null} aria-label="Inspecting media URL" />
    </section>
  );
}
