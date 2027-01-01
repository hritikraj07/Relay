import React, { useEffect, useRef } from "react";
import { ClipboardPaste, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

interface UrlInputFormProps {
  url: string;
  onUrlChange: (value: string) => void;
  onValidationError?: (message: string | null) => void;
  onSubmit: (urlToInspect: string) => void;
  onClear: () => void;
  isLoading: boolean;
  errorMessage: string | null;
}

function validateUrlSyntax(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "Only HTTP and HTTPS media links are supported.";
    }
    return null;
  } catch {
    return "Invalid URL. Please paste a full http:// or https:// media link.";
  }
}

export function UrlInputForm({
  url,
  onUrlChange,
  onValidationError,
  onSubmit,
  onClear,
  isLoading,
  errorMessage,
}: UrlInputFormProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const didMountFocusRef = useRef(false);

  useEffect(() => {
    if (didMountFocusRef.current) return;
    didMountFocusRef.current = true;
    const el = inputRef.current;
    if (!el) return;

    const active = document.activeElement;
    if (
      !active ||
      active === document.body ||
      active === document.documentElement ||
      active.id === "main-content"
    ) {
      el.focus({ preventScroll: true });
    }
  }, []);

  const handlePasteValue = (text: string) => {
    const trimmed = text.trim();
    onUrlChange(trimmed);
    const syntaxErr = validateUrlSyntax(trimmed);
    onValidationError?.(syntaxErr);
  };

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
      handlePasteValue(text);
      inputRef.current?.focus();
    } catch {
      toast.error("Clipboard permission was denied. Press Ctrl+V inside the box.");
      inputRef.current?.focus();
    }
  };

  const handleNativePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData?.getData("text");
    if (typeof pasted === "string" && pasted.trim()) {
      const el = e.currentTarget;
      const currentVal = el.value;
      const start = el.selectionStart ?? currentVal.length;
      const end = el.selectionEnd ?? currentVal.length;
      const nextValue =
        start === 0 && end === currentVal.length
          ? pasted.trim()
          : `${currentVal.slice(0, start)}${pasted}${currentVal.slice(end)}`;
      onValidationError?.(validateUrlSyntax(nextValue));
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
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
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)] disabled:opacity-50"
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
            autoFocus
            spellCheck={false}
            value={url}
            onChange={(e) => onUrlChange(e.target.value)}
            onPaste={handleNativePaste}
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
              aria-label="Clear URL input"
              title="Clear input"
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <Button
          type="submit"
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
    </form>
  );
}
