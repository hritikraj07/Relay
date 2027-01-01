import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";

interface InspectionProgressPanelProps {
  etaText: string;
  progressPercent: number | null;
  onCancel: () => void;
}

export function InspectionProgressPanel({
  etaText,
  progressPercent,
  onCancel,
}: InspectionProgressPanelProps) {
  return (
    <section
      aria-label="Inspection progress"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm font-medium text-[var(--foreground)]">
            Inspecting media...
          </span>
          <span
            data-testid="inspection-eta-text"
            className="text-xs text-[var(--muted-foreground)]"
          >
            {etaText}
          </span>
        </div>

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

      <Progress value={progressPercent} aria-label="Inspecting media URL" />
    </section>
  );
}
