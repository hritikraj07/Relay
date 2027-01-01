import type { ProcessingState } from "@shared/types";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { getProcessingStateLabel } from "@/lib/format";

interface InspectionProgressPanelProps {
  phase: ProcessingState;
  stageLabel?: string | null;
  etaText: string;
  progressPercent: number | null;
  onCancel: () => void;
}

export function InspectionProgressPanel({
  phase,
  stageLabel,
  etaText,
  progressPercent,
  onCancel,
}: InspectionProgressPanelProps) {
  const isCompleted = phase === "completed";
  const activeLabel = stageLabel?.trim() || getProcessingStateLabel(phase);
  const headingText = isCompleted
    ? "Inspection complete"
    : activeLabel.endsWith("...")
      ? activeLabel
      : `${activeLabel}...`;

  return (
    <section
      aria-label="Inspection progress"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-1.5">
            {isCompleted ? (
              <CheckCircle2
                className="size-4 shrink-0 text-[var(--foreground)]"
                aria-hidden="true"
              />
            ) : null}
            <span className="text-sm font-medium text-[var(--foreground)]">
              {headingText}
            </span>
          </div>
          <span
            data-testid="inspection-eta-text"
            className="text-xs text-[var(--muted-foreground)]"
          >
            {etaText}
          </span>
        </div>

        {!isCompleted ? (
          <div className="flex items-center gap-2.5">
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
        ) : null}
      </div>

      <Progress
        value={isCompleted ? 100 : progressPercent}
        aria-label={isCompleted ? "Inspection complete" : "Inspecting media URL"}
      />
    </section>
  );
}
