import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border px-2 py-0.5 text-xs font-medium leading-5",
  {
    variants: {
      variant: {
        neutral: "border-[var(--border)] bg-[var(--surface)] text-[var(--foreground)]",
        success: "border-[var(--success-border)] bg-[var(--success-surface)] text-[var(--success)]",
        destructive:
          "border-[var(--destructive-border)] bg-[var(--destructive-surface)] text-[var(--destructive)]",
        warning: "border-[var(--warning-border)] bg-[var(--warning-surface)] text-[var(--warning)]",
      },
    },
    defaultVariants: {
      variant: "neutral",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant, className }))} {...props} />;
}
