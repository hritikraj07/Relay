import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type {
  FilenameConvention,
  MediaTypeKind,
  ServerStorageInfo,
  ThemeMode,
  UserPreferences,
} from "@shared/types";
import { Badge } from "@/components/ui/badge";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useApp } from "@/context/AppContext";
import { InstagramConnectDialog } from "@/features/instagram/InstagramConnectDialog";
import { ProviderConfigSection } from "@/features/settings/ProviderConfigSection";
import { formatBytes, formatTimestamp } from "@/lib/format";
import {
  ApiClientError,
  disconnectInstagram,
  fetchStorageInfo,
  purgeServerTempFiles,
  refreshInstagramToken,
  updateCleanupTtl,
} from "@/services/api";
import { toast } from "sonner";

export function SettingsPage() {
  const {
    preferences,
    updatePreferences,
    setTheme,
    clearAllHistory,
    instagramAuth,
    refreshInstagramAuth,
    setInstagramAuth,
  } = useApp();
  const [searchParams, setSearchParams] = useSearchParams();
  const [storage, setStorage] = useState<ServerStorageInfo | null>(null);
  const [isPurging, setIsPurging] = useState(false);
  const [igConnectOpen, setIgConnectOpen] = useState(false);
  const [isRefreshingIg, setIsRefreshingIg] = useState(false);

  useEffect(() => {
    fetchStorageInfo()
      .then(setStorage)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const igParam = searchParams.get("instagram");
    const igErr = searchParams.get("instagram_error");
    if (igParam === "connected") {
      void refreshInstagramAuth();
      toast.success("Instagram Professional account connected.");
      setSearchParams({}, { replace: true });
    } else if (igErr) {
      toast.error(igErr);
      setSearchParams({}, { replace: true });
    }
  }, [refreshInstagramAuth, searchParams, setSearchParams]);

  const handleRefreshInstagram = async () => {
    setIsRefreshingIg(true);
    try {
      const updated = await refreshInstagramToken();
      setInstagramAuth(updated);
      toast.success("Instagram access token refreshed.");
    } catch (err) {
      toast.error(
        err instanceof ApiClientError ? err.message : "Could not refresh Instagram token."
      );
    } finally {
      setIsRefreshingIg(false);
    }
  };

  const handleDisconnectInstagram = async () => {
    try {
      const updated = await disconnectInstagram();
      setInstagramAuth(updated);
      toast.info("Instagram account disconnected.");
    } catch {
      toast.error("Could not disconnect Instagram account.");
    }
  };

  const handleTtlChange = async (value: string) => {
    const minutes = Number.parseInt(value, 10);
    try {
      const updated = await updateCleanupTtl(minutes);
      setStorage(updated);
      toast.success("Temporary file cleanup window updated.");
    } catch {
      toast.error("Could not update server cleanup setting.");
    }
  };

  const handlePurgeTempFiles = async () => {
    setIsPurging(true);
    try {
      const result = await purgeServerTempFiles();
      setStorage(result.storage);
      toast.success(
        result.purgedCount > 0
          ? `Removed ${result.purgedCount} temporary file(s).`
          : "No idle temporary files to remove."
      );
    } catch {
      toast.error("Could not purge temporary files.");
    } finally {
      setIsPurging(false);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-[var(--foreground)] sm:text-2xl">
          Settings
        </h1>
        <p className="mt-1 text-sm text-[var(--muted-foreground)]">
          Configure appearance, default download formats, temporary storage cleanup, and privacy.
        </p>
      </div>

      <section aria-labelledby="appearance-heading" className="flex flex-col gap-4">
        <div>
          <h2 id="appearance-heading" className="text-base font-semibold text-[var(--foreground)]">
            Appearance
          </h2>
          <p className="text-xs text-[var(--muted-foreground)]">
            Choose light mode, dark mode, or follow your operating system theme.
          </p>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span id="theme-mode-label" className="text-sm font-medium text-[var(--foreground)]">
            Theme
          </span>
          <ToggleGroup
            type="single"
            aria-labelledby="theme-mode-label"
            value={preferences.theme}
            onValueChange={(val) => {
              if (val) setTheme(val as ThemeMode);
            }}
          >
            <ToggleGroupItem value="light">Light</ToggleGroupItem>
            <ToggleGroupItem value="dark">Dark</ToggleGroupItem>
            <ToggleGroupItem value="system">System</ToggleGroupItem>
          </ToggleGroup>
        </div>
      </section>

      <Separator />

      <section aria-labelledby="preferences-heading" className="flex flex-col gap-5">
        <div>
          <h2 id="preferences-heading" className="text-base font-semibold text-[var(--foreground)]">
            Download preferences
          </h2>
          <p className="text-xs text-[var(--muted-foreground)]">
            Applied automatically as defaults after inspecting a URL.
          </p>
        </div>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span id="pref-media-type-label" className="text-sm font-medium text-[var(--foreground)]">
              Default media type
            </span>
            <ToggleGroup
              type="single"
              aria-labelledby="pref-media-type-label"
              value={preferences.defaultMediaType}
              onValueChange={(val) => {
                if (val) updatePreferences({ defaultMediaType: val as MediaTypeKind });
              }}
            >
              <ToggleGroupItem value="video">Video</ToggleGroupItem>
              <ToggleGroupItem value="audio">Audio</ToggleGroupItem>
            </ToggleGroup>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor="pref-video-format" className="text-sm font-medium text-[var(--foreground)]">
              Default video container
            </label>
            <div className="w-full sm:w-56">
              <Select
                value={preferences.defaultVideoContainer}
                onValueChange={(val) =>
                  updatePreferences({
                    defaultVideoContainer: val as UserPreferences["defaultVideoContainer"],
                  })
                }
              >
                <SelectTrigger id="pref-video-format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="mp4">MP4</SelectItem>
                    <SelectItem value="webm">WebM</SelectItem>
                    <SelectItem value="best">Best available</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor="pref-audio-format" className="text-sm font-medium text-[var(--foreground)]">
              Default audio format
            </label>
            <div className="w-full sm:w-56">
              <Select
                value={preferences.defaultAudioFormat}
                onValueChange={(val) =>
                  updatePreferences({
                    defaultAudioFormat: val as UserPreferences["defaultAudioFormat"],
                  })
                }
              >
                <SelectTrigger id="pref-audio-format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="mp3">MP3</SelectItem>
                    <SelectItem value="m4a">M4A (AAC)</SelectItem>
                    <SelectItem value="wav">WAV (PCM)</SelectItem>
                    <SelectItem value="original">Original source audio</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor="pref-quality" className="text-sm font-medium text-[var(--foreground)]">
              Preferred video quality
            </label>
            <div className="w-full sm:w-56">
              <Select
                value={preferences.preferredQuality}
                onValueChange={(val) =>
                  updatePreferences({
                    preferredQuality: val as UserPreferences["preferredQuality"],
                  })
                }
              >
                <SelectTrigger id="pref-quality">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="best">Highest practical</SelectItem>
                    <SelectItem value="1080">Up to 1080p Full HD</SelectItem>
                    <SelectItem value="720">Up to 720p HD</SelectItem>
                    <SelectItem value="480">Up to 480p</SelectItem>
                    <SelectItem value="360">Up to 360p</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor="pref-filename" className="text-sm font-medium text-[var(--foreground)]">
              Download filename convention
            </label>
            <div className="w-full sm:w-56">
              <Select
                value={preferences.filenameConvention}
                onValueChange={(val) =>
                  updatePreferences({
                    filenameConvention: val as FilenameConvention,
                  })
                }
              >
                <SelectTrigger id="pref-filename">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="title_quality">Title [Quality]</SelectItem>
                    <SelectItem value="title_creator">Title - Creator</SelectItem>
                    <SelectItem value="title_only">Title only</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
      </section>

      <Separator />

      <section aria-labelledby="instagram-account-heading" className="flex flex-col gap-4">
        <div>
          <h2
            id="instagram-account-heading"
            className="text-base font-semibold text-[var(--foreground)]"
          >
            Instagram integration (optional)
          </h2>
          <p className="text-xs text-[var(--muted-foreground)]">
            Only needed for eligible media owned by your Instagram Business or Creator account. All other supported platforms work without connecting any account.
          </p>
        </div>

        <div className="flex flex-col gap-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-[var(--foreground)]">Instagram</span>
                {instagramAuth?.connected && instagramAuth.account ? (
                  <Badge variant="success">Connected</Badge>
                ) : instagramAuth?.expired ? (
                  <Badge variant="warning">Session expired</Badge>
                ) : (
                  <Badge variant="neutral">Not connected</Badge>
                )}
              </div>
              {instagramAuth?.account ? (
                <p className="text-xs text-[var(--muted-foreground)]">
                  @{instagramAuth.account.username} ({instagramAuth.account.accountType})
                  {instagramAuth.expiresAt
                    ? ` · Expires ${formatTimestamp(instagramAuth.expiresAt)}`
                    : ""}
                </p>
              ) : (
                <p className="text-xs text-[var(--muted-foreground)]">
                  Optional. Arbitrary public Instagram URLs are not supported by Meta&apos;s API.
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {instagramAuth?.connected ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isRefreshingIg}
                    onClick={handleRefreshInstagram}
                  >
                    {isRefreshingIg ? "Refreshing..." : "Refresh token"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleDisconnectInstagram}
                  >
                    Disconnect
                  </Button>
                </>
              ) : (
                <Button type="button" size="sm" onClick={() => setIgConnectOpen(true)}>
                  {instagramAuth?.expired ? "Reconnect account" : "Connect Instagram"}
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      <Separator />

      <ProviderConfigSection />

      <Separator />

      <section aria-labelledby="storage-heading" className="flex flex-col gap-4">
        <div>
          <h2 id="storage-heading" className="text-base font-semibold text-[var(--foreground)]">
            Storage and temporary files
          </h2>
          <p className="text-xs text-[var(--muted-foreground)]">
            Media files are processed temporarily on the server and automatically deleted after expiration.
          </p>
        </div>

        <div className="flex flex-col gap-4 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-[var(--muted-foreground)]">Current temporary cache</span>
            <span className="font-mono-data font-medium text-[var(--foreground)]">
              {storage
                ? `${storage.tempFileCount} file(s) · ${formatBytes(storage.totalTempBytes)}`
                : "Checking..."}
            </span>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor="cleanup-ttl" className="text-sm font-medium text-[var(--foreground)]">
              Temporary file retention
            </label>
            <div className="w-full sm:w-56">
              <Select
                value={String(storage?.cleanupTtlMinutes ?? 60)}
                onValueChange={handleTtlChange}
              >
                <SelectTrigger id="cleanup-ttl">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="15">15 minutes</SelectItem>
                    <SelectItem value="60">1 hour</SelectItem>
                    <SelectItem value="360">6 hours</SelectItem>
                    <SelectItem value="1440">24 hours</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPurging}
              onClick={handlePurgeTempFiles}
            >
              {isPurging ? "Purging..." : "Purge temporary server files"}
            </Button>

            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button type="button" variant="destructive" size="sm">
                  Clear download history
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Clear download history?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This removes all completed, failed, and cancelled download records from the manager and library, and deletes any remaining temporary files on the server.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={() => clearAllHistory()}>
                    Clear history
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </div>
      </section>

      <Separator />

      <section aria-labelledby="privacy-heading" className="flex flex-col gap-2 pb-4">
        <h2 id="privacy-heading" className="text-base font-semibold text-[var(--foreground)]">
          Privacy
        </h2>
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm text-[var(--muted-foreground)]">
          <li>
            Your theme and format preferences are stored locally in your browser&apos;s storage.
          </li>
          <li>
            Submitted URLs are processed only to inspect formats and prepare requested downloads; server logs redact query tokens and credentials.
          </li>
          <li>
            Download records (title, source URL, format, size, and timestamps) are stored in the local server history file until you clear them.
          </li>
          <li>
            Prepared media files are never kept permanently on the server and are removed automatically after the configured retention window.
          </li>
        </ul>
      </section>

      <InstagramConnectDialog
        open={igConnectOpen}
        onOpenChange={setIgConnectOpen}
        authStatus={instagramAuth}
        onConnected={setInstagramAuth}
      />
    </div>
  );
}
