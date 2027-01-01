import React, { useRef, useState } from "react";
import { ExternalLink, FileUp, Loader2, X } from "lucide-react";
import type { DownloadJob } from "@shared/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";
import { ApiClientError, importExportedMedia } from "@/services/api";
import { toast } from "sonner";

interface ImportExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported: (jobs: DownloadJob[]) => void;
  sourceMode?: "instagram" | "owned_media";
}

const ACCEPTED_TYPES = ".mp4,.mov,.webm,.m4v,.mp3,.m4a,.wav,.aac,.ogg,.flac";

export function ImportExportDialog({
  open,
  onOpenChange,
  onImported,
  sourceMode = "instagram",
}: ImportExportDialogProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [sourceUrlInput, setSourceUrlInput] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorMessage(null);
    const list = e.target.files ? Array.from(e.target.files).slice(0, 10) : [];
    setSelectedFiles(list);
  };

  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedFiles.length === 0 || isUploading) return;

    setIsUploading(true);
    setUploadPercent(0);
    setErrorMessage(null);

    try {
      const jobs = await importExportedMedia(
        selectedFiles,
        sourceMode === "owned_media" ? "Owned Media" : "Instagram Export",
        (pct) => setUploadPercent(pct),
        sourceUrlInput
      );
      onImported(jobs);
      setSelectedFiles([]);
      setSourceUrlInput("");
      if (inputRef.current) inputRef.current.value = "";
      onOpenChange(false);
      toast.success(`Imported ${jobs.length} file(s) into your Library.`);
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Failed to import exported media."
      );
    } finally {
      setIsUploading(false);
      setUploadPercent(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[88dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {sourceMode === "owned_media"
              ? "Import owned or exported media"
              : "Import from official Instagram Data Export"}
          </DialogTitle>
          <DialogDescription>
            {sourceMode === "owned_media"
              ? "Upload video or audio files from Google Takeout, YouTube Studio, or your own archives to validate, organize, and convert them in your Library."
              : "Upload video or audio files from the archive you downloaded via Meta Accounts Center to validate, organize, and replay them in your Library."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {sourceMode === "owned_media" ? (
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-xs text-[var(--muted-foreground)]">
              <p className="font-medium text-[var(--foreground)]">
                For your own YouTube uploads:
              </p>
              <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-4">
                <li>Download your uploaded videos via Google Takeout (or YouTube Studio).</li>
                <li>Select up to 10 downloaded video or audio files below to add them to Relay.</li>
              </ol>
              <a
                href="https://takeout.google.com/"
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1 font-medium text-[var(--foreground)] underline underline-offset-4"
              >
                <span>Open Google Takeout</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </div>
          ) : (
            <div className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-xs text-[var(--muted-foreground)]">
              <p className="font-medium text-[var(--foreground)]">How to get your official export:</p>
              <ol className="mt-1.5 flex list-decimal flex-col gap-1 pl-4">
                <li>Open Meta Accounts Center &gt; Your information and permissions &gt; Download your information.</li>
                <li>Download your archive ZIP, extract the media folder (such as media/reels or media/posts), and select up to 10 video or audio files below.</li>
              </ol>
              <a
                href="https://accountscenter.instagram.com/info_and_permissions/"
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1 font-medium text-[var(--foreground)] underline underline-offset-4"
              >
                <span>Open Meta Accounts Center</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </div>
          )}

          {errorMessage ? (
            <Alert variant="destructive">
              <AlertTitle>Import failed</AlertTitle>
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          ) : null}

          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div>
              <label
                htmlFor="instagram-export-files"
                className="mb-1.5 block text-sm font-medium text-[var(--foreground)]"
              >
                Select exported media files
              </label>
              <input
                ref={inputRef}
                id="instagram-export-files"
                type="file"
                multiple
                accept={ACCEPTED_TYPES}
                disabled={isUploading}
                onChange={handleFileChange}
                className="block w-full rounded-[var(--radius-sm)] border border-[var(--control-border)] bg-[var(--background)] p-2 text-sm text-[var(--foreground)] file:mr-3 file:rounded-[var(--radius-sm)] file:border file:border-[var(--border)] file:bg-[var(--surface)] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-[var(--foreground)]"
              />
              <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                Accepted: MP4, MOV, WebM, MP3, M4A, WAV, AAC, OGG, FLAC (max 512 MB per file).
              </p>
            </div>

            <div>
              <label
                htmlFor="instagram-export-source-url"
                className="mb-1.5 block text-xs font-medium text-[var(--foreground)]"
              >
                Original post or reel link (optional)
              </label>
              <input
                id="instagram-export-source-url"
                type="url"
                value={sourceUrlInput}
                disabled={isUploading}
                onChange={(e) => setSourceUrlInput(e.target.value)}
                placeholder={
                  sourceMode === "owned_media"
                    ? "https://www.youtube.com/watch?v=..."
                    : "https://www.instagram.com/reel/..."
                }
                className="min-h-10 w-full rounded-[var(--radius-sm)] border border-[var(--control-border)] bg-[var(--background)] px-3 text-sm text-[var(--foreground)] placeholder:text-[var(--muted-foreground)]"
              />
              <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                If linked or if the filename contains the shortcode, inspecting that URL later will load this file for playback, audio extraction, and download.
              </p>
            </div>

            {selectedFiles.length > 0 ? (
              <ul className="divide-y divide-[var(--border)] rounded-[var(--radius-md)] border border-[var(--border)] text-xs">
                {selectedFiles.map((file, idx) => (
                  <li key={`${file.name}-${idx}`} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="truncate font-medium text-[var(--foreground)]">{file.name}</span>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono-data text-[var(--muted-foreground)]">
                        {formatBytes(file.size)}
                      </span>
                      <button
                        type="button"
                        disabled={isUploading}
                        aria-label={`Remove ${file.name}`}
                        onClick={() => removeFile(idx)}
                        className="inline-flex size-7 items-center justify-center rounded-[var(--radius-sm)] text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}

            {isUploading ? (
              <div className="flex flex-col gap-1.5" aria-live="polite">
                <div className="flex justify-between text-xs text-[var(--muted-foreground)]">
                  <span>Uploading and validating media streams...</span>
                  <span className="font-mono-data">{uploadPercent ?? 0}%</span>
                </div>
                <Progress value={uploadPercent} aria-label="Import upload progress" />
              </div>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                disabled={isUploading}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={selectedFiles.length === 0 || isUploading}>
                {isUploading ? (
                  <>
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    <span>Importing...</span>
                  </>
                ) : (
                  <>
                    <FileUp className="size-4" aria-hidden="true" />
                    <span>Import to Library</span>
                  </>
                )}
              </Button>
            </div>
          </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}
