import React, { useRef } from "react";
import { ClipboardPaste, Loader2, X } from "lucide-react";
import type { ProcessingState } from "@shared/types";
import { Button } from "@/components/ui/button";
import { getProcessingStateLabel } from "@/lib/format";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

interface UrlInputFormProps {
  url: string;
  onUrlChange: (value: string) => void;
  onSubmit: (urlToInspect: string) => void;
  onClear: () => void;
  isLoading: boolean;
  phase: ProcessingState;
  errorMessage: string | null;
}

export function UrlInputForm({
  url,
  onUrlChange,
  onSubmit,
  onClear,
  isLoading,
  phase,
  errorMessage,
}: UrlInputFormProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const handlePasteClick = async () => {
    try {
      if (!navigator.clipboard?.readText) {
        toast.error("Clipboard paste is unavailable in this browser. Press Ctrl+V inside the box.");
        inputRef.current?.focus();
        return;
      }
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        toast.info("Your clipboard is empty.");
        inputRef.current?.focus();
        return;
      }
      onUrlChange(text);
      inputRef.current?.focus();
    } catch {
      toast.error("Clipboard permission was denied. Press Ctrl+V inside the box.");
      inputRef.current?.focus();
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    onSubmit(inputRef.current?.value ?? url);
  };

  return (
    <form onSubmit={handleFormSubmit} noValidate className="flex flex-col gap-2.5">
      <label htmlFor="media-url-input" className="sr-only">
        Media URL
      </label>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
        <div
          className={cn(
            "flex min-h-12 flex-1 items-center rounded-[var(--radius-md)] border bg-[var(--background)] px-2 transition-colors focus-within:border-[var(--foreground)]",
            errorMessage ? "border-[var(--destructive)]" : "border-[var(--control-border)]"
          )}
        >
          <button
            type="button"
            onClick={handlePasteClick}
            disabled={isLoading}
            aria-label="Paste URL from clipboard"
            title="Paste URL from clipboard"
            className="inline-flex size-10 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)] disabled:opacity-50"
          >
            <ClipboardPaste className="size-4" aria-hidden="true" />
          </button>

          <input
            ref={inputRef}
            id="media-url-input"
            name="url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(e) => onUrlChange(e.target.value)}
            placeholder="Paste a video or media URL here..."
            aria-invalid={Boolean(errorMessage)}
            aria-describedby={errorMessage ? "url-input-error" : undefined}
            className="min-w-0 flex-1 rounded-[var(--radius-sm)] bg-transparent px-2 py-2.5 text-sm text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] focus-visible:outline-2 focus-visible:outline-[var(--ring)] sm:text-base"
          />

          {url.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                onClear();
                inputRef.current?.focus();
              }}
              disabled={isLoading}
              aria-label="Clear URL input"
              title="Clear input"
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)] disabled:opacity-50"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <Button
          type="submit"
          disabled={isLoading}
          className="min-h-12 shrink-0 px-5 sm:min-w-36"
        >
          {isLoading ? (
            <>
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              <span>Inspecting...</span>
            </>
          ) : (
            <span>Inspect URL</span>
          )}
        </Button>
      </div>

      {isLoading ? (
        <div
          aria-live="polite"
          className="flex items-center gap-2 text-xs text-[var(--muted-foreground)]"
        >
          <span className="inline-block size-1.5 rounded-full bg-[var(--accent)]" aria-hidden="true" />
          <span>{getProcessingStateLabel(phase)}...</span>
        </div>
      ) : null}
    </form>
  );
}
