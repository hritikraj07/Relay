import type * as React from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-[var(--radius-lg)] border border-dashed border-[var(--border)] bg-[var(--surface)] px-6 py-12 text-center",
        className
      )}
    >
      {icon ? (
        <div className="mb-3 flex size-10 items-center justify-center rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)]">
          {icon}
        </div>
      ) : null}
      <h2 className="text-base font-semibold text-[var(--foreground)]">{title}</h2>
      <p className="mt-1 max-w-md text-sm text-[var(--muted-foreground)]">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}
