import * as React from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";
import { cn } from "@/lib/utils";

interface ProgressProps extends React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> {
  value: number | null;
}

export const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  ProgressProps
>(({ className, value, ...props }, ref) => {
  const isIndeterminate = value === null || !Number.isFinite(value);

  return (
    <ProgressPrimitive.Root
      ref={ref}
      value={isIndeterminate ? undefined : value}
      aria-valuetext={isIndeterminate ? "Processing..." : `${Math.round(value)}%`}
      className={cn(
        "relative h-2 w-full overflow-hidden rounded-full bg-[var(--secondary)] border border-[var(--border)]",
        className
      )}
      {...props}
    >
      {isIndeterminate ? (
        <div className="h-full w-1/3 rounded-full bg-[var(--accent)] animate-[relay-indeterminate_1.3s_ease-in-out_infinite]" />
      ) : (
        <ProgressPrimitive.Indicator
          className="h-full w-full flex-1 bg-[var(--accent)] transition-transform duration-150"
          style={{ transform: `translateX(-${100 - Math.max(0, Math.min(100, value))}%)` }}
        />
      )}
    </ProgressPrimitive.Root>
  );
});
Progress.displayName = ProgressPrimitive.Root.displayName;
